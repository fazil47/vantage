//! Debugging a Rust test or program module by module, on macOS with lldb.
//!
//! The program is built with cargo and run by `debugger/adapter.py`, which
//! drives lldb through its Python API and stops where control crosses from one
//! module to another (see the adapter for how). The server passes the page's
//! commands to it and its events to every page, as JSON, keeping the latest so
//! a page that opens later sees where the program is. One program runs at a
//! time, single-threaded.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex as StdMutex;

use anyhow::{Context, bail};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, broadcast};

use crate::analysis::{CodeRegion, RustTest};

const ADAPTER: &str = include_str!("debugger/adapter.py");
/// Records the program's Metal calls; see the file.
const METAL_RECORDER: &str = include_str!("debugger/plugins/metal.m");
/// The adapter's plugins (see `Plugin` in the adapter), each one library or
/// API the debugger knows; written beside it, in `plugins/`.
const PLUGINS: [(&str, &str); 3] = [
    ("metal", include_str!("debugger/plugins/metal.py")),
    ("wgpu", include_str!("debugger/plugins/wgpu.py")),
    ("bevy", include_str!("debugger/plugins/bevy.py")),
];

/// What to run: one test of a crate, or a crate's program.
#[derive(Debug, Clone)]
pub(super) enum Target {
    Test(RustTest),
    Program { crate_name: String },
}

/// A command for the running program, from the page.
#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
pub(super) enum Request {
    Continue,
    /// Run the current module to its end, and everything it calls.
    #[serde(rename = "over")]
    StepOver,
    /// Run into the next module control enters, or out of this one.
    #[serde(rename = "into")]
    StepInto,
    /// Stop the running program wherever it is.
    Pause,
    Stop,
    Memory {
        address: u64,
        size: u64,
    },
    /// Read a Metal buffer's bytes, before the last step and now.
    Buffer { id: String },
    /// Read a Metal texture back, by the id the recorder gave it; with
    /// `before`, what it held before the last step first wrote it.
    Texture {
        id: String,
        #[serde(default)]
        before: bool,
        /// A small copy, at most this many pixels on its longer side.
        #[serde(default)]
        thumbnail: u32,
    },
}

pub(super) struct Debugger {
    root: PathBuf,
    session: Mutex<Option<Session>>,
    events: broadcast::Sender<Value>,
    /// The latest event that says where the program is.
    latest: StdMutex<Value>,
    /// The modules to stop on entering, kept between runs.
    breakpoints: StdMutex<BTreeSet<String>>,
    /// Where breakpoints are kept between servers: every workspace's, by
    /// its folder, in one JSON file.
    saved: Option<PathBuf>,
    runs: std::sync::atomic::AtomicU64,
    /// The latest run's folder: the adapter, and what the program writes,
    /// kept after the run ends so its output can still be read.
    folder: StdMutex<Option<tempfile::TempDir>>,
}

struct Session {
    /// Which run this is, to tell a stopped run's end from a crash.
    run: u64,
    child: Child,
    stdin: ChildStdin,
}

