//! What changed in the workspace since its last commit, as `git status` sees
//! it: the modules added or modified since, and the modules the commit has
//! that are gone now, with the edges they had.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use anyhow::{Context, bail};
use serde::Serialize;

use super::Workspace;
use super::model::{Edge, Module};

#[derive(Debug, Clone, Default, Serialize)]
pub(crate) struct Changes {
    /// Each changed module's change, by id.
    modules: BTreeMap<String, ModuleChange>,
    /// The last commit's modules that are gone now.
    removed: Vec<Module>,
    /// The last commit's edges from or to a removed module.
    removed_edges: Vec<Edge>,
    /// The changed modules whose changes are all staged, so the index has
    /// them in full.
    staged: BTreeSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ModuleChange {
    /// Its file is new: untracked, or added to the index.
    Added,
    /// Its file, or a test file of its, changed.
    Modified,
}

/// Works out each workspace's changes, analyzing each commit it compares with
/// once.
pub(crate) struct ChangeTracker {
    /// The revision changes are counted from, as git names it: `HEAD` (the
    /// last commit) unless told otherwise, such as `main` or a commit.
    base: String,
    committed: Mutex<Option<(String, Arc<Workspace>)>>,
}

impl Default for ChangeTracker {
    fn default() -> Self {
        Self::since("HEAD".to_owned())
    }
}

impl ChangeTracker {
    /// Counts changes from `base`, a revision as git names it.
    pub(crate) fn since(base: String) -> Self {
        Self {
            base,
            committed: Mutex::new(None),
        }
    }

    pub(crate) fn base(&self) -> &str {
        &self.base
    }

    /// The changes in `workspace` since the base revision; none outside a git
    /// repository, or if git is not installed. Without a base commit yet (a
    /// new repository), every file git reports counts as new.
    pub(crate) fn changes(&self, workspace: &Workspace) -> Changes {
        let Some(repository) = git_text(workspace.root(), &["rev-parse", "--show-toplevel"])
            .and_then(|top| PathBuf::from(top.trim()).canonicalize().ok())
        else {
            return Changes::default();
        };
        let Some(status) = git(
            workspace.root(),
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--no-renames",
                "--",
                ".",
            ],
        ) else {
            return Changes::default();
        };
        let status = parse_status(&status, &repository);
        let base = git_text(
            workspace.root(),
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{}^{{commit}}", self.base),
            ],
        )
        .map(|commit| commit.trim().to_owned());
        let files = match &base {
            Some(commit) => {
                let Some(diff) = git(
                    workspace.root(),
                    &[
                        "diff",
                        "--name-status",
                        "-z",
                        "--no-renames",
                        commit,
                        "--",
                        ".",
                    ],
                ) else {
                    return Changes::default();
                };
                files_since(&diff, &repository, &status)
            }
            None => status,
        };
        if files.is_empty() {
            return Changes::default();
        }
        let (modules, unstaged_modules) = module_changes(workspace, &files);
        let staged = modules
            .keys()
            .filter(|id| !unstaged_modules.contains(*id))
            .cloned()
            .collect();
        let mut changes = Changes {
            modules,
            staged,
            ..Changes::default()
        };
        // Without a base commit, nothing was there to remove.
        if let Some(commit) = base {
            match self.committed(workspace, &repository, &commit) {
                Ok(committed) => changes.removed_since(workspace, &committed),
                Err(error) => eprintln!("vantage: reading {}: {error:#}", self.base),
            }
        }
        changes
    }

    fn committed(
        &self,
        workspace: &Workspace,
        repository: &Path,
        head: &str,
    ) -> anyhow::Result<Arc<Workspace>> {
        let mut cache = self.committed.lock().expect("committed workspace lock");
        if let Some((commit, committed)) = cache.as_ref()
            && commit == head
        {
            return Ok(committed.clone());
        }
        let committed = Arc::new(load_commit(workspace.root(), repository, head)?);
        *cache = Some((head.to_owned(), committed.clone()));
        Ok(committed)
    }
}

