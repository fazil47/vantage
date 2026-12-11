//! The lldb adapter (`lldb/adapter.py`), for language plugins whose programs
//! lldb runs (see `rust`): it stops a native program where control enters a
//! module, reading it through lldb with the language plugin's help. Beside it
//! go the library plugins that attach to any native program whatever its
//! language: Metal's, whose recorder is built here and injected into the
//! program at launch.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{Context, bail};
use serde_json::{Value, json};
use tokio::process::Command;

const ADAPTER: &str = include_str!("lldb/adapter.py");
/// Records the program's Metal calls; see the file.
const METAL_RECORDER: &str = include_str!("lldb/metal.m");
/// The library plugins for any native program.
const NATIVE_PLUGINS: [(&str, &str); 1] = [("metal", include_str!("lldb/metal.py"))];

/// The adapter, written to `folder` with `language` (a language plugin's
/// `language.py` for the adapter) beside it, and in `plugins/` the language
/// plugin's library plugins (`plugins`, by name) and the native ones: the
/// command that runs it, and every library plugin's settings for its start
/// command (each decides itself whether it applies to the program).
pub(super) async fn adapter(
    folder: &Path,
    language: &str,
    plugins: &[(&str, &str)],
) -> anyhow::Result<(Command, Value)> {
    let adapter = folder.join("adapter.py");
    std::fs::write(&adapter, ADAPTER)?;
    std::fs::write(folder.join("language.py"), language)?;
    std::fs::create_dir_all(folder.join("plugins"))?;
    let mut settings = serde_json::Map::new();
    for (name, source) in NATIVE_PLUGINS.iter().chain(plugins) {
        std::fs::write(folder.join("plugins").join(format!("{name}.py")), source)?;
        settings.insert((*name).to_owned(), json!({}));
    }
    settings.insert(
        "metal".to_owned(),
        json!({ "library": build_metal_recorder(folder).await }),
    );
    let mut command = Command::new("xcrun");
    command
        .args(["python3", "-u"])
        .arg(&adapter)
        .env("PYTHONPATH", lldb_python_path().await?);
    Ok((command, Value::Object(settings)))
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