impl Debugger {
    pub(super) fn new(root: PathBuf, saved: Option<PathBuf>) -> Self {
        let (events, _) = broadcast::channel(64);
        let breakpoints = saved
            .as_deref()
            .map(|path| {
                saved_breakpoints(path)
                    .remove(&workspace_key(&root))
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        Self {
            saved,
            root,
            session: Mutex::new(None),
            events,
            latest: StdMutex::new(json!({ "event": "idle" })),
            breakpoints: StdMutex::new(breakpoints),
            runs: std::sync::atomic::AtomicU64::new(0),
            folder: StdMutex::new(None),
        }
    }

    /// The latest state, then every event after it.
    pub(super) fn subscribe(&self) -> (Value, broadcast::Receiver<Value>) {
        let receiver = self.events.subscribe();
        (
            self.latest.lock().expect("debugger state").clone(),
            receiver,
        )
    }

    /// Where the latest run's adapter was when it crashed, if it wrote that.
    fn crash_stacks(&self) -> Option<String> {
        let folder = self.folder.lock().expect("debugger folder");
        let text = std::fs::read_to_string(folder.as_ref()?.path().join("stacks.txt")).ok()?;
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_owned())
    }

    /// What the latest run's program has written so far, up to its last
    /// megabyte.
    pub(super) fn output(&self) -> String {
        let folder = self.folder.lock().expect("debugger folder");
        let Some(folder) = folder.as_ref() else {
            return String::new();
        };
        let text = std::fs::read(folder.path().join("output.txt")).unwrap_or_default();
        let start = text.len().saturating_sub(1 << 20);
        String::from_utf8_lossy(&text[start..]).into_owned()
    }

    pub(super) fn breakpoints(&self) -> BTreeSet<String> {
        self.breakpoints
            .lock()
            .expect("debugger breakpoints")
            .clone()
    }

    fn publish(&self, event: Value) {
        let shown = matches!(
            event["event"].as_str(),
            Some("idle" | "building" | "started" | "stopped" | "running" | "exited" | "failed")
        );
        if shown {
            *self.latest.lock().expect("debugger state") = event.clone();
        }
        let _ = self.events.send(event);
    }

    pub(super) async fn set_breakpoints(&self, modules: BTreeSet<String>) -> anyhow::Result<()> {
        *self.breakpoints.lock().expect("debugger breakpoints") = modules.clone();
        self.publish(json!({ "event": "breakpoints", "modules": modules }));
        if let Some(path) = &self.saved {
            let mut all = saved_breakpoints(path);
            all.insert(workspace_key(&self.root), modules.clone());
            all.retain(|_, modules| !modules.is_empty());
            super::storage::atomic_write(path, &serde_json::to_string_pretty(&all)?)?;
        }
        if let Some(session) = self.session.lock().await.as_mut() {
            send(session, json!({ "cmd": "breakpoints", "modules": modules })).await?;
        }
        Ok(())
    }

    /// Builds `target` and runs it under the adapter, to its first entry into
    /// the workspace's code. A program already running is stopped first.
    pub(super) async fn start(
        self: &std::sync::Arc<Self>,
        target: Target,
        regions: Vec<CodeRegion>,
    ) -> anyhow::Result<()> {
        self.stop().await;
        let label = match &target {
            Target::Test(test) => test.filter.clone(),
            Target::Program { crate_name } => crate_name.clone(),
        };
        self.publish(json!({ "event": "building", "target": label }));
        let root = self.root.clone();
        let build_target = target.clone();
        let built = tokio::task::spawn_blocking(move || build(&root, &build_target)).await?;
        let (program, package) = match built {
            Ok(built) => built,
            Err(error) => {
                self.publish(
                    json!({ "event": "failed", "target": label, "message": format!("{error:#}") }),
                );
                return Err(error);
            }
        };
        let (args, skip) = match &target {
            // The test harness's own `main` is not the workspace's code.
            Target::Test(test) => (
                vec![
                    test.filter.clone(),
                    "--exact".into(),
                    "--test-threads=1".into(),
                    "--nocapture".into(),
                ],
                vec![format!("{}::main", test.crate_name)],
            ),
            Target::Program { .. } => (Vec::new(), Vec::new()),
        };
        let folder = tempfile::tempdir()?;
        let adapter = folder.path().join("adapter.py");
        std::fs::write(&adapter, ADAPTER)?;
        std::fs::create_dir_all(folder.path().join("plugins"))?;
        for (name, source) in PLUGINS {
            std::fs::write(folder.path().join("plugins").join(format!("{name}.py")), source)?;
        }
        let output = folder.path().join("output.txt");
        let metal = build_metal_recorder(folder.path()).await;
        let python_path = lldb_python_path().await?;
        let mut child = Command::new("xcrun")
            .args(["python3", "-u"])
            .arg(&adapter)
            .env("PYTHONPATH", python_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("starting lldb's Python (xcrun python3)")?;
        let stdin = child.stdin.take().context("adapter input")?;
        let stdout = child.stdout.take().context("adapter output")?;
        let stderr = child.stderr.take().context("adapter errors")?;
        let run = self.runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        let mut session = Session { run, child, stdin };
        *self.folder.lock().expect("debugger folder") = Some(folder);
        send(
            &mut session,
            json!({
                "cmd": "start",
                "program": program,
                "args": args,
                "cwd": package,
                "regions": regions,
                "skip": skip,
                "output": output,
                // Each plugin's settings; a plugin decides itself whether
                // it applies to the program.
                "plugins": { "metal": { "library": metal }, "wgpu": {}, "bevy": {} },
                "modules": self.breakpoints(),
            }),
        )
        .await?;
        send(
            &mut session,
            json!({ "cmd": "breakpoints", "modules": self.breakpoints() }),
        )
        .await?;
        *self.session.lock().await = Some(session);
        self.publish(json!({ "event": "running", "target": label }));

        let debugger = std::sync::Arc::downgrade(self);
        // What the adapter writes to stderr, such as lldb failing to load.
        let errors = tokio::spawn(async move {
            let mut errors = String::new();
            let _ =
                tokio::io::AsyncReadExt::read_to_string(&mut BufReader::new(stderr), &mut errors)
                    .await;
            errors
        });
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Some(debugger) = debugger.upgrade() else {
                    return;
                };
                let Ok(mut event) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                event["target"] = json!(label);
                if event["event"] == "exited" {
                    event["output"] = json!(tail(&output));
                    debugger.publish(event);
                    *debugger.session.lock().await = None;
                    return;
                }
                debugger.publish(event);
            }
            let errors = errors.await.unwrap_or_default();
            if let Some(debugger) = debugger.upgrade() {
                let mut current = debugger.session.lock().await;
                // Stopped on purpose, the run is no longer the current one.
                if current.as_ref().is_none_or(|session| session.run != run) {
                    return;
                }
                // The adapter ended without saying the program had: what it
                // wrote, or how it ended and where, if it crashed.
                let mut message = errors.trim().to_owned();
                if message.is_empty() {
                    let status = match current.as_mut() {
                        Some(session) => session.child.wait().await.ok(),
                        None => None,
                    };
                    message = ended(status);
                    if let Some(stacks) = debugger.crash_stacks() {
                        message = format!("{message}\n\n{stacks}");
                    }
                }
                debugger.publish(json!({ "event": "failed", "target": label, "message": message }));
                *current = None;
            }
        });
        Ok(())
    }

    pub(super) async fn command(&self, command: Request) -> anyhow::Result<()> {
        if matches!(command, Request::Stop) {
            self.stop().await;
            return Ok(());
        }
        let mut guard = self.session.lock().await;
        let Some(session) = guard.as_mut() else {
            bail!("no program is running");
        };
        let message = match command {
            Request::Continue => {
                self.publish(json!({ "event": "running" }));
                json!({ "cmd": "continue" })
            }
            Request::StepOver => {
                self.publish(json!({ "event": "running" }));
                json!({ "cmd": "over" })
            }
            Request::StepInto => {
                self.publish(json!({ "event": "running" }));
                json!({ "cmd": "into" })
            }
            Request::Pause => json!({ "cmd": "pause" }),
            Request::Memory { address, size } => {
                json!({ "cmd": "memory", "address": address, "size": size })
            }
            Request::Buffer { id } => json!({ "cmd": "buffer", "id": id }),
            Request::Texture {
                id,
                before,
                thumbnail,
            } => json!({ "cmd": "texture", "id": id, "before": before, "thumbnail": thumbnail }),
            Request::Stop => unreachable!(),
        };
        send(session, message).await
    }

    /// Ends the program, if one is running; with none, closes what the
    /// last run left shown.
    pub(super) async fn stop(&self) {
        let Some(mut session) = self.session.lock().await.take() else {
            self.publish(json!({ "event": "idle" }));
            return;
        };
        let _ = send(&mut session, json!({ "cmd": "stop" })).await;
        // The adapter kills the program as it ends; it is killed too if it hangs.
        let ended =
            tokio::time::timeout(std::time::Duration::from_secs(3), session.child.wait()).await;
        if ended.is_err() {
            let _ = session.child.kill().await;
        }
        self.publish(json!({ "event": "exited", "code": null }));
    }
}

