//! Debounced change notifications for the workspace's sources and its notes.

use std::path::{Component, Path};
use std::time::Duration;

use notify::{RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(test, derive(serde::Deserialize), serde(tag = "tag"))]
pub(super) enum Change {
    /// Sources, manifests, or graph settings changed: analyze again.
    Workspace,
    /// Only notes or their drawings changed.
    Notes,
}

pub(super) struct WorkspaceWatcher {
    _watcher: notify::RecommendedWatcher,
    task: JoinHandle<()>,
}

impl WorkspaceWatcher {
    /// Watches `root` for changes to the Rust workspace and `notes_dir` for the
    /// notes that `is_note` accepts. Each burst of events becomes one change:
    /// `Workspace` if any of them touched the workspace, otherwise `Notes`.
    pub(super) fn start(
        root: &Path,
        notes_dir: &Path,
        is_note: impl Fn(&Path) -> bool + Send + 'static,
    ) -> anyhow::Result<(Self, mpsc::UnboundedReceiver<Change>)> {
        let event_root = root.to_path_buf();
        let (events, raw) = mpsc::unbounded_channel();
        let mut watcher =
            notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                let Ok(event) = event else { return };
                if !changes_content(&event.kind) {
                    return;
                }
                let change = if event
                    .paths
                    .iter()
                    .any(|path| workspace_input(&event_root, path))
                {
                    Change::Workspace
                } else if event.paths.iter().any(|path| is_note(path)) {
                    Change::Notes
                } else {
                    return;
                };
                let _ = events.send(change);
            })?;
        watcher.watch(root, RecursiveMode::Recursive)?;
        watcher.watch(notes_dir, RecursiveMode::Recursive)?;

        let (changes, receiver) = mpsc::unbounded_channel();
        let task = tokio::spawn(debounce(raw, changes));
        Ok((
            Self {
                _watcher: watcher,
                task,
            },
            receiver,
        ))
    }
}

impl Drop for WorkspaceWatcher {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// How long events must stop for before a burst of them is reported.
const QUIET: Duration = Duration::from_millis(150);

/// Reports each burst of `raw` changes as one change once `QUIET` passes
/// without another, following `watch/quint/debounce.qnt`.
pub(super) async fn debounce(
    mut raw: mpsc::UnboundedReceiver<Change>,
    changes: mpsc::UnboundedSender<Change>,
) {
    while let Some(mut change) = raw.recv().await {
        loop {
            match tokio::time::timeout(QUIET, raw.recv()).await {
                Ok(Some(Change::Workspace)) => change = Change::Workspace,
                Ok(Some(Change::Notes)) => {}
                Ok(None) => return,
                Err(_) => break,
            }
        }
        if changes.send(change).is_err() {
            return;
        }
    }
}

/// Whether an event can change what a file holds. Linux reports opening and
/// closing a file too, and analysis reads every file, so counting those would
/// start each analysis from the last one, forever; a write is reported as a
/// modification as well.
fn changes_content(kind: &notify::EventKind) -> bool {
    !matches!(kind, notify::EventKind::Access(_))
}

fn workspace_input(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    // A commit, checkout or staging changes what changed since the last commit.
    if relative == Path::new(".git/HEAD")
        || relative == Path::new(".git/index")
        || relative.starts_with(".git/refs/heads")
    {
        return true;
    }
    if ignored_path(root, relative) {
        return false;
    }
    path.file_name()
        .is_some_and(|name| name == "Cargo.toml" || name == "package.json")
        || relative == Path::new(".vantage/config.toml")
        || relative == Path::new(".documenter/config.toml")
        // Rust and JavaScript sources.
        || path.extension().is_some_and(|extension| {
            ["rs", "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"]
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
        })
}

fn ignored_path(root: &Path, relative: &Path) -> bool {
    let mut folder = root.to_path_buf();
    relative.starts_with(".git")
        || relative.starts_with("target")
        // Lake's builds and fetched Lean packages.
        || relative.starts_with(".lake")
        // Dependencies anywhere, and a JavaScript package's build output.
        || relative.components().any(|component| {
            let Component::Normal(name) = component else {
                return false;
            };
            let ignored = name == "node_modules"
                || (name == "dist" && folder.join("package.json").is_file());
            folder.push(name);
            ignored
        })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn ignores_files_being_opened_and_closed() {
        use notify::EventKind;
        use notify::event::{AccessKind, AccessMode, CreateKind, DataChange, ModifyKind};
        assert!(!changes_content(&EventKind::Access(AccessKind::Open(
            AccessMode::Read
        ))));
        assert!(!changes_content(&EventKind::Access(AccessKind::Close(
            AccessMode::Read
        ))));
        assert!(!changes_content(&EventKind::Access(AccessKind::Close(
            AccessMode::Write
        ))));
        assert!(changes_content(&EventKind::Modify(ModifyKind::Data(
            DataChange::Content
        ))));
        assert!(changes_content(&EventKind::Create(CreateKind::File)));
    }

    #[test]
    fn filters_for_inputs_that_change_the_workspace() {
        let root = Path::new("/workspace");
        assert!(workspace_input(root, Path::new("/workspace/src/lib.rs")));
        assert!(workspace_input(
            root,
            Path::new("/workspace/web/src/App.jsx")
        ));
        assert!(!workspace_input(
            root,
            Path::new("/workspace/web/node_modules/react/index.js")
        ));
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("web")).unwrap();
        std::fs::write(project.path().join("web/package.json"), "{}").unwrap();
        // A package's build output is ignored; a Rust module named `dist` is not.
        assert!(!workspace_input(
            project.path(),
            &project.path().join("web/dist/assets/index.js")
        ));
        assert!(workspace_input(
            project.path(),
            &project.path().join("src/dist/mod.rs")
        ));
        assert!(!workspace_input(
            root,
            Path::new("/workspace/src/server/quint/saving.qnt")
        ));
        assert!(workspace_input(
            root,
            Path::new("/workspace/.vantage/config.toml")
        ));
        assert!(!workspace_input(
            root,
            Path::new("/workspace/target/generated.rs")
        ));
        assert!(!workspace_input(
            root,
            Path::new("/workspace/docs/notes.md")
        ));
        assert!(workspace_input(root, Path::new("/workspace/.git/index")));
        assert!(workspace_input(
            root,
            Path::new("/workspace/.git/refs/heads/main")
        ));
        assert!(!workspace_input(
            root,
            Path::new("/workspace/.git/objects/ab/cdef")
        ));
    }

