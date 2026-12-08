use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use vantage::Query;

#[derive(Parser)]
#[command(name = "vantage", version, about = "Live codebase documentation")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the language server over stdio.
    Lsp {
        /// Override the workspace root normally supplied by the editor.
        #[arg(long)]
        root: Option<PathBuf>,
    },
    /// Serve the documentation workspace until interrupted.
    Serve {
        /// Workspace root; defaults to the current directory.
        #[arg(long)]
        root: Option<PathBuf>,
        /// Print the URL without opening a browser.
        #[arg(long)]
        no_open: bool,
        /// Listen on this port of 127.0.0.1 instead of any free one. With
        /// `VANTAGE_TOKEN` set, links keep working across restarts.
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// What the change colours compare, as `git diff` reads revisions:
        /// `main` (the working tree with `main`), `main..feature` or
        /// `"main feature"` (two commits), `main...feature` (a branch with
        /// where it left `main`). Defaults to the working tree with `HEAD`.
        #[arg(long, value_name = "REVISIONS")]
        diff: Option<String>,
    },
    /// List every module as a tree, with its file and a one-line summary.
    Modules {
        #[command(flatten)]
        workspace: WorkspaceArg,
    },
    /// Describe one module: docs, file, submodules, dependencies, and notes.
    Module {
        /// A module id, or a unique suffix of one such as `server::watch`.
        name: String,
        #[command(flatten)]
        workspace: WorkspaceArg,
    },
    /// Print each module and the modules it uses.
    Graph {
        /// Print the whole model (modules, docs, and edges) as JSON.
        #[arg(long)]
        json: bool,
        #[command(flatten)]
        workspace: WorkspaceArg,
    },
    /// Print the shortest chain of dependencies from one module to another.
    Path {
        from: String,
        to: String,
        #[command(flatten)]
        workspace: WorkspaceArg,
    },
}

#[derive(clap::Args)]
struct WorkspaceArg {
    /// Workspace root; defaults to the current directory.
    #[arg(long)]
    root: Option<PathBuf>,
}

fn main() -> ExitCode {
    let result = match Cli::parse().command {
        Command::Lsp { root } => vantage::run(root),
        Command::Serve {
            root,
            no_open,
            port,
            diff,
        } => vantage::serve(root, !no_open, port, diff),
        Command::Modules { workspace } => vantage::inspect(workspace.root, Query::Modules),
        Command::Module { name, workspace } => {
            vantage::inspect(workspace.root, Query::Module(name))
        }
        Command::Graph { json, workspace } => {
            vantage::inspect(workspace.root, Query::Graph { json })
        }
        Command::Path {
            from,
            to,
            workspace,
        } => vantage::inspect(workspace.root, Query::Path { from, to }),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("vantage failed: {error:#}");
            ExitCode::FAILURE
        }
    }
}