async fn send(session: &mut Session, message: Value) -> anyhow::Result<()> {
    let mut line = message.to_string();
    line.push('\n');
    session
        .stdin
        .write_all(line.as_bytes())
        .await
        .context("the debugger has ended")
}

/// The Metal recorder built into `folder` with the command line tools' clang,
/// for the adapter to inject; none if it cannot be built, and the program
/// runs without it.
async fn build_metal_recorder(folder: &Path) -> Option<PathBuf> {
    let source = folder.join("metal.m");
    let library = folder.join("libvantage_metal.dylib");
    std::fs::write(&source, METAL_RECORDER).ok()?;
    let built = Command::new("xcrun")
        .args([
            "clang",
            "-dynamiclib",
            "-fobjc-arc",
            "-framework",
            "Metal",
            "-framework",
            "Foundation",
            "-framework",
            "QuartzCore",
            "-o",
        ])
        .arg(&library)
        .arg(&source)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .ok()?;
    built.success().then_some(library)
}

/// Where lldb's Python module is (`xcrun lldb -P`).
async fn lldb_python_path() -> anyhow::Result<String> {
    let output = Command::new("xcrun")
        .args(["lldb", "-P"])
        .output()
        .await
        .context("finding lldb (xcrun lldb -P); install Xcode's command line tools")?;
    if !output.status.success() {
        bail!("lldb has no Python module (xcrun lldb -P failed)");
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Builds what `target` runs, returning the executable cargo made (the test
/// harness of the test's crate, or the crate's program) and its package's
/// folder, where `cargo test` and `cargo run` run it from.
fn build(root: &Path, target: &Target) -> anyhow::Result<(PathBuf, PathBuf)> {
    let (args, crate_name, test): (&[&str], &str, bool) = match target {
        Target::Test(test) => (
            // Every member, not only a workspace's default ones.
            &["test", "--no-run", "--workspace", "--message-format=json"],
            &test.crate_name,
            true,
        ),
        Target::Program { crate_name } => (
            &["build", "--workspace", "--message-format=json"],
            crate_name,
            false,
        ),
    };
    let output = std::process::Command::new("cargo")
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .output()
        .context("running cargo")?;
    let wanted_kind = match target {
        Target::Test(test) if test.binary => "bin",
        Target::Test(_) => "lib",
        Target::Program { .. } => "bin",
    };
    let found = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|message| message["reason"] == "compiler-artifact")
        .filter(|message| {
            let name = message["target"]["name"].as_str().unwrap_or_default();
            name.replace('-', "_") == crate_name
                && message["profile"]["test"].as_bool() == Some(test)
                && message["target"]["kind"].as_array().is_some_and(|kinds| {
                    kinds
                        .iter()
                        .any(|kind| kind.as_str().unwrap_or_default().contains(wanted_kind))
                })
        })
        .find_map(|message| {
            let program = PathBuf::from(message["executable"].as_str()?);
            let package = Path::new(message["manifest_path"].as_str()?)
                .parent()?
                .to_path_buf();
            Some((program, package))
        });
    match found {
        Some(built) => Ok(built),
        None if !output.status.success() => {
            let errors = String::from_utf8_lossy(&output.stderr);
            let tail = errors.lines().rev().take(400).collect::<Vec<_>>();
            bail!(
                "cargo could not build it:\n{}",
                tail.into_iter().rev().collect::<Vec<_>>().join("\n")
            )
        }
        None => bail!("cargo built nothing to run for {crate_name}"),
    }
}

/// Every workspace's saved breakpoints, by folder; none if the file is
/// missing or unreadable.
fn saved_breakpoints(path: &Path) -> std::collections::BTreeMap<String, BTreeSet<String>> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn workspace_key(root: &Path) -> String {
    root.to_string_lossy().into_owned()
}

/// How the adapter ended, in words.
fn ended(status: Option<std::process::ExitStatus>) -> String {
    use std::os::unix::process::ExitStatusExt;
    match status {
        Some(status) if status.signal().is_some() => format!(
            "lldb's Python (the debugger) crashed, with signal {}",
            status.signal().unwrap_or_default()
        ),
        Some(status) => format!("the debugger ended unexpectedly ({status})"),
        None => "the debugger ended unexpectedly".to_owned(),
    }
}

/// The end of what the program wrote.
fn tail(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let lines = text.lines().collect::<Vec<_>>();
    lines[lines.len().saturating_sub(200)..].join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn keeps_each_workspaces_breakpoints_for_the_next_server() {
        let folder = tempfile::tempdir().unwrap();
        let saved = folder.path().join("breakpoints.json");
        let modules = BTreeSet::from(["app::render".to_owned()]);
        Debugger::new(PathBuf::from("/a"), Some(saved.clone()))
            .set_breakpoints(modules.clone())
            .await
            .unwrap();
        Debugger::new(PathBuf::from("/b"), Some(saved.clone()))
            .set_breakpoints(BTreeSet::from(["other".to_owned()]))
            .await
            .unwrap();
        assert_eq!(
            Debugger::new(PathBuf::from("/a"), Some(saved.clone())).breakpoints(),
            modules
        );
        assert!(
            Debugger::new(PathBuf::from("/c"), Some(saved))
                .breakpoints()
                .is_empty()
        );
    }
}