    #[tokio::test]
    async fn reports_workspace_and_note_changes_separately() {
        let directory = tempfile::tempdir().unwrap();
        // Watchers report canonical paths, such as /private/var on macOS.
        let folder = |name: &str| -> PathBuf {
            let path = directory.path().join(name);
            std::fs::create_dir_all(&path).unwrap();
            path.canonicalize().unwrap()
        };
        let (root, notes) = (folder("workspace"), folder("notes"));
        let notes_filter = notes.clone();
        let (_watcher, mut changes) =
            WorkspaceWatcher::start(&root, &notes, move |path| path.starts_with(&notes_filter))
                .unwrap();
        let mut next = async || {
            tokio::time::timeout(Duration::from_secs(10), changes.recv())
                .await
                .expect("no change reported")
        };

        std::fs::write(notes.join("idea.md"), "# Idea\n").unwrap();
        assert_eq!(next().await, Some(Change::Notes));
        std::fs::write(root.join("lib.rs"), "").unwrap();
        assert_eq!(next().await, Some(Change::Workspace));
    }

    /// Plays the watcher's file events into `debounce` as runs of its model
    /// (`watch/quint/debounce.qnt`) do, on a paused clock: an event well within
    /// the quiet period, or the period passing.
    struct DebounceDriver {
        runtime: tokio::runtime::Runtime,
        events: Option<mpsc::UnboundedSender<Change>>,
        reported: Option<mpsc::UnboundedReceiver<Change>>,
        task: Option<JoinHandle<()>>,
        seen: Vec<Change>,
    }

    impl Default for DebounceDriver {
        fn default() -> Self {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .start_paused(true)
                .build()
                .unwrap();
            Self {
                runtime,
                events: None,
                reported: None,
                task: None,
                seen: Vec::new(),
            }
        }
    }

    impl DebounceDriver {
        fn init(&mut self) {
            if let Some(task) = self.task.take() {
                task.abort();
            }
            let (events, raw) = mpsc::unbounded_channel();
            let (changes, reported) = mpsc::unbounded_channel();
            self.task = Some(self.runtime.spawn(debounce(raw, changes)));
            self.events = Some(events);
            self.reported = Some(reported);
            self.seen.clear();
        }

        /// Lets `duration` pass, then collects what the debouncer reported.
        fn wait(&mut self, duration: Duration) {
            let reported = self.reported.as_mut().unwrap();
            let seen = &mut self.seen;
            self.runtime.block_on(async {
                tokio::time::advance(duration).await;
                // Lets the debouncer handle what it was sent and any timeout due.
                for _ in 0..10 {
                    tokio::task::yield_now().await;
                }
                while let Ok(change) = reported.try_recv() {
                    seen.push(change);
                }
            });
        }
    }

    impl quint_connect::Driver for DebounceDriver {
        type State = DebounceState;

        fn step(&mut self, step: &quint_connect::Step) -> quint_connect::Result {
            use quint_connect::switch;
            switch!(step {
                init,
                event(change: Change) => {
                    self.events.as_ref().unwrap().send(change)?;
                    self.wait(Duration::from_millis(1));
                },
                quiet => self.wait(QUIET + Duration::from_millis(1)),
            })
        }
    }

    /// What has been reported so far, which must match the model's after every step.
    #[derive(Debug, PartialEq, serde::Deserialize)]
    struct DebounceState {
        reported: Vec<Change>,
    }

    impl quint_connect::State<DebounceDriver> for DebounceState {
        fn from_driver(driver: &DebounceDriver) -> quint_connect::Result<Self> {
            Ok(Self {
                reported: driver.seen.clone(),
            })
        }
    }

    #[quint_connect::quint_run(
        spec = "src/server/watch/quint/debounce.qnt",
        max_samples = 50,
        max_steps = 12
    )]
    fn debounces_as_its_model_does() -> impl quint_connect::Driver {
        DebounceDriver::default()
    }
}
