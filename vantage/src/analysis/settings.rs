//! Project-specific documentation settings.

use std::collections::HashSet;
use std::path::Path;

use anyhow::{Context, Result};
use serde::Deserialize;

#[derive(Default, Deserialize)]
pub(super) struct Settings {
    #[serde(default)]
    module_graph: ModuleGraph,
}

#[derive(Default, Deserialize)]
struct ModuleGraph {
    #[serde(default)]
    fold: HashSet<String>,
}

impl Settings {
    pub(super) fn load(root: &Path) -> Result<Self> {
        // `.documenter/` is where projects kept it before the rename to Vantage.
        let Some(path) = [".vantage", ".documenter"]
            .iter()
            .map(|folder| root.join(folder).join("config.toml"))
            .find(|path| path.exists())
        else {
            return Ok(Self::default());
        };
        let source = std::fs::read_to_string(&path)
            .with_context(|| format!("reading vantage config {}", path.display()))?;
        toml::from_str(&source)
            .with_context(|| format!("parsing vantage config {}", path.display()))
    }

    pub(super) fn folds(&self, module_name: &str) -> bool {
        self.module_graph.fold.contains(module_name)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn matches_only_exact_terminal_module_names() {
        let root = tempdir().unwrap();
        fs::create_dir(root.path().join(".vantage")).unwrap();
        fs::write(
            root.path().join(".vantage/config.toml"),
            "[module_graph]\nfold = [\"interface\", \"internal\"]\n",
        )
        .unwrap();

        let settings = Settings::load(root.path()).unwrap();
        assert!(settings.folds("interface"));
        assert!(settings.folds("internal"));
        assert!(!settings.folds("internal_tools"));
    }

    #[test]
    fn reads_the_config_from_before_the_rename() {
        let root = tempdir().unwrap();
        fs::create_dir(root.path().join(".documenter")).unwrap();
        fs::write(
            root.path().join(".documenter/config.toml"),
            "[module_graph]\nfold = [\"interface\"]\n",
        )
        .unwrap();

        assert!(Settings::load(root.path()).unwrap().folds("interface"));
    }
}
