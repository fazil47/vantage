//! Standalone documentation server entry point.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, bail};

use crate::browser;
use crate::server::{DocumentationServer, Options};

/// Serves the workspace at `root` (or the current directory) on `port` (any
/// free one if 0). The pages' token comes from `VANTAGE_TOKEN` when it is
/// set, which keeps it out of the process list, or else is made up. `diff`
/// chooses what the changes compare (see `Comparison`); by default, the
/// working tree with the last commit.
pub fn serve(
    root: Option<PathBuf>,
    open_browser: bool,
    port: u16,
    diff: Option<String>,
) -> anyhow::Result<()> {
    let root = match root {
        Some(root) => root,
        None => std::env::current_dir()?,
    };
    let token = std::env::var("VANTAGE_TOKEN")
        .ok()
        .filter(|token| !token.trim().is_empty());
    let mut options = Options {
        port,
        token,
        ..Options::default()
    };
    // Kept until the server stops, when it is removed.
    let mut worktree = None;
    let mut served = root.clone();
    if let Some(spec) = diff {
        let comparison = Comparison::parse(&spec);
        options.base = Some(comparison.base(&root)?);
        if let Some(target) = &comparison.target {
            let checkout = Worktree::checkout(&root, &commit(&root, target)?)?;
            served = checkout.root.clone();
            options.notes_root = Some(root.clone());
            worktree = Some(checkout);
        }
        options.comparison = Some(spec);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let server = DocumentationServer::new(served, HashMap::new(), options).await?;
        let url = server.open_url().await?;
        println!("vantage: serving {url}");
        if open_browser && let Err(error) = browser::open_url(&url) {
            eprintln!("vantage: failed to open browser: {error:#}");
        }
        tokio::signal::ctrl_c().await?;
        Ok::<_, anyhow::Error>(())
    })?;
    drop(worktree);
    Ok(())
}

/// What `--diff` compares, read as `git diff` reads its revisions: one
/// revision (`main`, `HEAD~3`, a commit) is compared with the working tree;
/// `A..B` or `A B` compares commit `B` with `A`; and `A...B` compares `B` with
/// where it branched from `A`. A side left out is `HEAD`.
#[derive(Debug, PartialEq, Eq)]
struct Comparison {
    base: String,
    /// The commit shown; the working tree when none.
    target: Option<String>,
    /// Whether the base is where `target` and `base` branched apart.
    merge_base: bool,
}

impl Comparison {
    fn parse(spec: &str) -> Self {
        let side = |revision: &str| {
            let revision = revision.trim();
            if revision.is_empty() {
                "HEAD".to_owned()
            } else {
                revision.to_owned()
            }
        };
        let range = |base: &str, target: &str, merge_base| Self {
            base: side(base),
            target: Some(side(target)),
            merge_base,
        };
        if let Some((base, target)) = spec.split_once("...") {
            return range(base, target, true);
        }
        if let Some((base, target)) = spec.split_once("..") {
            return range(base, target, false);
        }
        let words = spec.split_whitespace().collect::<Vec<_>>();
        if let [base, target] = words[..] {
            return range(base, target, false);
        }
        Self {
            base: side(spec),
            target: None,
            merge_base: false,
        }
    }

    /// The revision changes count from: the base as written, so a branch
    /// that moves is followed, or the commit where the two sides branched.
    fn base(&self, root: &Path) -> anyhow::Result<String> {
        commit(root, &self.base)?;
        match &self.target {
            Some(target) if self.merge_base => {
                let found = git(root, &["merge-base", &self.base, target])
                    .with_context(|| format!("{} and {target} share no commit", self.base))?;
                Ok(found.trim().to_owned())
            }
            _ => Ok(self.base.clone()),
        }
    }
}

/// The commit `revision` names in the repository at `root`.
fn commit(root: &Path, revision: &str) -> anyhow::Result<String> {
    let found = git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            &format!("{revision}^{{commit}}"),
        ],
    )
    .with_context(|| format!("{revision} names no commit in {}", root.display()))?;
    Ok(found.trim().to_owned())
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .stderr(Stdio::null())
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// A commit checked out in a folder of its own with `git worktree`, so it can
/// be served without touching the working tree; removed when dropped.
struct Worktree {
    repository: PathBuf,
    path: PathBuf,
    /// The workspace's root inside the checkout.
    root: PathBuf,
    _folder: tempfile::TempDir,
}

impl Worktree {
    fn checkout(root: &Path, commit: &str) -> anyhow::Result<Self> {
        let repository = git(root, &["rev-parse", "--show-toplevel"])
            .map(|top| PathBuf::from(top.trim()))
            .context("--diff with two sides needs a git repository")?
            .canonicalize()?;
        let inside = root.canonicalize()?;
        let inside = inside.strip_prefix(&repository).unwrap_or(Path::new(""));
        let folder = tempfile::tempdir().context("creating a folder for the checkout")?;
        // Named as the repository is, so pages are titled the same.
        let path = folder
            .path()
            .join(repository.file_name().unwrap_or("repository".as_ref()));
        let added = Command::new("git")
            .arg("-C")
            .arg(&repository)
            .args(["worktree", "add", "--detach", "--quiet"])
            .arg(&path)
            .arg(commit)
            .status()
            .context("running git worktree")?;
        if !added.success() {
            bail!("could not check out {commit}");
        }
        Ok(Self {
            root: path.join(inside),
            repository,
            path,
            _folder: folder,
        })
    }
}

impl Drop for Worktree {
    fn drop(&mut self) {
        let _ = Command::new("git")
            .arg("-C")
            .arg(&self.repository)
            .args(["worktree", "remove", "--force"])
            .arg(&self.path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_revisions_as_git_diff_does() {
        let compare = |base: &str, target: Option<&str>, merge_base| Comparison {
            base: base.to_owned(),
            target: target.map(str::to_owned),
            merge_base,
        };
        assert_eq!(Comparison::parse("main"), compare("main", None, false));
        assert_eq!(Comparison::parse("HEAD~3"), compare("HEAD~3", None, false));
        assert_eq!(
            Comparison::parse("main..feature"),
            compare("main", Some("feature"), false)
        );
        assert_eq!(
            Comparison::parse("main feature"),
            compare("main", Some("feature"), false)
        );
        assert_eq!(
            Comparison::parse("main...feature"),
            compare("main", Some("feature"), true)
        );
        assert_eq!(
            Comparison::parse("main.."),
            compare("main", Some("HEAD"), false)
        );
        assert_eq!(
            Comparison::parse("...feature"),
            compare("HEAD", Some("feature"), true)
        );
    }
}
