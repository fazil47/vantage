//! Cargo package discovery.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

#[derive(Debug, Clone)]
pub(super) struct Package {
    pub(super) name: String,
    pub(super) lib_crate_name: Option<String>,
    pub(super) lib_rs: Option<PathBuf>,
    pub(super) main_rs: Option<PathBuf>,
    /// Its other programs, each a crate of its own: `src/bin`'s, its
    /// examples, and those its manifest names.
    pub(super) programs: Vec<Program>,
}

/// A program of a package other than its `src/main.rs`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Program {
    /// Its target's name, as cargo's `--bin` and `--example` take it.
    pub(super) target: String,
    pub(super) path: PathBuf,
    pub(super) example: bool,
}

impl Program {
    /// The name of its crate, and of the crate's root module.
    pub(super) fn crate_name(&self) -> String {
        rustc_crate_name(&self.target)
    }
}

impl Package {
    pub(super) fn crate_root(&self) -> String {
        self.lib_crate_name
            .clone()
            .unwrap_or_else(|| rustc_crate_name(&self.name))
    }

    pub(super) fn local_aliases(&self) -> Vec<String> {
        let mut names = vec![self.name.clone(), rustc_crate_name(&self.name)];
        if let Some(lib) = &self.lib_crate_name {
            names.push(lib.clone());
        }
        names.sort();
        names.dedup();
        names
    }
}

pub(super) fn find_root(start: &Path) -> Result<PathBuf> {
    let start = start
        .canonicalize()
        .with_context(|| format!("workspace path not found: {}", start.display()))?;
    for directory in start.ancestors() {
        if directory.join("Cargo.toml").is_file() {
            return Ok(directory.to_path_buf());
        }
    }
    bail!(
        "no Cargo workspace found: no Cargo.toml at or above {}",
        start.display()
    )
}

pub(super) fn discover_packages(codebase: &Path) -> Result<Vec<Package>> {
    let manifest = codebase.join("Cargo.toml");
    let text = std::fs::read_to_string(&manifest)
        .with_context(|| format!("reading {}", manifest.display()))?;
    let value: toml::Value =
        toml::from_str(&text).with_context(|| format!("parsing {}", manifest.display()))?;

    if let Some(workspace) = value.get("workspace") {
        let members = workspace
            .get("members")
            .and_then(toml::Value::as_array)
            .context("workspace Cargo.toml missing [workspace].members")?;
        let mut packages = Vec::new();
        for member in members {
            let relative = member
                .as_str()
                .context("workspace member must be a string path")?;
            if relative.contains('*') {
                continue;
            }
            if let Some(package) = package_from_dir(&codebase.join(relative))? {
                packages.push(package);
            }
        }
        if packages.is_empty() {
            bail!("no analyzable packages in {}", codebase.display());
        }
        return Ok(packages);
    }

    package_from_dir(codebase)?.map_or_else(
        || Err(anyhow::anyhow!("no Rust target in {}", codebase.display())),
        |package| Ok(vec![package]),
    )
}

fn package_from_dir(directory: &Path) -> Result<Option<Package>> {
    let manifest = directory.join("Cargo.toml");
    if !manifest.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&manifest)
        .with_context(|| format!("reading {}", manifest.display()))?;
    let value: toml::Value =
        toml::from_str(&text).with_context(|| format!("parsing {}", manifest.display()))?;
    let Some(package) = value.get("package") else {
        return Ok(None);
    };
    let name = package
        .get("name")
        .and_then(toml::Value::as_str)
        .with_context(|| format!("missing package.name in {}", manifest.display()))?
        .to_owned();

    let source = directory.join("src");
    let lib_rs = source
        .join("lib.rs")
        .is_file()
        .then(|| source.join("lib.rs"));
    let main_rs = source
        .join("main.rs")
        .is_file()
        .then(|| source.join("main.rs"));
    let mut others = programs(
        directory,
        &value,
        "bin",
        "autobins",
        &source.join("bin"),
        false,
    );
    let examples = directory.join("examples");
    others.extend(programs(
        directory,
        &value,
        "example",
        "autoexamples",
        &examples,
        true,
    ));
    if lib_rs.is_none() && main_rs.is_none() && others.is_empty() {
        return Ok(None);
    }

    let lib_crate_name = lib_rs.as_ref().map(|_| {
        value
            .get("lib")
            .and_then(|library| library.get("name"))
            .and_then(toml::Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| rustc_crate_name(&name))
    });

    Ok(Some(Package {
        name,
        lib_crate_name,
        lib_rs,
        main_rs,
        programs: others,
    }))
}

/// The programs of one kind (`bin` or `example`) a package has, as cargo
/// finds them: unless the manifest's `auto` key is false, each `<name>.rs`
/// and `<name>/main.rs` in `folder`, then each `[[kind]]` table the
/// manifest has, by its `path` or, without one, where cargo looks for its
/// name in `folder`. The first program of a name counts.
fn programs(
    directory: &Path,
    manifest: &toml::Value,
    kind: &str,
    auto: &str,
    folder: &Path,
    example: bool,
) -> Vec<Program> {
    let mut found: Vec<Program> = Vec::new();
    let mut add = |target: String, path: PathBuf| {
        if path.is_file() && !found.iter().any(|program| program.target == target) {
            found.push(Program {
                target,
                path,
                example,
            });
        }
    };
    let declared = manifest
        .get(kind)
        .and_then(toml::Value::as_array)
        .cloned()
        .unwrap_or_default();
    for table in &declared {
        let Some(name) = table.get("name").and_then(toml::Value::as_str) else {
            continue;
        };
        let path = match table.get("path").and_then(toml::Value::as_str) {
            Some(path) => directory.join(path),
            None if folder.join(format!("{name}.rs")).is_file() => {
                folder.join(format!("{name}.rs"))
            }
            None => folder.join(name).join("main.rs"),
        };
        add(name.to_owned(), path);
    }
    let automatic = manifest
        .get("package")
        .and_then(|package| package.get(auto))
        .and_then(toml::Value::as_bool)
        .unwrap_or(true);
    if automatic && let Ok(entries) = std::fs::read_dir(folder) {
        let mut entries = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .collect::<Vec<_>>();
        entries.sort();
        for path in entries {
            let Some(stem) = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .map(str::to_owned)
            else {
                continue;
            };
            if path.is_dir() {
                add(stem, path.join("main.rs"));
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                add(stem, path);
            }
        }
    }
    found
}

fn rustc_crate_name(name: &str) -> String {
    name.replace('-', "_")
}