impl Changes {
    fn removed_since(&mut self, workspace: &Workspace, committed: &Workspace) {
        let current = workspace.module_ids().collect::<HashSet<_>>();
        self.removed = committed
            .modules
            .iter()
            .filter(|module| !current.contains(module.id.as_str()))
            .cloned()
            .collect();
        let removed = self
            .removed
            .iter()
            .map(|module| module.id.as_str())
            .collect::<HashSet<_>>();
        self.removed_edges = committed
            .edges
            .iter()
            .filter(|edge| {
                removed.contains(edge.source.as_str()) || removed.contains(edge.target.as_str())
            })
            .cloned()
            .collect();
    }
}

/// The files `git diff --name-status -z <base>` lists, which differ between the
/// base and the working tree, and the untracked ones `status` has. A change is
/// staged when the working tree has nothing the index does not, as `status`
/// tells; one committed since the base has nothing unstaged either.
fn files_since(diff: &[u8], repository: &Path, status: &[StatusEntry]) -> Vec<StatusEntry> {
    let unstaged = status
        .iter()
        .filter(|entry| !entry.staged)
        .map(|entry| entry.path.as_path())
        .collect::<HashSet<_>>();
    let mut files = diff
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .collect::<Vec<_>>()
        .as_chunks::<2>()
        .0
        .iter()
        .filter_map(|[code, path]| {
            let code = std::str::from_utf8(code).ok()?;
            let path = repository.join(std::str::from_utf8(path).ok()?);
            let change = match code {
                "A" => FileChange::Added,
                "D" => FileChange::Deleted,
                _ => FileChange::Modified,
            };
            let staged = !unstaged.contains(path.as_path());
            Some(StatusEntry {
                path,
                change,
                staged,
                untracked: false,
            })
        })
        .collect::<Vec<_>>();
    // `git diff` leaves out what git does not track yet.
    files.extend(status.iter().filter(|entry| entry.untracked).cloned());
    files
}

