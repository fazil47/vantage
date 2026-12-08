//! Standalone documentation server entry point.

use std::collections::HashMap;
use std::path::PathBuf;

use crate::browser;
use crate::server::{DocumentationServer, Endpoint};

/// Serves the workspace at `root` (or the current directory) on `port` (any
/// free one if 0). The pages' token comes from `VANTAGE_TOKEN` when it is
/// set, which keeps it out of the process list, or else is made up.
pub fn serve(root: Option<PathBuf>, open_browser: bool, port: u16) -> anyhow::Result<()> {
    let root = match root {
        Some(root) => root,
        None => std::env::current_dir()?,
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        let token = std::env::var("VANTAGE_TOKEN")
            .ok()
            .filter(|token| !token.trim().is_empty());
        let endpoint = Endpoint { port, token };
        let server = DocumentationServer::new(root, HashMap::new(), endpoint).await?;
        let url = server.open_url().await?;
        println!("vantage: serving {url}");
        if open_browser && let Err(error) = browser::open_url(&url) {
            eprintln!("vantage: failed to open browser: {error:#}");
        }
        tokio::signal::ctrl_c().await?;
        Ok(())
    })
}
