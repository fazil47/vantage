//! Debugging a program module by module: it runs to where control enters a
//! module with a breakpoint, or to wherever a pause finds it, and each stop
//! says what changed since the last.
//!
//! This is the debugger's core, which knows no language. A language plugin
//! builds what is to run and starts an adapter for it (see `rust`, which runs
//! Rust programs under the lldb adapter of `lldb`); the core passes the
//! page's commands to the adapter and its events to every page, as JSON,
//! keeping the latest so a page that opens later sees where the program is.
//! One program runs at a time, single-threaded.

mod lldb;
mod rust;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex as StdMutex;

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, broadcast};

use crate::analysis::{CodeRegion, FunctionDefinition};

pub(super) use rust::Target;

/// What a language plugin gives the core to run a program: the adapter that
/// runs it, and what the adapter's start command says about it (the program,
/// its arguments and folder, its code regions, the library plugins'
/// settings). The core adds where its output goes and the breakpoints.
pub(super) struct Launch {
    adapter: Command,
    start: Value,
}

/// A command for the running program, from the page.
#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "lowercase")]
pub(super) enum Request {
    Continue,
    /// Stop the running program wherever it is.
    Pause,
    /// From a stop, run the stopped thread a line on: `over` calls, `into`
    /// them, or `out` of its function.
    Step {
        kind: StepKind,
    },
    Stop,
    Memory {
        address: u64,
        size: u64,
    },
    /// The debugger view of frame `index` of the stopped thread's stack.
    Frame {
        index: u64,
    },
    /// Run frame `index` of the stopped thread's stack to its return,
    /// telling what its data structures were and are.
    StepFrame {
        index: u64,
    },
    /// Read an instance in full: the value of type `type` at `address`,
    /// answered as a `value` event with `key`.
    Value {
        address: u64,
        #[serde(rename = "type")]
        kind: String,
        key: String,
    },
    /// Read a Metal buffer's bytes, before the last step and now.
    Buffer {
        id: String,
    },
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

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum StepKind {
    Over,
    Into,
    Out,
}

pub(super) struct Debugger {
    root: PathBuf,
    session: Mutex<Option<Session>>,
    events: broadcast::Sender<Value>,
    /// The latest event that says where the program is.
    latest: StdMutex<Value>,
    /// The breakpoints, by key, kept between runs: `module#name`, to stop
    /// in that function of it (`Type::method` for a method);
    /// `module#L12`, to stop whenever line 12 (from 1) of its file runs;
    /// and `module#schedule:Label`, to stop as the schedule labelled by its
    /// type `Label` runs (bevy's, which its plugin places).
    breakpoints: StdMutex<BTreeSet<String>>,
    /// The conditions of function breakpoints, by key: a function's
    /// breakpoint with some stops only when all of them hold. Kept beside
    /// the breakpoints (see `conditions_file`), and kept for a key while its
    /// breakpoint is off, for when it is set again.
    conditions: StdMutex<Conditions>,
    /// The run's last stop at a breakpoint or pause, which a step's place
    /// goes over for a page opening later (see `latest_stop`).
    last_stop: StdMutex<Option<Value>>,
    /// The last step of a function to its return (which says the function,
    /// as `frame`): shown, though the function has left the stack, until
    /// the program runs on, so a page opening later shows it too.
    last_step: StdMutex<Option<Value>>,
    /// The breakpoint keys the module view can set (its visible functions,
    /// systems, schedules): the debugger view's step of a function stops
    /// only at those, not at what the editor alone sets (a line's, a
    /// private function's).
    shown: StdMutex<BTreeSet<String>>,
    /// The latest `schedule` event of each schedule seen this run (a
    /// plugin's: its systems), by label, for pages opening later.
    schedules: StdMutex<std::collections::BTreeMap<String, Value>>,
    /// The code regions of the latest run, to find functions by.
    regions: StdMutex<Vec<CodeRegion>>,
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
                    .into_iter()
                    // Whole modules' and instances' keys, from before
                    // they were dropped.
                    .filter(|key| key.contains('#'))
                    .collect()
            })
            .unwrap_or_default();
        let conditions = saved
            .as_deref()
            .map(|path| {
                saved_conditions(&conditions_file(path))
                    .remove(&workspace_key(&root))
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        Self {
            conditions: StdMutex::new(conditions),
            saved,
            root,
            session: Mutex::new(None),
            events,
            latest: StdMutex::new(json!({ "event": "idle" })),
            breakpoints: StdMutex::new(breakpoints),
            regions: StdMutex::new(Vec::new()),
            last_stop: StdMutex::new(None),
            last_step: StdMutex::new(None),
            shown: StdMutex::new(BTreeSet::new()),
            schedules: StdMutex::new(std::collections::BTreeMap::new()),
            runs: std::sync::atomic::AtomicU64::new(0),
            folder: StdMutex::new(None),
        }
    }

    /// The latest state (where the program is, then the last step of a
    /// function to its return, if one is still shown), then every event
    /// after it.
    pub(super) fn subscribe(&self) -> (Vec<Value>, broadcast::Receiver<Value>) {
        let receiver = self.events.subscribe();
        let mut state = vec![self.latest.lock().expect("debugger state").clone()];
        state.extend(
            self.schedules
                .lock()
                .expect("debugger schedules")
                .values()
                .cloned(),
        );
        state.extend(self.last_step.lock().expect("debugger last step").clone());
        (state, receiver)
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
            let latest = self.latest_stop(&event);
            *self.latest.lock().expect("debugger state") = latest;
        }
        self.remember_step(&event);
        let mut schedules = self.schedules.lock().expect("debugger schedules");
        match event["event"].as_str() {
            Some("schedule") => {
                if let Some(label) = event["label"].as_str() {
                    schedules.insert(label.to_owned(), event.clone());
                }
            }
            Some("building") => schedules.clear(),
            _ => {}
        }
        drop(schedules);
        let _ = self.events.send(event);
    }

    /// Keeps a step of a function to its return until the program runs on
    /// (see `last_step`).
    fn remember_step(&self, event: &Value) {
        let mut step = self.last_step.lock().expect("debugger last step");
        match (event["event"].as_str(), event["crossing"].as_str()) {
            (Some("stepped"), _) => {
                *step = (!event["interrupted"].as_bool().unwrap_or(false)).then(|| event.clone());
            }
            (Some("stopped"), Some("step")) => {}
            (Some("stopped"), _) => *step = None,
            (Some("running" | "started" | "building" | "idle" | "exited" | "failed"), _) => {
                *step = None
            }
            _ => {}
        }
    }

    /// What a page opening after `event` starts from: the event itself,
    /// but for a step, which says only where it ended, the last full stop
    /// with the step's place over it, as pages that saw both show it.
    fn latest_stop(&self, event: &Value) -> Value {
        let mut last = self.last_stop.lock().expect("debugger last stop");
        match (event["event"].as_str(), event["crossing"].as_str()) {
            (Some("stopped"), Some("step")) => match last.as_ref() {
                Some(Value::Object(full)) => {
                    let mut merged = full.clone();
                    if let Value::Object(step) = event {
                        merged.extend(step.clone());
                    }
                    merged.insert("flows".to_owned(), json!([]));
                    Value::Object(merged)
                }
                _ => event.clone(),
            },
            (Some("stopped"), _) => {
                *last = Some(event.clone());
                event.clone()
            }
            (Some("running" | "started"), _) => event.clone(),
            _ => {
                *last = None;
                event.clone()
            }
        }
    }

    pub(super) fn conditions(&self) -> Conditions {
        self.conditions
            .lock()
            .expect("debugger conditions")
            .clone()
    }

    /// Sets the conditions of the function breakpoint `key` (none: it
    /// stops on every call), keeps them for the next server, and tells the
    /// page and a running program.
    pub(super) async fn set_conditions(
        &self,
        key: String,
        conditions: Vec<Condition>,
    ) -> anyhow::Result<()> {
        let all = {
            let mut all = self.conditions.lock().expect("debugger conditions");
            if conditions.is_empty() {
                all.remove(&key);
            } else {
                all.insert(key, conditions);
            }
            all.clone()
        };
        self.publish(json!({ "event": "conditions", "conditions": all }));
        if let Some(path) = &self.saved {
            let path = conditions_file(path);
            let mut saved = saved_conditions(&path);
            saved.insert(workspace_key(&self.root), all);
            saved.retain(|_, conditions| !conditions.is_empty());
            super::storage::atomic_write(&path, &serde_json::to_string_pretty(&saved)?)?;
        }
        if let Some(session) = self.session.lock().await.as_mut() {
            let mut command = self.adapter_breakpoints();
            command["cmd"] = json!("breakpoints");
            send(session, command).await?;
        }
        Ok(())
    }

    pub(super) async fn set_breakpoints(&self, keys: BTreeSet<String>) -> anyhow::Result<()> {
        *self.breakpoints.lock().expect("debugger breakpoints") = keys.clone();
        self.publish(json!({ "event": "breakpoints", "breakpoints": keys }));
        if let Some(path) = &self.saved {
            let mut all = saved_breakpoints(path);
            all.insert(workspace_key(&self.root), keys);
            all.retain(|_, keys| !keys.is_empty());
            super::storage::atomic_write(path, &serde_json::to_string_pretty(&all)?)?;
        }
        if let Some(session) = self.session.lock().await.as_mut() {
            let mut command = self.adapter_breakpoints();
            command["cmd"] = json!("breakpoints");
            send(session, command).await?;
        }
        Ok(())
    }

    /// The breakpoints as the adapter takes them: the functions' places and
    /// the lines.
    fn adapter_breakpoints(&self) -> Value {
        let keys = self.breakpoints();
        let regions = self.regions.lock().expect("debugger regions").clone();
        let (schedules, places): (Vec<_>, Vec<_>) = keys
            .iter()
            .filter_map(|key| key.split_once('#'))
            .partition(|(_, name)| name.starts_with(SCHEDULE));
        // A schedule's, by its label's type's path, for a plugin to place.
        let schedules = schedules
            .into_iter()
            .map(|(module, name)| format!("{module}::{}", &name[SCHEDULE.len()..]))
            .collect::<Vec<_>>();
        let (lines, functions): (Vec<_>, Vec<_>) = places
            .into_iter()
            .partition(|(_, name)| line_number(name).is_some());
        let shown = self
            .shown
            .lock()
            .expect("debugger shown breakpoints")
            .clone();
        let step_functions = functions
            .iter()
            .filter(|(module, name)| shown.contains(&format!("{module}#{name}")))
            .copied()
            .collect::<Vec<_>>();
        let step_functions = rust::function_places(&regions, &step_functions);
        // Each function's places with the conditions on its breakpoint.
        let conditions = self.conditions();
        let functions = functions
            .iter()
            .flat_map(|key| {
                let mut places = rust::function_places(&regions, std::slice::from_ref(key));
                if let Some(conditions) = conditions.get(&format!("{}#{}", key.0, key.1)) {
                    for place in &mut places {
                        place["conditions"] = json!(conditions);
                    }
                }
                places
            })
            .collect::<Vec<_>>();
        let lines = lines
            .into_iter()
            .filter_map(|(module, name)| {
                let file = rust::module_file(&regions, module)?;
                Some(json!({ "file": file, "line": line_number(name)? }))
            })
            .collect::<Vec<_>>();
        json!({
            "function_breakpoints": functions,
            "step_function_breakpoints": step_functions,
            "line_breakpoints": lines,
            "schedule_breakpoints": schedules,
        })
    }

    /// Builds `target` and runs it under the adapter, to its first entry into
    /// the workspace's code. A program already running is stopped first.
    pub(super) async fn start(
        self: &std::sync::Arc<Self>,
        target: Target,
        regions: Vec<CodeRegion>,
        shown: BTreeSet<String>,
    ) -> anyhow::Result<()> {
        self.stop().await;
        *self.regions.lock().expect("debugger regions") = regions.clone();
        *self.shown.lock().expect("debugger shown breakpoints") = shown;
        let label = target.label();
        self.publish(json!({ "event": "building", "target": label }));
        let folder = tempfile::tempdir()?;
        let output = folder.path().join("output.txt");
        let launched = rust::launch(&self.root, &target, regions, folder.path()).await;
        let Launch {
            mut adapter,
            mut start,
        } = match launched {
            Ok(launch) => launch,
            Err(error) => {
                self.publish(
                    json!({ "event": "failed", "target": label, "message": format!("{error:#}") }),
                );
                return Err(error);
            }
        };
        let mut child = adapter
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("starting the debugger's adapter")?;
        let stdin = child.stdin.take().context("adapter input")?;
        let stdout = child.stdout.take().context("adapter output")?;
        let stderr = child.stderr.take().context("adapter errors")?;
        let run = self.runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        let mut session = Session { run, child, stdin };
        *self.folder.lock().expect("debugger folder") = Some(folder);
        start["cmd"] = json!("start");
        start["output"] = json!(output);
        if let (Some(start), Value::Object(breakpoints)) =
            (start.as_object_mut(), self.adapter_breakpoints())
        {
            start.extend(breakpoints);
        }
        send(&mut session, start).await?;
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
            Request::Pause => json!({ "cmd": "pause" }),
            Request::Step { kind } => {
                self.publish(json!({ "event": "running" }));
                let kind = match kind {
                    StepKind::Over => "over",
                    StepKind::Into => "into",
                    StepKind::Out => "out",
                };
                json!({ "cmd": "step", "kind": kind })
            }
            Request::Memory { address, size } => {
                json!({ "cmd": "memory", "address": address, "size": size })
            }
            Request::Frame { index } => json!({ "cmd": "frame", "index": index }),
            Request::StepFrame { index } => {
                self.publish(json!({ "event": "running" }));
                json!({ "cmd": "step_frame", "index": index })
            }
            Request::Value { address, kind, key } => {
                json!({ "cmd": "value", "address": address, "type": kind, "key": key })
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

/// What starts a schedule's breakpoint key's part after `#`.
const SCHEDULE: &str = "schedule:";

/// The line a breakpoint key's part after `#` names (`L12`, from 1), if it
/// names one rather than a function.
fn line_number(name: &str) -> Option<usize> {
    name.strip_prefix('L')?.parse().ok()
}

/// The functions of module `module` in `regions`, to set breakpoints on.
pub(super) fn functions(regions: &[CodeRegion], module: &str) -> Vec<FunctionDefinition> {
    rust::functions(regions, module)
}

/// A condition on a function breakpoint: where in the function's
/// parameters (`["input", "device"]`, the names the page shows the values'
/// fields by), how it is compared (`==`, `!=`, `<`, `<=`, `>`, `>=`,
/// `true`, `false`, `equals`, `contains`, `len ==`, `len <`, `len >`,
/// `empty`, `changed`; see the adapter's `holds`), and with what.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Condition {
    pub(super) path: Vec<String>,
    pub(super) op: String,
    #[serde(default)]
    pub(super) value: String,
}

/// The conditions of each function breakpoint, by key.
pub(super) type Conditions = std::collections::BTreeMap<String, Vec<Condition>>;

/// Where the conditions are kept: beside the breakpoints' file.
fn conditions_file(breakpoints: &Path) -> PathBuf {
    breakpoints.with_file_name("conditions.json")
}

/// Every workspace's saved conditions, by folder; none if the file is
/// missing or unreadable.
fn saved_conditions(path: &Path) -> std::collections::BTreeMap<String, Conditions> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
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

    #[test]
    fn a_page_opening_after_a_step_sees_the_last_stops_instances() {
        let debugger = Debugger::new(PathBuf::from("/a"), None);
        debugger.publish(json!({ "event": "stopped", "crossing": "line", "instances": [1], "flows": [2], "stack": ["at"] }));
        debugger.publish(json!({ "event": "running" }));
        debugger.publish(json!({ "event": "stopped", "crossing": "step", "stack": ["on"] }));
        let (state, _) = debugger.subscribe();
        let latest = &state[0];
        assert_eq!(latest["instances"], json!([1]));
        assert_eq!(latest["stack"], json!(["on"]));
        assert_eq!(latest["crossing"], json!("step"));
        assert_eq!(latest["flows"], json!([]));
    }

    #[test]
    fn a_page_opening_after_a_function_returned_sees_that_step_until_the_program_runs_on() {
        let debugger = Debugger::new(PathBuf::from("/a"), None);
        let view = json!({ "index": 0, "function": "app::draw" });
        debugger.publish(json!({ "event": "stopped", "crossing": "function", "view": view }));
        debugger.publish(json!({ "event": "stepped", "index": 0, "nodes": [], "frame": view }));
        debugger.publish(json!({ "event": "stopped", "crossing": "step" }));
        let (state, _) = debugger.subscribe();
        assert_eq!(state.len(), 2);
        assert_eq!(state[1]["event"], json!("stepped"));
        assert_eq!(state[1]["frame"], view);
        debugger.publish(json!({ "event": "running" }));
        assert_eq!(debugger.subscribe().0.len(), 1);
        // One a breakpoint interrupted never returned: nothing to keep.
        debugger.publish(json!({ "event": "stopped", "crossing": "line", "view": view }));
        debugger.publish(json!({ "event": "stepped", "interrupted": true }));
        assert_eq!(debugger.subscribe().0.len(), 1);
    }

    #[tokio::test]
    async fn hands_schedules_breakpoints_to_the_plugins_by_their_labels_paths() {
        let debugger = Debugger::new(PathBuf::from("/a"), None);
        debugger
            .set_breakpoints(BTreeSet::from([
                "app::render#schedule:RenderSchedule".to_owned(),
                "app#schedule:Update".to_owned(),
            ]))
            .await
            .unwrap();
        let breakpoints = debugger.adapter_breakpoints();
        assert_eq!(
            breakpoints["schedule_breakpoints"],
            json!(["app::Update", "app::render::RenderSchedule"])
        );
        assert_eq!(breakpoints["function_breakpoints"], json!([]));
        assert_eq!(breakpoints["line_breakpoints"], json!([]));
    }

    #[test]
    fn tells_a_line_breakpoint_from_a_functions() {
        assert_eq!(line_number("L12"), Some(12));
        assert_eq!(line_number("Graph::render"), None);
        assert_eq!(line_number("Load"), None);
    }

    #[tokio::test]
    async fn keeps_a_breakpoints_conditions_for_the_next_server_and_hands_them_to_the_adapter() {
        let folder = tempfile::tempdir().unwrap();
        let saved = folder.path().join("breakpoints.json");
        let condition = Condition {
            path: vec!["input".to_owned(), "count".to_owned()],
            op: ">".to_owned(),
            value: "3".to_owned(),
        };
        let debugger = Debugger::new(PathBuf::from("/a"), Some(saved.clone()));
        debugger
            .set_conditions("app#draw".to_owned(), vec![condition.clone()])
            .await
            .unwrap();
        let again = Debugger::new(PathBuf::from("/a"), Some(saved.clone()));
        assert_eq!(again.conditions()["app#draw"], [condition]);
        assert!(
            Debugger::new(PathBuf::from("/b"), Some(saved))
                .conditions()
                .is_empty()
        );
        // None: it stops on every call again.
        again.set_conditions("app#draw".to_owned(), Vec::new()).await.unwrap();
        assert!(again.conditions().is_empty());
    }

    #[tokio::test]
    async fn keeps_each_workspaces_breakpoints_for_the_next_server() {
        let folder = tempfile::tempdir().unwrap();
        let saved = folder.path().join("breakpoints.json");
        let modules = BTreeSet::from(["app::render#L4".to_owned(), "app::render#draw".to_owned()]);
        Debugger::new(PathBuf::from("/a"), Some(saved.clone()))
            .set_breakpoints(modules.clone())
            .await
            .unwrap();
        Debugger::new(PathBuf::from("/b"), Some(saved.clone()))
            .set_breakpoints(BTreeSet::from(["other#run".to_owned()]))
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