/// One `git status` entry: the file, how it changed, and whether all of the
/// change is staged.
#[derive(Clone)]
struct StatusEntry {
    path: PathBuf,
    change: FileChange,
    staged: bool,
    untracked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileChange {
    Added,
    Modified,
    Deleted,
}

/// `git status --porcelain=v1 -z` entries as absolute paths: `XY path`, with
/// paths relative to the repository's top, `X` the staged change and `Y` the
/// unstaged one.
fn parse_status(status: &[u8], repository: &Path) -> Vec<StatusEntry> {
    status
        .split(|byte| *byte == 0)
        .filter_map(|entry| {
            let entry = std::str::from_utf8(entry).ok()?;
            let (codes, path) = (entry.get(..2)?, entry.get(3..)?);
            let change = match codes {
                "??" => FileChange::Added,
                _ if codes.starts_with('A') => FileChange::Added,
                _ if codes.contains('D') => FileChange::Deleted,
                _ => FileChange::Modified,
            };
            Some(StatusEntry {
                path: repository.join(path),
                change,
                staged: codes != "??" && codes.ends_with(' '),
                untracked: codes == "??",
            })
        })
        .collect()
}

/// The modules whose files changed, and those with changes not staged yet. A
/// module counts as added only when its own file is new; a deleted file's
/// module, if it still exists, is modified.
fn module_changes(
    workspace: &Workspace,
    files: &[StatusEntry],
) -> (BTreeMap<String, ModuleChange>, HashSet<String>) {
    let mut changes = BTreeMap::new();
    let mut unstaged = HashSet::new();
    for entry in files {
        let Some((id, test_file)) = module_of(workspace, &entry.path) else {
            continue;
        };
        if !entry.staged {
            unstaged.insert(id.clone());
        }
        let change = if entry.change == FileChange::Added && test_file.is_none() {
            ModuleChange::Added
        } else {
            ModuleChange::Modified
        };
        changes
            .entry(id)
            .and_modify(|existing| {
                if change == ModuleChange::Added {
                    *existing = change;
                }
            })
            .or_insert(change);
    }
    (changes, unstaged)
}

/// The module `path` belongs to: as its source or test file (see
/// `Workspace::module_at`). A deleted file is matched by its path alone.
fn module_of(workspace: &Workspace, path: &Path) -> Option<(String, Option<String>)> {
    if let Some((id, test_file)) = workspace.module_at(path) {
        return Some((id.to_owned(), test_file.map(str::to_owned)));
    }
    let relative = super::relative_path(workspace.root(), path);
    workspace.modules.iter().find_map(|module| {
        let owns = module.source_path.as_deref() == Some(path)
            || module
                .tests
                .iter()
                .any(|test| test.file() == Some(relative.as_str()));
        owns.then(|| (module.id.clone(), Some(relative.clone())))
    })
}

/// `path` as of the base revision and as staged, each `None` when the base or
/// the index does not have it (a new file, or one not added).
pub(crate) struct Committed {
    pub(crate) base: Option<String>,
    pub(crate) index: Option<String>,
}

/// `path` as of `base` (a revision as git names it) and as staged; `None`
/// outside a git repository, or without git.
pub(crate) fn committed_text(path: &Path, base: &str) -> Option<Committed> {
    let folder = path.parent()?;
    let repository = git_text(folder, &["rev-parse", "--show-toplevel"])
        .and_then(|top| PathBuf::from(top.trim()).canonicalize().ok())?;
    let relative = path.canonicalize().ok()?;
    let relative = relative
        .strip_prefix(&repository)
        .ok()?
        .to_string_lossy()
        .replace('\\', "/");
    let show = |object: String| {
        git(&repository, &["show", &object]).and_then(|bytes| String::from_utf8(bytes).ok())
    };
    Some(Committed {
        base: show(format!("{base}:{relative}")),
        index: show(format!(":{relative}")),
    })
}

/// The workspace as of `commit`, analyzed from a copy of its files.
fn load_commit(root: &Path, repository: &Path, commit: &str) -> anyhow::Result<Workspace> {
    let copy = tempfile::tempdir().context("creating a folder for the last commit")?;
    let mut archive = Command::new("git")
        .arg("-C")
        .arg(repository)
        .args(["archive", "--format=tar", commit])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("running git archive")?;
    let unpacked = Command::new("tar")
        .arg("-x")
        .arg("-C")
        .arg(copy.path())
        .stdin(archive.stdout.take().context("git archive's output")?)
        .stderr(Stdio::null())
        .status()
        .context("running tar")?;
    if !archive.wait()?.success() || !unpacked.success() {
        bail!("could not copy commit {commit}");
    }
    let prefix = root.strip_prefix(repository).unwrap_or(Path::new(""));
    Workspace::load(&copy.path().join(prefix))
}

/// Runs git in `root` without taking optional locks, so asking for the status
/// never rewrites the index, which the server's watcher would notice.
fn git(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let output = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(root)
        .args(args)
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output.status.success().then_some(output.stdout)
}

fn git_text(root: &Path, args: &[&str]) -> Option<String> {
    String::from_utf8(git(root, args)?).ok()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn run(root: &Path, args: &[&str]) {
        let status = Command::new("git")
            .arg("-C")
            .arg(root)
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn write(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn finds_added_modified_and_removed_modules_since_the_last_commit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        write(
            root,
            "Cargo.toml",
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        );
        write(root, "src/lib.rs", "mod engine;\nmod old;\nmod same;\n");
        write(root, "src/engine.rs", "pub fn run() {}\n");
        write(root, "src/old.rs", "use crate::engine;\n");
        write(root, "src/same.rs", "pub fn same() {}\n");
        run(root, &["init", "-q"]);
        run(root, &["add", "."]);
        run(
            root,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "-m",
                "first",
            ],
        );

        let tracker = ChangeTracker::default();
        let workspace = Workspace::load(root).unwrap();
        let unchanged = tracker.changes(&workspace);
        assert!(unchanged.modules.is_empty() && unchanged.removed.is_empty());

        write(root, "src/lib.rs", "mod engine;\nmod fresh;\nmod same;\n");
        write(root, "src/engine.rs", "pub fn run() { let _ = 1; }\n");
        write(root, "src/fresh.rs", "pub fn new() {}\n");
        fs::remove_file(root.join("src/old.rs")).unwrap();
        run(root, &["add", "src/engine.rs"]);
        let workspace = Workspace::load(root).unwrap();
        let changes = tracker.changes(&workspace);
        assert_eq!(
            changes
                .staged
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["sample::engine"]
        );

        assert_eq!(
            changes.modules.into_iter().collect::<Vec<_>>(),
            [
                ("sample".to_owned(), ModuleChange::Modified),
                ("sample::engine".to_owned(), ModuleChange::Modified),
                ("sample::fresh".to_owned(), ModuleChange::Added),
            ]
        );
        assert_eq!(
            changes
                .removed
                .iter()
                .map(|module| module.id.as_str())
                .collect::<Vec<_>>(),
            ["sample::old"]
        );
        assert!(
            changes
                .removed_edges
                .iter()
                .any(|edge| edge.source == "sample::old" && edge.target == "sample::engine")
        );
    }

    #[test]
    fn reads_a_file_as_of_the_last_commit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        write(root, "src/lib.rs", "old\n");
        run(root, &["init", "-q"]);
        run(root, &["add", "."]);
        run(
            root,
            &[
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "-m",
                "first",
            ],
        );
        write(root, "src/lib.rs", "staged\n");
        run(root, &["add", "src/lib.rs"]);
        write(root, "src/lib.rs", "new\n");
        write(root, "src/fresh.rs", "fresh\n");
        let lib = committed_text(&root.join("src/lib.rs"), "HEAD").unwrap();
        assert_eq!(
            (lib.base.as_deref(), lib.index.as_deref()),
            (Some("old\n"), Some("staged\n"))
        );
        let fresh = committed_text(&root.join("src/fresh.rs"), "HEAD").unwrap();
        assert_eq!((fresh.base, fresh.index), (None, None));
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "a.rs", "a\n");
        assert!(committed_text(&outside.path().join("a.rs"), "HEAD").is_none());
    }

    #[test]
    fn has_no_changes_outside_a_repository() {
        let temp = tempfile::tempdir().unwrap();
        write(
            temp.path(),
            "Cargo.toml",
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        );
        write(temp.path(), "src/lib.rs", "pub fn run() {}\n");
        let workspace = Workspace::load(temp.path()).unwrap();
        assert!(
            ChangeTracker::default()
                .changes(&workspace)
                .modules
                .is_empty()
        );
    }

    #[test]
    fn counts_changes_from_another_revision() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let commit = |message: &str| {
            run(root, &["add", "-A"]);
            run(
                root,
                &[
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "commit",
                    "-q",
                    "-m",
                    message,
                ],
            );
        };
        write(
            root,
            "Cargo.toml",
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        );
        write(root, "src/lib.rs", "mod engine;\nmod old;\n");
        write(root, "src/engine.rs", "pub fn run() {}\n");
        write(root, "src/old.rs", "");
        run(root, &["init", "-q", "-b", "main"]);
        commit("first");
        run(root, &["checkout", "-q", "-b", "feature"]);
        write(root, "src/lib.rs", "mod engine;\nmod fresh;\n");
        write(root, "src/engine.rs", "pub fn run() { let _ = 1; }\n");
        write(root, "src/fresh.rs", "");
        fs::remove_file(root.join("src/old.rs")).unwrap();
        commit("second");
        write(root, "src/fresh.rs", "pub fn new() {}\n");

        let workspace = Workspace::load(root).unwrap();
        let changes = ChangeTracker::since("main".to_owned()).changes(&workspace);
        assert_eq!(
            changes.modules.into_iter().collect::<Vec<_>>(),
            [
                ("sample".to_owned(), ModuleChange::Modified),
                ("sample::engine".to_owned(), ModuleChange::Modified),
                ("sample::fresh".to_owned(), ModuleChange::Added),
            ]
        );
        // What was committed since `main` is recorded; `fresh` was edited since.
        assert_eq!(
            changes
                .staged
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["sample", "sample::engine"]
        );
        assert_eq!(
            changes
                .removed
                .iter()
                .map(|module| module.id.as_str())
                .collect::<Vec<_>>(),
            ["sample::old"]
        );
        let lib = committed_text(&root.join("src/lib.rs"), "main").unwrap();
        assert_eq!(lib.base.as_deref(), Some("mod engine;\nmod old;\n"));
    }
}
