//! The debugger's Rust language plugin: builds a crate's test or program
//! with cargo and runs it under the lldb adapter (see `lldb`), with
//! `rust/language.py` to read Rust through lldb and the plugins for Rust
//! libraries (wgpu, bevy, egui).

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, bail};
use serde_json::{Value, json};

use super::{Launch, lldb};
use crate::analysis::{
    CodeRegion, FunctionDefinition, RustTest, function_definitions, function_reads,
};

const LANGUAGE: &str = include_str!("rust/language.py");
/// The plugins for Rust libraries, by name (see `Plugin` in the adapter).
const PLUGINS: [(&str, &str); 3] = [
    ("wgpu", include_str!("rust/wgpu.py")),
    ("bevy", include_str!("rust/bevy.py")),
    ("egui", include_str!("rust/egui.py")),
];

/// What to run: one test of a crate, or a crate's program.
#[derive(Debug, Clone)]
pub(in crate::server) enum Target {
    Test(RustTest),
    /// `example` names the example to build, for a crate that is one;
    /// `cargo build` builds every binary already.
    Program {
        crate_name: String,
        example: Option<String>,
    },
}

impl Target {
    /// What the page calls the run.
    pub(super) fn label(&self) -> String {
        match self {
            Target::Test(test) => test.filter.clone(),
            Target::Program { crate_name, .. } => crate_name.clone(),
        }
    }
}

/// The module of `regions` that line `line` of `file` is in: the smallest
/// region of the file that holds it.
fn module_at<'a>(regions: &'a [CodeRegion], file: &Path, line: usize) -> Option<&'a str> {
    regions
        .iter()
        .filter(|region| region.file == file)
        .filter_map(|region| match region.lines {
            None => Some((usize::MAX, region)),
            Some((first, last)) if first <= line && line <= last => Some((last - first, region)),
            Some(_) => None,
        })
        .min_by_key(|(size, _)| *size)
        .map(|(_, region)| region.module.as_str())
}

/// The file module `module`'s code is in.
pub(super) fn module_file(regions: &[CodeRegion], module: &str) -> Option<PathBuf> {
    regions
        .iter()
        .find(|region| region.module == module)
        .map(|region| region.file.clone())
}

/// The functions of module `module`, its public ones first.
pub(super) fn functions(regions: &[CodeRegion], module: &str) -> Vec<FunctionDefinition> {
    let files = regions
        .iter()
        .filter(|region| region.module == module)
        .map(|region| region.file.clone())
        .collect::<std::collections::BTreeSet<_>>();
    let mut found = files
        .iter()
        .flat_map(|file| function_definitions(file))
        .filter(|function| module_at(regions, &function.file, function.lines.0) == Some(module))
        .collect::<Vec<_>>();
    found.sort_by_key(|function| !function.public);
    found
}

/// Where the functions that breakpoints `keys` name are (`module#name`, see
/// `Debugger::set_breakpoints`), as the adapter finds them: by file and
/// signature lines.
pub(super) fn function_places(regions: &[CodeRegion], keys: &[(&str, &str)]) -> Vec<Value> {
    keys.iter()
        .flat_map(|(module, name)| {
            functions(regions, module)
                .into_iter()
                .filter(move |function| function.name == *name)
        })
        .map(|function| json!({ "file": function.file, "lines": function.lines }))
        .collect()
}

/// Builds `target` and readies the adapter to run it, in `folder`.
pub(super) async fn launch(
    root: &Path,
    target: &Target,
    regions: Vec<CodeRegion>,
    folder: &Path,
) -> anyhow::Result<Launch> {
    let built = {
        let (root, target) = (root.to_path_buf(), target.clone());
        tokio::task::spawn_blocking(move || build(&root, &target)).await??
    };
    let (program, package) = built;
    let (args, skip) = match target {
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
    // What each function does with its parameters, for the data-flow arrows.
    let files = regions
        .iter()
        .map(|region| region.file.clone())
        .collect::<std::collections::BTreeSet<_>>();
    let functions = files
        .iter()
        .flat_map(|file| function_reads(file))
        .collect::<Vec<_>>();
    let (adapter, plugins) = lldb::adapter(folder, LANGUAGE, &PLUGINS).await?;
    Ok(Launch {
        adapter,
        start: json!({
            "program": program,
            "args": args,
            "cwd": package,
            "regions": regions,
            "skip": skip,
            "functions": functions,
            "plugins": plugins,
        }),
    })
}

/// Builds what `target` runs, returning the executable cargo made (the test
/// harness of the test's crate, or the crate's program) and its package's
/// folder, where `cargo test` and `cargo run` run it from.
fn build(root: &Path, target: &Target) -> anyhow::Result<(PathBuf, PathBuf)> {
    let (mut args, crate_name, test): (Vec<&str>, &str, bool) = match target {
        Target::Test(test) => (
            // Every member, not only a workspace's default ones.
            vec!["test", "--no-run", "--workspace", "--message-format=json"],
            &test.crate_name,
            true,
        ),
        Target::Program { crate_name, .. } => (
            vec!["build", "--workspace", "--message-format=json"],
            crate_name,
            false,
        ),
    };
    if let Target::Program {
        example: Some(example),
        ..
    } = target
    {
        args.extend(["--example", example]);
    }
    let output = std::process::Command::new("cargo")
        .args(&args)
        .current_dir(root)
        .stdin(Stdio::null())
        .output()
        .context("running cargo")?;
    let wanted_kind = match target {
        Target::Test(test) if test.binary => "bin",
        Target::Test(_) => "lib",
        Target::Program {
            example: Some(_), ..
        } => "example",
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
