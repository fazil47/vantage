//! Local documentation server and repository write boundary.

mod debugger;
mod language_server;
mod settings;
#[cfg(test)]
mod simulation;
mod storage;
mod watch;

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use anyhow::Context as _;
use axum::extract::{DefaultBodyLimit, OriginalUri, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock, broadcast};
use tokio::task::JoinHandle;
use tokio_stream::StreamExt;
use tokio_stream::wrappers::BroadcastStream;
use uuid::Uuid;

use self::language_server::{LanguageServers, NavigationError, NavigationKind, ServerStatus};
use self::settings::{Settings, Store as SettingsStore};
use self::storage::{ReplaceError, Storage, atomic_write, content_revision};
use self::watch::{Change, WorkspaceWatcher};
use crate::analysis::{ChangeTracker, Changes, Workspace, committed_text, relative_path};
use crate::drawing::{
    create_empty_drawing_svg, extract_scene_from_svg, has_embedded_scene,
    has_opaque_white_background, merge_export_svg_with_scene,
};
use crate::notes::{self, Note, Notes, note_title};

const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone)]
pub(crate) struct DocumentationServer {
    control: Arc<Control>,
}

/// How the server runs. By default it listens on a free port of 127.0.0.1
/// with a fresh token, and shows changes since the last commit.
#[derive(Debug, Clone, Default)]
pub(crate) struct Options {
    /// A fixed port; with a fixed token too, links keep working across
    /// restarts, as a proxy in front of the server needs.
    pub(crate) port: u16,
    pub(crate) token: Option<String>,
    /// The revision changes are counted from, as git names it, instead of
    /// `HEAD`.
    pub(crate) base: Option<String>,
    /// What the page says is compared, such as `main..feature`.
    pub(crate) comparison: Option<String>,
    /// Whose notes to show, when the root served is a copy of another one,
    /// such as a worktree of a commit.
    pub(crate) notes_root: Option<PathBuf>,
}

struct Control {
    state: Arc<AppState>,
    port: u16,
    _watcher: watch::WorkspaceWatcher,
    starting: Mutex<()>,
    running: StdMutex<Option<RunningServer>>,
}

struct RunningServer {
    address: SocketAddr,
    task: JoinHandle<()>,
}

struct AppState {
    root: PathBuf,
    token: String,
    /// What the page says changes are counted against, when not the last commit.
    comparison: Option<String>,
    model: RwLock<ModelState>,
    refresh: Mutex<()>,
    revisions: broadcast::Sender<u64>,
    documents: RwLock<HashMap<PathBuf, String>>,
    scheduled_refresh: StdMutex<Option<JoinHandle<()>>>,
    language_servers: LanguageServers,
    settings: SettingsStore,
    notes: Notes,
    storage: Storage,
    tracker: Arc<ChangeTracker>,
    debugger: Arc<debugger::Debugger>,
}

struct ModelState {
    revision: u64,
    workspace: Workspace,
    /// What changed in `workspace` since its last commit.
    changes: Changes,
}

#[derive(RustEmbed)]
#[folder = "web/dist/"]
struct WebAssets;

impl DocumentationServer {
    pub(crate) async fn new(
        root: PathBuf,
        documents: HashMap<PathBuf, String>,
        options: Options,
    ) -> anyhow::Result<Self> {
        let analysis_root = root.clone();
        let analysis_documents = documents.clone();
        let tracker = Arc::new(match &options.base {
            Some(base) => ChangeTracker::since(base.clone()),
            None => ChangeTracker::default(),
        });
        let analysis_tracker = tracker.clone();
        let (workspace, changes) = tokio::task::spawn_blocking(move || {
            let workspace = Workspace::load_with_documents(&analysis_root, &analysis_documents)?;
            let changes = analysis_tracker.changes(&workspace);
            anyhow::Ok((workspace, changes))
        })
        .await??;
        let root = workspace.root().to_path_buf();
        let notes = Notes::for_workspace(options.notes_root.as_deref().unwrap_or(&root))?;
        let (revisions, _) = broadcast::channel(32);
        let state = Arc::new(AppState {
            root: root.clone(),
            token: options.token.unwrap_or_else(|| Uuid::new_v4().to_string()),
            comparison: options.comparison,
            model: RwLock::new(ModelState {
                revision: 1,
                workspace,
                changes,
            }),
            refresh: Mutex::new(()),
            revisions,
            documents: RwLock::new(normalize_documents(&root, documents)),
            scheduled_refresh: StdMutex::new(None),
            language_servers: LanguageServers::new(root.clone()),
            settings: SettingsStore::for_user(),
            notes,
            storage: Storage::disk(),
            tracker,
            debugger: Arc::new(debugger::Debugger::new(
                root.clone(),
                settings::user_file("breakpoints.json"),
            )),
        });
        let (watcher, changes) =
            WorkspaceWatcher::start(&root, state.notes.watched(), state.notes.matcher())?;
        follow_changes(&state, changes);
        Ok(Self {
            control: Arc::new(Control {
                state,
                port: options.port,
                _watcher: watcher,
                starting: Mutex::new(()),
                running: StdMutex::new(None),
            }),
        })
    }

    pub(crate) async fn open_url(&self) -> anyhow::Result<String> {
        let address = self.ensure_running().await?;
        Ok(format!(
            "http://{address}/?token={}",
            self.control.state.token
        ))
    }

    pub(crate) async fn refresh(&self) -> anyhow::Result<()> {
        self.control.state.refresh_workspace().await
    }

    pub(crate) async fn update_document(&self, path: PathBuf, text: String) {
        let Some(path) = source_document_path(&self.control.state.root, &path) else {
            return;
        };
        self.control
            .state
            .documents
            .write()
            .await
            .insert(path, text);
        self.control.state.schedule_refresh();
    }

    pub(crate) async fn remove_document(&self, path: &Path) {
        let Some(path) = source_document_path(&self.control.state.root, path) else {
            return;
        };
        self.control.state.documents.write().await.remove(&path);
        self.control.state.schedule_refresh();
    }

    async fn ensure_running(&self) -> anyhow::Result<SocketAddr> {
        let _starting = self.control.starting.lock().await;
        if let Some(address) = self
            .control
            .running
            .lock()
            .expect("documentation server mutex poisoned")
            .as_ref()
            .map(|running| running.address)
        {
            return Ok(address);
        }

        let wanted = SocketAddr::from(([127, 0, 0, 1], self.control.port));
        let listener = tokio::net::TcpListener::bind(wanted)
            .await
            .with_context(|| format!("listening on {wanted}"))?;
        let address = listener.local_addr()?;
        let router = router(self.control.state.clone());
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        *self
            .control
            .running
            .lock()
            .expect("documentation server mutex poisoned") = Some(RunningServer { address, task });
        Ok(address)
    }
}

impl Drop for Control {
    fn drop(&mut self) {
        if let Some(running) = self
            .running
            .lock()
            .expect("documentation server mutex poisoned")
            .take()
        {
            running.task.abort();
        }
    }
}

/// Updates the server as the watcher reports changes, for as long as `state` lives.
fn follow_changes(
    state: &Arc<AppState>,
    mut changes: tokio::sync::mpsc::UnboundedReceiver<Change>,
) {
    let changed = Arc::downgrade(state);
    tokio::spawn(async move {
        while let Some(change) = changes.recv().await {
            let Some(state) = changed.upgrade() else {
                return;
            };
            match change {
                Change::Workspace => {
                    let _ = state.refresh_workspace().await;
                }
                // Notes are listed from disk on each request, so clients only need to reload.
                Change::Notes => {
                    state.bump_revision().await;
                }
            }
        }
    });
}

impl AppState {
    async fn refresh_workspace(&self) -> anyhow::Result<()> {
        let _guard = self.refresh.lock().await;
        let root = self.root.clone();
        let documents = self.documents.read().await.clone();
        let tracker = self.tracker.clone();
        let (workspace, changes) = tokio::task::spawn_blocking(move || {
            let workspace = Workspace::load_with_documents(&root, &documents)?;
            let changes = tracker.changes(&workspace);
            anyhow::Ok((workspace, changes))
        })
        .await??;
        let mut model = self.model.write().await;
        model.workspace = workspace;
        model.changes = changes;
        model.revision += 1;
        let revision = model.revision;
        drop(model);
        let _ = self.revisions.send(revision);
        Ok(())
    }

    fn schedule_refresh(self: &Arc<Self>) {
        let mut scheduled = self
            .scheduled_refresh
            .lock()
            .expect("documentation refresh mutex poisoned");
        if let Some(task) = scheduled.take() {
            task.abort();
        }
        let state = Arc::downgrade(self);
        *scheduled = Some(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if let Some(state) = state.upgrade() {
                let _ = state.refresh_workspace().await;
            }
        }));
    }

    async fn bump_revision(&self) -> u64 {
        let mut model = self.model.write().await;
        model.revision += 1;
        let revision = model.revision;
        drop(model);
        let _ = self.revisions.send(revision);
        revision
    }

    /// The workspace's folder name, which names the pages, as editors name a
    /// project's window.
    fn folder(&self) -> String {
        self.root
            .file_name()
            .unwrap_or(self.root.as_os_str())
            .to_string_lossy()
            .into_owned()
    }

    fn authorize(&self, supplied: &str) -> ApiResult<()> {
        if supplied == self.token {
            Ok(())
        } else {
            Err(ApiError::new(StatusCode::UNAUTHORIZED, "invalid token"))
        }
    }
}

fn normalize_documents(
    root: &Path,
    documents: HashMap<PathBuf, String>,
) -> HashMap<PathBuf, String> {
    documents
        .into_iter()
        .filter_map(|(path, text)| source_document_path(root, &path).map(|path| (path, text)))
        .collect()
}

fn source_document_path(root: &Path, path: &Path) -> Option<PathBuf> {
    if !path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("rs"))
    {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let path = path.canonicalize().ok()?;
    path.starts_with(&root).then_some(path)
}

fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/workspace", get(get_workspace))
        .route("/api/events", get(events))
        .route("/api/note", get(get_note).put(put_note))
        .route("/api/notes", post(create_note))
        .route("/api/source", get(get_source).put(put_source))
        .route("/api/source-base", get(get_source_base))
        .route("/api/navigate", post(navigate))
        .route("/api/hover", post(hover))
        .route("/api/language-server", get(language_server))
        .route("/api/settings", get(get_settings).put(put_settings))
        .route("/api/drawing", get(get_drawing).put(put_drawing))
        .route("/api/drawings", post(create_drawing))
        .route("/api/drawing-file", get(get_drawing_file))
        .route("/api/debug/start", post(debug_start))
        .route("/api/debug/command", post(debug_command))
        .route("/api/debug/breakpoints", put(debug_breakpoints))
        .route("/api/debug/conditions", put(debug_conditions))
        .route("/api/debug/functions", get(debug_functions))
        .route("/api/files", get(list_files))
        .route("/api/search", post(search))
        .route("/api/debug/events", get(debug_events))
        .route("/api/debug/output", get(debug_output))
        // The workspace's JSON is large, and some browsers reach the server
        // through a proxy. Server-sent events stay uncompressed, so each live
        // update arrives when it is sent. The page's own files are not
        // compressed: WebKit (cmux's browser) failed to run the app's 2 MB
        // script as a `<script>` when it came gzipped in chunks.
        .route_layer(tower_http::compression::CompressionLayer::new())
        .fallback(get(web_asset))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(state)
}

#[derive(Debug, Deserialize)]
struct AuthQuery {
    token: String,
}

#[derive(Debug, Deserialize)]
struct ResourceQuery {
    token: String,
    module: String,
    file: String,
}

#[derive(Debug, Deserialize)]
struct ModuleQuery {
    token: String,
    module: String,
    /// One of the module's test files, relative to the root, to use instead
    /// of its source.
    file: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DrawingQuery {
    token: String,
    module: String,
    file: String,
}

#[derive(Serialize)]
struct WorkspaceResponse {
    revision: u64,
    /// The root directory's name, which the page shows as editors show a
    /// project's folder; the whole root if it has none, such as `/`.
    folder: String,
    workspace: Workspace,
    /// What changed since the base revision (the last commit unless the
    /// server was told otherwise): modules added or modified, and modules
    /// removed, with the edges they had.
    changes: Changes,
    /// What the changes compare, such as `main..feature`; null for changes
    /// since the last commit.
    comparison: Option<String>,
    /// The notes about each subject: a module by its id, a crate or package by
    /// its name, and the workspace as a whole as `*`.
    notes: std::collections::BTreeMap<String, Vec<Note>>,
}

async fn get_workspace(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<Json<WorkspaceResponse>> {
    state.authorize(&query.token)?;
    let model = state.model.read().await;
    let (revision, workspace, changes) = (
        model.revision,
        model.workspace.clone(),
        model.changes.clone(),
    );
    drop(model);
    // Notes are read from disk, so not under the model lock.
    let notes = state
        .notes
        .notes(note_subjects(&workspace).into_iter().map(str::to_owned));
    let folder = state.folder();
    Ok(Json(WorkspaceResponse {
        comparison: state.comparison.clone(),
        revision,
        folder,
        workspace,
        changes,
        notes,
    }))
}

async fn events(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>> {
    state.authorize(&query.token)?;
    let stream = BroadcastStream::new(state.revisions.subscribe()).filter_map(|event| {
        event
            .ok()
            .map(|revision| Ok(Event::default().data(revision.to_string())))
    });
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    ))
}

/// What to debug: test `test` of module `module`, or the program of crate `program`.
#[derive(Debug, Deserialize)]
struct DebugStart {
    module: Option<String>,
    test: Option<String>,
    program: Option<String>,
}

async fn debug_start(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<DebugStart>,
) -> ApiResult<StatusCode> {
    state.authorize(&query.token)?;
    let model = state.model.read().await;
    let target = match (&body.module, &body.test, &body.program) {
        (Some(module), Some(test), None) => model
            .workspace
            .rust_test(module, test)
            .map(debugger::Target::Test)
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "no such Rust test"))?,
        (None, None, Some(program)) if model.workspace.has_program(program) => {
            debugger::Target::Program {
                crate_name: program.clone(),
                example: model
                    .workspace
                    .program(program)
                    .filter(|target| target.example)
                    .map(|target| target.target.clone()),
            }
        }
        _ => {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "name a module and one of its tests, or a crate with a program",
            ));
        }
    };
    let regions = model.workspace.code_regions();
    let shown = model.workspace.module_view_breakpoints();
    drop(model);
    // Building can take a while; its progress and outcome arrive as events.
    let debugger = state.debugger.clone();
    tokio::spawn(async move {
        let _ = debugger.start(target, regions, shown).await;
    });
    Ok(StatusCode::ACCEPTED)
}

async fn debug_command(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(request): Json<debugger::Request>,
) -> ApiResult<StatusCode> {
    state.authorize(&query.token)?;
    state
        .debugger
        .command(request)
        .await
        .map_err(|error| ApiError::new(StatusCode::CONFLICT, format!("{error:#}")))?;
    Ok(StatusCode::ACCEPTED)
}

#[derive(Debug, Deserialize)]
struct DebugBreakpoints {
    /// See `Debugger::set_breakpoints`'s keys.
    breakpoints: std::collections::BTreeSet<String>,
}

async fn debug_breakpoints(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<DebugBreakpoints>,
) -> ApiResult<StatusCode> {
    state.authorize(&query.token)?;
    state
        .debugger
        .set_breakpoints(body.breakpoints)
        .await
        .map_err(|error| ApiError::internal("setting breakpoints", error))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
struct DebugConditions {
    /// A function breakpoint's key, `module#name`.
    key: String,
    conditions: Vec<debugger::Condition>,
}

/// Sets the conditions on a function's breakpoint: it stops only when all
/// of them hold.
async fn debug_conditions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<DebugConditions>,
) -> ApiResult<StatusCode> {
    state.authorize(&query.token)?;
    state
        .debugger
        .set_conditions(body.key, body.conditions)
        .await
        .map_err(|error| ApiError::internal("setting conditions", error))?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
struct DebugFunctionsQuery {
    token: String,
    module: String,
}

#[derive(Serialize)]
struct DebugFunction {
    name: String,
    /// Where its signature starts, from 0, for the code view.
    line: usize,
    public: bool,
    inputs: Vec<crate::analysis::Parameter>,
    output: Option<String>,
}

/// A module's functions, to set breakpoints on, its public ones first.
async fn debug_functions(
    State(state): State<Arc<AppState>>,
    Query(query): Query<DebugFunctionsQuery>,
) -> ApiResult<Json<Vec<DebugFunction>>> {
    state.authorize(&query.token)?;
    let regions = state.model.read().await.workspace.code_regions();
    let functions = debugger::functions(&regions, &query.module)
        .into_iter()
        .map(|function| DebugFunction {
            name: function.name,
            line: function.lines.0 - 1,
            public: function.public,
            inputs: function.inputs,
            output: function.output,
        })
        .collect();
    Ok(Json(functions))
}

/// The workspace's files, and beside them what is next to the workspace on
/// disk, which the Files view shows (greyed out) as the root's parent.
#[derive(Serialize)]
struct WorkspaceFiles {
    files: Vec<WorkspaceFile>,
    /// The workspace's folder's name, among `beside`.
    name: String,
    /// The entries of the folder holding the workspace's, folders first.
    beside: Vec<BesideEntry>,
}

#[derive(Serialize)]
struct BesideEntry {
    name: String,
    folder: bool,
}

#[derive(Serialize)]
struct WorkspaceFile {
    /// From the workspace's root, with `/` separators.
    path: String,
    /// The module whose source it is, if one's.
    module: Option<String>,
}

/// The workspace's files, as git sees them: tracked, and untracked but not
/// ignored, so `target/` and the like are left out; or, outside a git
/// repository, every file but those of build and dependency folders.
async fn list_files(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<Json<WorkspaceFiles>> {
    state.authorize(&query.token)?;
    let root = state.root.clone();
    let (paths, beside) =
        tokio::task::spawn_blocking(move || (workspace_files(&root), beside(&root)))
            .await
            .map_err(|error| ApiError::internal("listing files", error))?;
    let model = state.model.read().await;
    let files = paths
        .into_iter()
        .map(|path| {
            let module = model
                .workspace
                .module_at(&state.root.join(&path))
                .filter(|(_, test)| test.is_none())
                .map(|(module, _)| module.to_owned());
            WorkspaceFile { path, module }
        })
        .collect();
    let name = state
        .root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Json(WorkspaceFiles {
        files,
        name,
        beside,
    }))
}

/// The entries of the folder holding `root`, folders first, each by name;
/// none if it has no parent or can't be read.
fn beside(root: &Path) -> Vec<BesideEntry> {
    let Some(Ok(entries)) = root.parent().map(std::fs::read_dir) else {
        return Vec::new();
    };
    let mut entries = entries
        .flatten()
        .map(|entry| BesideEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            folder: entry.file_type().is_ok_and(|kind| kind.is_dir()),
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| b.folder.cmp(&a.folder).then_with(|| a.name.cmp(&b.name)));
    entries
}

#[derive(Deserialize)]
struct SearchRequest {
    query: String,
    /// `files`, the workspace's (as `list_files` lists them), or `notes`.
    #[serde(default)]
    scope: String,
}

/// A line matching a search, as a picker shows it: in a workspace file (by
/// its path, and its module if it is one's source) or a note.
#[derive(Serialize)]
struct SearchMatch {
    path: String,
    module: Option<String>,
    /// A note's subject and file name, to open it by.
    note: Option<(String, String)>,
    line: usize,
    character: usize,
    preview: String,
}

/// A file a search reads: its path from the root (or a note's, from its
/// subject), where it is, and its module or note.
struct Searched {
    path: String,
    full: PathBuf,
    module: Option<String>,
    note: Option<(String, String)>,
}

/// The most matches a search returns, and the largest file it reads.
const MAX_MATCHES: usize = 1000;
const MAX_SEARCHED_BYTES: u64 = 2 << 20;

/// The lines of the workspace's files, or its notes, holding `query`,
/// smart-case as Helix searches: ignoring case unless it has a capital.
async fn search(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<SearchRequest>,
) -> ApiResult<Json<Vec<SearchMatch>>> {
    state.authorize(&query.token)?;
    let needle = body.query;
    if needle.is_empty() {
        return Ok(Json(Vec::new()));
    }
    // What to search: each file's path from the root and where it is, with
    // its module or note.
    let model = state.model.read().await;
    let places: Vec<Searched> = if body.scope == "notes" {
        let subjects = note_subjects(&model.workspace)
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        state
            .notes
            .notes(subjects)
            .into_iter()
            .flat_map(|(subject, notes)| {
                notes.into_iter().filter_map({
                    let state = state.clone();
                    move |note| {
                        let path = state.notes.note(&subject, note.filename()).ok()?;
                        let shown = if subject == notes::WORKSPACE {
                            note.filename().to_owned()
                        } else {
                            format!("{subject}/{}", note.filename())
                        };
                        Some(Searched {
                            path: shown,
                            full: path,
                            module: None,
                            note: Some((subject.clone(), note.filename().to_owned())),
                        })
                    }
                })
            })
            .collect()
    } else {
        let root = state.root.clone();
        let paths = tokio::task::spawn_blocking(move || workspace_files(&root))
            .await
            .map_err(|error| ApiError::internal("listing files", error))?;
        paths
            .into_iter()
            .map(|path| {
                let full = state.root.join(&path);
                let module = model
                    .workspace
                    .module_at(&full)
                    .filter(|(_, test)| test.is_none())
                    .map(|(module, _)| module.to_owned());
                Searched {
                    path,
                    full,
                    module,
                    note: None,
                }
            })
            .collect()
    };
    drop(model);
    let found = tokio::task::spawn_blocking(move || {
        let fold = !needle.chars().any(char::is_uppercase);
        let needle = if fold { needle.to_lowercase() } else { needle };
        let mut found = Vec::new();
        for Searched {
            path,
            full,
            module,
            note,
        } in places
        {
            if std::fs::metadata(&full).map_or(true, |meta| meta.len() > MAX_SEARCHED_BYTES) {
                continue;
            }
            // Text only: a file that is not UTF-8 is left out.
            let Ok(text) = std::fs::read_to_string(&full) else {
                continue;
            };
            for (line, content) in text.lines().enumerate() {
                let haystack = if fold {
                    content.to_lowercase()
                } else {
                    content.to_owned()
                };
                let Some(at) = haystack.find(&needle) else {
                    continue;
                };
                found.push(SearchMatch {
                    path: path.clone(),
                    module: module.clone(),
                    note: note.clone(),
                    line,
                    character: haystack[..at].chars().count(),
                    preview: content.trim().chars().take(200).collect(),
                });
                if found.len() >= MAX_MATCHES {
                    return found;
                }
            }
        }
        found
    })
    .await
    .map_err(|error| ApiError::internal("searching", error))?;
    Ok(Json(found))
}

/// The paths of the files under `root` (see `list_files`), at most 50000.
fn workspace_files(root: &Path) -> Vec<String> {
    const MAX_FILES: usize = 50_000;
    let listed = std::process::Command::new("git")
        .args([
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ])
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output();
    if let Ok(output) = listed
        && output.status.success()
    {
        let mut paths = String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter(|path| !path.is_empty() && root.join(path).is_file())
            .map(str::to_owned)
            .take(MAX_FILES)
            .collect::<Vec<_>>();
        paths.sort();
        paths.dedup();
        return paths;
    }
    let mut paths = Vec::new();
    let mut waiting = vec![root.to_path_buf()];
    while let Some(folder) = waiting.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            if matches!(name.to_str(), Some("target" | "node_modules" | ".git")) {
                continue;
            }
            if path.is_dir() {
                waiting.push(path);
            } else if let Ok(relative) = path.strip_prefix(root)
                && paths.len() < MAX_FILES
            {
                paths.push(relative.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    paths.sort();
    paths
}

/// What the latest debugged program has written, as text.
async fn debug_output(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<String> {
    state.authorize(&query.token)?;
    Ok(state.debugger.output())
}

/// The debugger's events as JSON: first the breakpoints and their
/// conditions and where the program is, then everything that happens.
async fn debug_events(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>> {
    state.authorize(&query.token)?;
    let (latest, receiver) = state.debugger.subscribe();
    let breakpoints =
        serde_json::json!({ "event": "breakpoints", "breakpoints": state.debugger.breakpoints() });
    let conditions =
        serde_json::json!({ "event": "conditions", "conditions": state.debugger.conditions() });
    let first = tokio_stream::iter([breakpoints, conditions].into_iter().chain(latest));
    let stream = first
        .chain(BroadcastStream::new(receiver).filter_map(Result::ok))
        .map(|event| Ok(Event::default().data(event.to_string())));
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    ))
}

#[derive(Serialize)]
struct NoteResponse {
    module: String,
    filename: String,
    title: String,
    content: String,
    revision: String,
}

async fn get_note(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ResourceQuery>,
) -> ApiResult<Json<NoteResponse>> {
    state.authorize(&query.token)?;
    ensure_note_subject(&state, &query.module).await?;
    let path = state.notes.note(&query.module, &query.file)?;
    let content = state
        .storage
        .read(&path)
        .await
        .map_err(|error| ApiError::io("reading note", error))?;
    Ok(Json(NoteResponse {
        module: query.module,
        filename: query.file,
        title: note_title(&content, &path),
        revision: content_revision(&content),
        content,
    }))
}

#[derive(Debug, Deserialize)]
struct SaveContent {
    content: String,
    revision: String,
}

async fn put_note(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ResourceQuery>,
    Json(body): Json<SaveContent>,
) -> ApiResult<Json<NoteResponse>> {
    state.authorize(&query.token)?;
    ensure_note_subject(&state, &query.module).await?;
    let path = state.notes.note(&query.module, &query.file)?;
    save_if_unchanged(&state, &path, &body.content, &body.revision, "note").await?;
    state.bump_revision().await;
    Ok(Json(NoteResponse {
        module: query.module,
        filename: query.file,
        title: note_title(&body.content, &path),
        revision: content_revision(&body.content),
        content: body.content,
    }))
}

#[derive(Debug, Deserialize)]
struct NewNote {
    module: String,
    title: String,
    filename: String,
}

async fn create_note(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<NewNote>,
) -> ApiResult<(StatusCode, Json<NoteResponse>)> {
    state.authorize(&query.token)?;
    let title = validate_title(&body.title)?;
    ensure_note_subject(&state, &body.module).await?;
    let (path, filename) = state
        .notes
        .new_note(&body.module, &body.filename)
        .map_err(|error| {
            ApiError::from(error).conflict("a note with that filename already exists")
        })?;
    let content = format!("# {title}\n");
    atomic_write(&path, &content).map_err(|error| ApiError::internal("creating note", error))?;
    state.bump_revision().await;
    Ok((
        StatusCode::CREATED,
        Json(NoteResponse {
            module: body.module,
            filename,
            title,
            revision: content_revision(&content),
            content,
        }),
    ))
}

/// Replaces `path` with `content` only if the file still has the revision the
/// client edited.
async fn save_if_unchanged(
    state: &AppState,
    path: &Path,
    content: &str,
    revision: &str,
    name: &str,
) -> ApiResult<()> {
    state
        .storage
        .replace_if_unchanged(path, revision, content)
        .await
        .map_err(|error| match error {
            ReplaceError::Changed => ApiError::new(
                StatusCode::CONFLICT,
                format!("the {name} changed on disk; reload before saving"),
            ),
            ReplaceError::Read(error) => ApiError::io(&format!("reading {name}"), error),
            ReplaceError::Write(error) => ApiError::internal(&format!("saving {name}"), error),
        })
}

#[derive(Serialize)]
struct SourceResponse {
    path: String,
    content: String,
    revision: String,
}

async fn get_source(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ModuleQuery>,
) -> ApiResult<Json<SourceResponse>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &query.module, query.file.as_deref()).await?;
    ensure_safe_existing_file(&state.root, &path)?;
    let content = std::fs::read_to_string(&path)
        .map_err(|error| ApiError::io("reading source file", error))?;
    Ok(Json(SourceResponse {
        path: relative_path(&state.root, &path),
        revision: content_revision(&content),
        content,
    }))
}

#[derive(Serialize)]
struct SourceBaseResponse {
    /// Whether the file is in a git repository, so has a revision to compare with.
    repository: bool,
    /// The file as of the base revision; null for a file it does not have.
    base: Option<String>,
    /// The file as staged; null for a file the index does not have.
    index: Option<String>,
}

/// A source file as of the base revision, for showing what changed since.
async fn get_source_base(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ModuleQuery>,
) -> ApiResult<Json<SourceBaseResponse>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &query.module, query.file.as_deref()).await?;
    ensure_safe_existing_file(&state.root, &path)?;
    let base = state.tracker.base().to_owned();
    let committed = tokio::task::spawn_blocking(move || committed_text(&path, &base))
        .await
        .map_err(|error| ApiError::internal("reading the last commit", error))?;
    Ok(Json(SourceBaseResponse {
        repository: committed.is_some(),
        base: committed
            .as_ref()
            .and_then(|committed| committed.base.clone()),
        index: committed.and_then(|committed| committed.index),
    }))
}

async fn put_source(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ModuleQuery>,
    Json(body): Json<SaveContent>,
) -> ApiResult<Json<SourceResponse>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &query.module, query.file.as_deref()).await?;
    let unsaved_in_editor = match source_document_path(&state.root, &path) {
        Some(document) => state.documents.read().await.contains_key(&document),
        None => false,
    };
    if unsaved_in_editor {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "the source file has unsaved changes in the editor; save or revert them there first",
        ));
    }
    ensure_safe_existing_file(&state.root, &path)?;
    save_if_unchanged(&state, &path, &body.content, &body.revision, "source file").await?;
    // The save answers once the file is written; analysing the workspace
    // again can take seconds on a large one, and the page hears of the new
    // revision over the event stream when it is done.
    state.schedule_refresh();
    Ok(Json(SourceResponse {
        path: relative_path(&state.root, &path),
        revision: content_revision(&body.content),
        content: body.content,
    }))
}

#[derive(Debug, Deserialize)]
struct NavigateRequest {
    module: String,
    file: Option<String>,
    kind: NavigationKind,
    line: u32,
    character: u32,
    content: String,
}

#[derive(Deserialize)]
struct HoverRequest {
    module: String,
    file: Option<String>,
    line: u32,
    character: u32,
    content: String,
}

#[derive(Serialize)]
struct HoverResponse {
    /// Markdown; null if there is nothing to say.
    text: Option<String>,
}

#[derive(Serialize)]
struct NavigateResponse {
    locations: Vec<LocationResponse>,
}

#[derive(Serialize)]
struct LocationResponse {
    path: String,
    module: Option<String>,
    /// Set when the location is in one of the module's test files.
    file: Option<String>,
    line: u32,
    character: u32,
    end_line: u32,
    end_character: u32,
    preview: String,
}

async fn get_settings(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
) -> ApiResult<Json<Settings>> {
    state.authorize(&query.token)?;
    Ok(Json(state.settings.load()))
}

async fn put_settings(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<Settings>,
) -> ApiResult<Json<Settings>> {
    state.authorize(&query.token)?;
    state
        .settings
        .save(&body)
        .map_err(|error| ApiError::internal("saving settings", error))?;
    Ok(Json(body))
}

/// The status of the language server for a module's file; null if none handles it.
async fn language_server(
    State(state): State<Arc<AppState>>,
    Query(query): Query<ModuleQuery>,
) -> ApiResult<Json<Option<ServerStatus>>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &query.module, query.file.as_deref()).await?;
    Ok(Json(state.language_servers.status(&path).await))
}

fn navigation_error(error: NavigationError) -> ApiError {
    let status = match error {
        NavigationError::Unsupported => StatusCode::BAD_REQUEST,
        NavigationError::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
        NavigationError::Failed(_) => StatusCode::BAD_GATEWAY,
    };
    ApiError::new(status, error.to_string())
}

/// What the file's language server says about the symbol at a place in it.
async fn hover(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<HoverRequest>,
) -> ApiResult<Json<HoverResponse>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &body.module, body.file.as_deref()).await?;
    ensure_safe_existing_file(&state.root, &path)?;
    let text = state
        .language_servers
        .hover(&path, &body.content, (body.line, body.character))
        .await
        .map_err(navigation_error)?;
    Ok(Json(HoverResponse { text }))
}

async fn navigate(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<NavigateRequest>,
) -> ApiResult<Json<NavigateResponse>> {
    state.authorize(&query.token)?;
    let path = source_path(&state, &body.module, body.file.as_deref()).await?;
    ensure_safe_existing_file(&state.root, &path)?;
    let locations = state
        .language_servers
        .navigate(body.kind, &path, &body.content, (body.line, body.character))
        .await
        .map_err(navigation_error)?;
    let mut files = HashMap::new();
    let mut previews = Vec::with_capacity(locations.len());
    for location in &locations {
        if !files.contains_key(&location.path) {
            let text = if location.path == path {
                body.content.clone()
            } else {
                tokio::fs::read_to_string(&location.path)
                    .await
                    .unwrap_or_default()
            };
            files.insert(location.path.clone(), text);
        }
        let preview = files[&location.path]
            .lines()
            .nth(location.start.0 as usize)
            .unwrap_or_default()
            .trim()
            .to_owned();
        previews.push(preview);
    }
    let model = state.model.read().await;
    let locations = locations
        .into_iter()
        .zip(previews)
        .map(|(location, preview)| {
            let (module, file) = model
                .workspace
                .module_at(&location.path)
                .map_or((None, None), |(module, file)| {
                    (Some(module.to_owned()), file.map(str::to_owned))
                });
            LocationResponse {
                path: relative_path(&state.root, &location.path),
                module,
                file,
                line: location.start.0,
                character: location.start.1,
                end_line: location.end.0,
                end_character: location.end.1,
                preview,
            }
        })
        .collect();
    Ok(Json(NavigateResponse { locations }))
}

#[derive(Serialize)]
struct DrawingResponse {
    module: String,
    filename: String,
    scene: serde_json::Value,
    revision: String,
}

async fn get_drawing(
    State(state): State<Arc<AppState>>,
    Query(query): Query<DrawingQuery>,
) -> ApiResult<Json<DrawingResponse>> {
    state.authorize(&query.token)?;
    ensure_note_subject(&state, &query.module).await?;
    let path = state.notes.drawing(&query.module, &query.file)?;
    let svg =
        std::fs::read_to_string(&path).map_err(|error| ApiError::io("reading drawing", error))?;
    let scene = extract_scene_from_svg(&svg)
        .ok_or_else(|| ApiError::new(StatusCode::UNPROCESSABLE_ENTITY, "SVG is not editable"))?;
    let scene = serde_json::from_str(&scene)
        .map_err(|error| ApiError::internal("parsing drawing scene", error))?;
    Ok(Json(DrawingResponse {
        module: query.module,
        filename: query.file,
        scene,
        revision: content_revision(&svg),
    }))
}

#[derive(Debug, Deserialize)]
struct SaveDrawing {
    svg: String,
    scene: serde_json::Value,
    revision: String,
}

async fn put_drawing(
    State(state): State<Arc<AppState>>,
    Query(query): Query<DrawingQuery>,
    Json(body): Json<SaveDrawing>,
) -> ApiResult<Json<DrawingResponse>> {
    state.authorize(&query.token)?;
    ensure_note_subject(&state, &query.module).await?;
    let path = state.notes.drawing(&query.module, &query.file)?;
    if !body.svg.to_ascii_lowercase().contains("<svg") {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "drawing export must contain an SVG document",
        ));
    }
    let scene_json = serde_json::to_string(&body.scene)
        .map_err(|error| ApiError::internal("serializing drawing scene", error))?;
    let merged = merge_export_svg_with_scene(&body.svg, &scene_json);
    if !has_embedded_scene(&merged) || !has_opaque_white_background(&merged) {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "saved drawing must contain an editable scene and white background",
        ));
    }
    save_if_unchanged(&state, &path, &merged, &body.revision, "drawing").await?;
    state.bump_revision().await;
    Ok(Json(DrawingResponse {
        module: query.module,
        filename: query.file,
        scene: body.scene,
        revision: content_revision(&merged),
    }))
}

#[derive(Debug, Deserialize)]
struct NewDrawing {
    module: String,
    document: String,
    name: String,
}

#[derive(Serialize)]
struct NewDrawingResponse {
    module: String,
    filename: String,
    markdown: String,
}

async fn create_drawing(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AuthQuery>,
    Json(body): Json<NewDrawing>,
) -> ApiResult<(StatusCode, Json<NewDrawingResponse>)> {
    state.authorize(&query.token)?;
    let display_name = validate_title(&body.name)?;
    ensure_note_subject(&state, &body.module).await?;
    state.notes.note(&body.module, &body.document)?;
    let (path, filename) = state
        .notes
        .new_drawing(&body.module, &file_stem(&display_name))
        .map_err(|error| {
            ApiError::from(error).conflict("a drawing with that name already exists in this module")
        })?;
    let svg = create_empty_drawing_svg();
    atomic_write(&path, &svg).map_err(|error| ApiError::internal("creating drawing", error))?;
    state.bump_revision().await;
    Ok((
        StatusCode::CREATED,
        Json(NewDrawingResponse {
            module: body.module,
            // Drawings sit beside the notes that embed them.
            markdown: format!("![{display_name}]({filename})"),
            filename,
        }),
    ))
}

async fn get_drawing_file(
    State(state): State<Arc<AppState>>,
    Query(query): Query<DrawingQuery>,
) -> ApiResult<Response> {
    state.authorize(&query.token)?;
    ensure_note_subject(&state, &query.module).await?;
    let path = state.notes.drawing(&query.module, &query.file)?;
    let bytes = std::fs::read(path).map_err(|error| ApiError::io("reading drawing", error))?;
    Ok(([(header::CONTENT_TYPE, "image/svg+xml")], bytes).into_response())
}

/// What notes can be about: each module, each crate or package as a whole, and
/// the workspace as a whole.
fn note_subjects(workspace: &Workspace) -> Vec<&str> {
    let mut subjects = workspace.note_subjects();
    subjects.push(notes::WORKSPACE);
    subjects
}

/// Whether notes can be about `module` (see `note_subjects`).
async fn ensure_note_subject(state: &AppState, module: &str) -> ApiResult<()> {
    let model = state.model.read().await;
    if note_subjects(&model.workspace).contains(&module) {
        Ok(())
    } else {
        Err(ApiError::new(StatusCode::NOT_FOUND, "module not found"))
    }
}

/// The module's source file, or `file` if it is one of its test files.
async fn source_path(state: &AppState, module: &str, file: Option<&str>) -> ApiResult<PathBuf> {
    // Any file of the workspace, by its path from the root, for the Files
    // view; where it may be is checked by the handlers, as for any file.
    if module == crate::notes::WORKSPACE {
        return file
            .map(|file| state.root.join(file))
            .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "name a file"));
    }
    let model = state.model.read().await;
    match file {
        Some(file) => model.workspace.module_file(module, file),
        None => model.workspace.source_path(module).map(Path::to_path_buf),
    }
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "source file not found"))
}

fn validate_title(title: &str) -> ApiResult<String> {
    let title = title.trim();
    if title.is_empty() || title.contains(['\r', '\n']) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "title must be one non-empty line",
        ));
    }
    Ok(title.to_owned())
}

fn ensure_safe_existing_file(root: &Path, path: &Path) -> ApiResult<()> {
    let root = root
        .canonicalize()
        .map_err(|error| ApiError::io("resolving workspace", error))?;
    let canonical = path
        .canonicalize()
        .map_err(|error| ApiError::io("resolving file", error))?;
    if !canonical.starts_with(root) || !canonical.is_file() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "path escapes workspace",
        ));
    }
    Ok(())
}

async fn web_asset(State(state): State<Arc<AppState>>, uri: OriginalUri) -> Response {
    let requested = uri.path().trim_start_matches('/');
    let name = if requested.is_empty() {
        "index.html"
    } else {
        requested
    };
    let name = if name.starts_with("assets/") || WebAssets::get(name).is_some() {
        name
    } else {
        // Every other path is a page of the app.
        "index.html"
    };
    if name == "index.html" {
        let Some(index) = WebAssets::get(name) else {
            return fallback_html(&state.folder()).into_response();
        };
        let page = titled(&String::from_utf8_lossy(&index.data), &state.folder());
        return asset_response(name, page.as_bytes());
    }
    if let Some(asset) = WebAssets::get(name) {
        return asset_response(name, asset.data.as_ref());
    }
    (StatusCode::NOT_FOUND, "asset not found").into_response()
}

/// `title` as a file name, the way the page suggests one for a note (see
/// `suggestedFilename` in `web/src/names.js`): words in snake case, split at
/// case changes, with everything but ASCII letters and digits between them.
fn file_stem(title: &str) -> String {
    let chars = title.chars().collect::<Vec<_>>();
    let mut stem = String::new();
    for (index, &char) in chars.iter().enumerate() {
        if !char.is_ascii_alphanumeric() {
            if !stem.ends_with('_') {
                stem.push('_');
            }
            continue;
        }
        let before = index.checked_sub(1).map(|before| chars[before]);
        let after = chars.get(index + 1);
        // `requestRouting`, `v2Parser`, and `HTTPRequest`'s `R`.
        let starts_word = char.is_ascii_uppercase()
            && before.is_some_and(|before| {
                before.is_ascii_lowercase()
                    || before.is_ascii_digit()
                    || (before.is_ascii_uppercase()
                        && after.is_some_and(|after| after.is_ascii_lowercase()))
            });
        if starts_word && !stem.ends_with('_') {
            stem.push('_');
        }
        stem.push(char.to_ascii_lowercase());
    }
    stem.trim_matches('_').to_owned()
}

/// The content type of a file of the web app, which holds only these kinds.
fn content_type(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("woff2") => "font/woff2",
        Some("svg") => "image/svg+xml",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    }
}

fn asset_response(name: &str, bytes: &[u8]) -> Response {
    let mut response =
        ([(header::CONTENT_TYPE, content_type(name))], bytes.to_vec()).into_response();
    security_headers(response.headers_mut());
    response
}

/// `page` titled after the workspace's folder, as editors title a project's
/// window, so the tab says what is open.
fn titled(page: &str, folder: &str) -> String {
    match (page.find("<title>"), page.find("</title>")) {
        (Some(start), Some(end)) if start < end => format!(
            "{}<title>{}</title>{}",
            &page[..start],
            escape_html(folder),
            &page[end + "</title>".len()..]
        ),
        _ => page.to_owned(),
    }
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn fallback_html(folder: &str) -> Html<String> {
    let folder = escape_html(folder);
    Html(format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><title>{folder}</title></head>
<body><main><h1>{folder}</h1><p>The web application is not built into this binary.</p></main></body></html>"#
    ))
}

fn security_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:",
        ),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn io(context: &str, error: std::io::Error) -> Self {
        let status = if error.kind() == std::io::ErrorKind::NotFound {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        Self::new(status, format!("{context}: {error}"))
    }

    /// Replaces the message of a conflict, which only the caller can word.
    fn conflict(self, message: &str) -> Self {
        if self.status == StatusCode::CONFLICT {
            Self::new(StatusCode::CONFLICT, message)
        } else {
            self
        }
    }

    fn internal(context: &str, error: impl std::fmt::Display) -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("{context}: {error}"),
        )
    }
}

impl From<notes::Error> for ApiError {
    fn from(error: notes::Error) -> Self {
        match error {
            notes::Error::Name(message) => Self::new(StatusCode::BAD_REQUEST, message),
            notes::Error::Missing => Self::new(StatusCode::NOT_FOUND, "not found"),
            notes::Error::Exists => Self::new(StatusCode::CONFLICT, "already exists"),
            notes::Error::Outside => {
                Self::new(StatusCode::FORBIDDEN, "path escapes the notes folder")
            }
            notes::Error::Io(error) => Self::io("accessing notes", error),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use proptest::strategy::Strategy as _;
    use tempfile::TempDir;
    use tower::ServiceExt;

    use super::*;

    /// How the safety test's paths start: often aimed out of the workspace.
    const REQUEST_STARTS: [&[&str]; 4] = [&[], &[".."], &["..", "out"], &["."]];

    /// What the safety test puts in the workspace's sandbox, by path from it.
    #[derive(Debug, Clone)]
    enum SandboxEntry {
        File,
        Folder,
        /// A symlink to a path from the sandbox (`absolute`) or from the link's folder.
        Link(Vec<&'static str>, bool),
    }

    fn sandbox_entry()
    -> impl proptest::strategy::Strategy<Value = (Vec<&'static str>, SandboxEntry)> {
        use proptest::prelude::*;
        let name = || prop::sample::select(&["a", "b", "c"][..]);
        let place = (
            prop::sample::select(&["root", "out"][..]),
            prop::collection::vec(name(), 1..3),
        )
            .prop_map(|(top, rest)| std::iter::once(top).chain(rest).collect::<Vec<_>>());
        // At most one `..` per link, so chains of links stay inside the temporary
        // folder (see the test), and never empty: Linux cannot make such a link.
        let relative = (
            prop::option::of(Just("..")),
            prop::collection::vec(
                prop::sample::select(&["a", "b", "c", ".", "root", "out"][..]),
                0..3,
            ),
        )
            .prop_map(|(up, rest)| up.into_iter().chain(rest).collect::<Vec<_>>())
            .prop_filter("a link has a target", |target| !target.is_empty());
        let absolute = (
            prop::sample::select(&["root", "out"][..]),
            prop::collection::vec(name(), 0..3),
        )
            .prop_map(|(top, rest)| std::iter::once(top).chain(rest).collect::<Vec<_>>());
        let entry = prop_oneof![
            3 => Just(SandboxEntry::File),
            3 => Just(SandboxEntry::Folder),
            2 => relative.prop_map(|target| SandboxEntry::Link(target, false)),
            1 => absolute.prop_map(|target| SandboxEntry::Link(target, true)),
        ];
        (place, entry)
    }

    proptest::proptest! {
        /// The server uses a path only when the Lean oracle
        /// (`server/oracle/Paths.lean`) says it is a file inside the workspace,
        /// on real folders with symlinks in and out of it, loops included.
        #[test]
        #[cfg(unix)]
        fn uses_only_paths_the_oracle_calls_safe(
            entries in proptest::collection::vec(sandbox_entry(), 0..10),
            requests in proptest::collection::vec(
                (
                    proptest::sample::select(&REQUEST_STARTS[..]),
                    proptest::collection::vec(proptest::sample::select(&["a", "b", "c", ".", "..", "out", "root"][..]), 0..4),
                )
                    .prop_map(|(start, rest)| start.iter().copied().chain(rest).collect::<Vec<_>>()),
                1..8,
            ),
        ) {
            let temporary = tempfile::tempdir().unwrap();
            // Deep enough that `..` cannot climb out of the temporary folder, where
            // real folders the model does not know about are: a request has at
            // most five components and each link one `..`, and links sit at least
            // a folder inside the sandbox, so nothing gets above `s`.
            let sandbox = temporary.path().canonicalize().unwrap().join("s/t/u/v");
            let root = sandbox.join("root");
            fs::create_dir_all(&root).unwrap();
            fs::create_dir(sandbox.join("out")).unwrap();
            // macOS's realpath reads `file/.` as the file; Linux refuses it.
            let probe = sandbox.join("probe");
            fs::write(&probe, "").unwrap();
            let dots_after_file = probe.join(".").canonicalize().is_ok();
            fs::remove_file(&probe).unwrap();
            let components = |path: &Path| -> Vec<String> {
                path.components()
                    .filter_map(|component| match component {
                        std::path::Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
                        _ => None,
                    })
                    .collect()
            };
            let from_sandbox = |parts: &[&str]| -> Vec<String> {
                components(&sandbox).into_iter().chain(parts.iter().map(|part| part.to_string())).collect()
            };
            let mut model = Vec::new();
            for ancestor in sandbox.ancestors().filter(|ancestor| ancestor.parent().is_some()) {
                model.push(serde_json::json!({ "path": components(ancestor), "kind": "folder" }));
            }
            for top in ["root", "out"] {
                model.push(serde_json::json!({ "path": from_sandbox(&[top]), "kind": "folder" }));
            }
            // Shallow entries first, each only where its folder was made.
            let mut entries = entries;
            entries.sort_by_key(|(place, _)| place.len());
            let mut made = std::collections::BTreeSet::new();
            for (place, entry) in entries {
                let path = place.iter().fold(sandbox.clone(), |path, part| path.join(part));
                let folder_made = place.len() == 2 || made.contains(&place[..place.len() - 1]);
                if !folder_made || std::fs::symlink_metadata(&path).is_ok() {
                    continue;
                }
                let json = match &entry {
                    SandboxEntry::File => {
                        fs::write(&path, "").unwrap();
                        serde_json::json!({ "path": from_sandbox(&place), "kind": "file" })
                    }
                    SandboxEntry::Folder => {
                        fs::create_dir(&path).unwrap();
                        made.insert(place.clone());
                        serde_json::json!({ "path": from_sandbox(&place), "kind": "folder" })
                    }
                    SandboxEntry::Link(target, absolute) => {
                        let real = if *absolute {
                            target.iter().fold(sandbox.clone(), |path, part| path.join(part))
                        } else {
                            target.iter().collect::<PathBuf>()
                        };
                        std::os::unix::fs::symlink(&real, &path).unwrap();
                        let target = if *absolute { from_sandbox(target) } else { target.iter().map(|part| part.to_string()).collect() };
                        serde_json::json!({ "path": from_sandbox(&place), "kind": "link", "target": target, "absolute": absolute })
                    }
                };
                model.push(json);
            }
            for request in requests {
                let path = request.iter().fold(root.clone(), |path, part| path.join(part));
                let query = serde_json::json!({
                    "query": "safe",
                    "dots_after_file": dots_after_file,
                    "max_links": if cfg!(target_os = "macos") { 32 } else { 40 },
                    "entries": model,
                    "root": from_sandbox(&["root"]),
                    "path": from_sandbox(&["root"]).into_iter().chain(request.iter().map(|part| part.to_string())).collect::<Vec<_>>(),
                });
                let Some(answer) = crate::lean_oracle::ask(&query) else { return Ok(()) };
                proptest::prop_assert_eq!(
                    ensure_safe_existing_file(&root, &path).is_ok(),
                    answer["safe"].as_bool().unwrap(),
                    "{}", path.display()
                );
            }
        }
    }

    #[tokio::test]
    async fn api_writes_notes_and_their_drawings_outside_the_workspace() {
        let project = sample_project();
        let app = test_router(project.path());
        let root = project.path().canonicalize().unwrap();
        let store = crate::notes::Notes::at(root.join("target/test-notes"), &root)
            .unwrap()
            .folder("sample::engine");

        let unauthorized = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/workspace?token=wrong")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

        let created = json_request(
            &app,
            "POST",
            "/api/notes?token=test-token",
            serde_json::json!({
                "module": "sample::engine",
                "title": "Async Rendering",
                "filename": "async_rendering"
            }),
        )
        .await;
        assert_eq!(created.0, StatusCode::CREATED);
        assert_eq!(created.1["filename"], "async_rendering.md");
        let note = store.join("async_rendering.md");
        assert_eq!(fs::read_to_string(&note).unwrap(), "# Async Rendering\n");

        let workspace = json_request(
            &app,
            "GET",
            "/api/workspace?token=test-token",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(
            workspace.1["notes"]["sample::engine"][0]["title"],
            "Async Rendering"
        );

        let conflict = json_request(
            &app,
            "PUT",
            "/api/note?token=test-token&module=sample::engine&file=async_rendering.md",
            serde_json::json!({ "content": "# Changed\n", "revision": "stale" }),
        )
        .await;
        assert_eq!(conflict.0, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(&note).unwrap(), "# Async Rendering\n");

        let saved = json_request(
            &app,
            "PUT",
            "/api/note?token=test-token&module=sample::engine&file=async_rendering.md",
            serde_json::json!({
                "content": "# Async Rendering\n\nOpen questions.\n",
                "revision": content_revision("# Async Rendering\n")
            }),
        )
        .await;
        assert_eq!(saved.0, StatusCode::OK);
        assert_eq!(saved.1["title"], "Async Rendering");

        let about_workspace = json_request(
            &app,
            "POST",
            "/api/notes?token=test-token",
            serde_json::json!({ "module": "*", "title": "Roadmap", "filename": "roadmap" }),
        )
        .await;
        assert_eq!(about_workspace.0, StatusCode::CREATED);
        assert!(
            store
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("roadmap.md")
                .is_file()
        );
        let workspace = json_request(
            &app,
            "GET",
            "/api/workspace?token=test-token",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(workspace.1["notes"]["*"][0]["title"], "Roadmap");

        let unknown_module = json_request(
            &app,
            "POST",
            "/api/notes?token=test-token",
            serde_json::json!({ "module": "sample::missing", "title": "Notes", "filename": "notes" }),
        )
        .await;
        assert_eq!(unknown_module.0, StatusCode::NOT_FOUND);

        let drawing = json_request(
            &app,
            "POST",
            "/api/drawings?token=test-token",
            serde_json::json!({
                "module": "sample::engine",
                "document": "async_rendering.md",
                "name": "Render Graph"
            }),
        )
        .await;
        assert_eq!(drawing.0, StatusCode::CREATED);
        assert_eq!(drawing.1["filename"], "render_graph.svg");
        assert_eq!(drawing.1["markdown"], "![Render Graph](render_graph.svg)");
        let svg = fs::read_to_string(store.join("render_graph.svg")).unwrap();
        assert!(has_embedded_scene(&svg));
        assert!(has_opaque_white_background(&svg));

        let loaded = json_request(
            &app,
            "GET",
            "/api/drawing?token=test-token&module=sample::engine&file=render_graph.svg",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(loaded.0, StatusCode::OK);
        assert_eq!(loaded.1["filename"], "render_graph.svg");
        assert!(!project.path().join("src/engine").exists());
        assert!(!project.path().join(".vantage").exists());
    }

    #[tokio::test]
    async fn api_reads_and_writes_module_source_with_conflict_checks() {
        let project = sample_project();
        let app = test_router(project.path());
        let source = project.path().join("src/engine.rs");

        let loaded = json_request(
            &app,
            "GET",
            "/api/source?token=test-token&module=sample::engine",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(loaded.0, StatusCode::OK);
        assert_eq!(loaded.1["path"], "src/engine.rs");
        assert_eq!(loaded.1["content"], "pub struct Engine;\n");

        let unauthorized = json_request(
            &app,
            "GET",
            "/api/source?token=wrong&module=sample::engine",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(unauthorized.0, StatusCode::UNAUTHORIZED);

        let conflict = json_request(
            &app,
            "PUT",
            "/api/source?token=test-token&module=sample::engine",
            serde_json::json!({ "content": "// changed\n", "revision": "stale" }),
        )
        .await;
        assert_eq!(conflict.0, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(&source).unwrap(), "pub struct Engine;\n");

        let saved = json_request(
            &app,
            "PUT",
            "/api/source?token=test-token&module=sample::engine",
            serde_json::json!({
                "content": "//! Engine docs.\npub struct Engine;\n",
                "revision": loaded.1["revision"]
            }),
        )
        .await;
        assert_eq!(saved.0, StatusCode::OK);
        assert!(saved.1.get("module").is_none());
        assert_eq!(
            saved.1["revision"],
            content_revision("//! Engine docs.\npub struct Engine;\n")
        );
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            "//! Engine docs.\npub struct Engine;\n"
        );

        let missing = json_request(
            &app,
            "GET",
            "/api/source?token=test-token&module=sample::missing",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(missing.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn source_saves_refuse_files_with_unsaved_editor_buffers() {
        let project = sample_project();
        let source = project.path().join("src/engine.rs");
        let app = test_router_with_documents(
            project.path(),
            HashMap::from([(source.clone(), "pub struct Unsaved;\n".to_owned())]),
        );
        let saved = json_request(
            &app,
            "PUT",
            "/api/source?token=test-token&module=sample::engine",
            serde_json::json!({
                "content": "// changed\n",
                "revision": content_revision("pub struct Engine;\n")
            }),
        )
        .await;
        assert_eq!(saved.0, StatusCode::CONFLICT);
        assert_eq!(fs::read_to_string(&source).unwrap(), "pub struct Engine;\n");
    }

    #[tokio::test]
    async fn sends_the_folder_name_and_each_modules_file() {
        let project = sample_project();
        let app = test_router(project.path());
        let workspace = json_request(
            &app,
            "GET",
            "/api/workspace?token=test-token",
            serde_json::Value::Null,
        )
        .await;
        let folder = project.path().canonicalize().unwrap();
        let folder = folder.file_name().unwrap().to_str().unwrap();
        assert_eq!(workspace.1["folder"], folder);
        let path = |id: &str| {
            workspace.1["workspace"]["modules"]
                .as_array()
                .unwrap()
                .iter()
                .find(|module| module["id"] == id)
                .unwrap()["path"]
                .clone()
        };
        assert_eq!(path("sample"), "src/lib.rs");
        assert_eq!(path("sample::engine"), "src/engine.rs");
    }

    #[tokio::test]
    async fn keeps_notes_about_a_whole_package() {
        let project = sample_project();
        fs::create_dir_all(project.path().join("web/src")).unwrap();
        fs::write(
            project.path().join("web/package.json"),
            r#"{ "name": "web" }"#,
        )
        .unwrap();
        fs::write(
            project.path().join("web/src/engine.js"),
            "export class Engine {}\n",
        )
        .unwrap();
        let app = test_router(project.path());
        // A package has no module of its own name, unlike a crate's root.
        let created = json_request(
            &app,
            "POST",
            "/api/notes?token=test-token",
            serde_json::json!({ "module": "web", "title": "Front end", "filename": "front_end" }),
        )
        .await;
        assert_eq!(created.0, StatusCode::CREATED, "{}", created.1);
        let workspace = json_request(
            &app,
            "GET",
            "/api/workspace?token=test-token",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(workspace.1["notes"]["web"][0]["title"], "Front end");
    }

    #[tokio::test]
    async fn opens_only_a_modules_own_test_files() {
        let project = sample_project();
        fs::create_dir_all(project.path().join("web/src")).unwrap();
        fs::write(
            project.path().join("web/package.json"),
            r#"{ "name": "web" }"#,
        )
        .unwrap();
        fs::write(
            project.path().join("web/src/engine.js"),
            "export class Engine {}\n",
        )
        .unwrap();
        let tests = "import { it } from \"vitest\";\n\nit(\"starts\", () => {});\n";
        fs::write(project.path().join("web/src/engine.test.js"), tests).unwrap();
        let app = test_router(project.path());
        let opened = get_engine_file(&app, "web/src/engine.test.js").await;
        assert_eq!(opened.0, StatusCode::OK, "{}", opened.1);
        assert_eq!(opened.1["path"], "web/src/engine.test.js");
        assert_eq!(opened.1["content"], tests);
        let absolute = project.path().join("web/src/engine.test.js");
        let absolute = absolute.to_str().unwrap();
        for other in [
            "web/src/engine.js",
            "Cargo.toml",
            "../engine.test.js",
            absolute,
        ] {
            assert_eq!(
                get_engine_file(&app, other).await.0,
                StatusCode::NOT_FOUND,
                "{other}"
            );
        }

        let save = |file: &str, content: &str| {
            let uri = format!("/api/source?token=test-token&module=web::engine&file={file}");
            let body =
                serde_json::json!({ "content": content, "revision": content_revision(tests) });
            let app = app.clone();
            async move { json_request(&app, "PUT", &uri, body).await }
        };
        let edited = format!("{tests}it(\"stops\", () => {{}});\n");
        assert_eq!(
            save("web/src/engine.test.js", &edited).await.0,
            StatusCode::OK
        );
        let saved = fs::read_to_string(project.path().join("web/src/engine.test.js")).unwrap();
        assert_eq!(saved, edited);
        assert_eq!(save("Cargo.toml", "").await.0, StatusCode::NOT_FOUND);
    }

    async fn get_engine_file(app: &Router, file: &str) -> (StatusCode, serde_json::Value) {
        json_request(
            app,
            "GET",
            &format!("/api/source?token=test-token&module=web::engine&file={file}"),
            serde_json::Value::Null,
        )
        .await
    }

    #[tokio::test]
    async fn searches_the_workspaces_files_smart_case() {
        let project = sample_project();
        let app = test_router(project.path());
        let search = |query: &str| {
            json_request(
                &app,
                "POST",
                "/api/search?token=test-token",
                serde_json::json!({ "query": query, "scope": "files" }),
            )
        };
        let found = search("engine").await;
        assert_eq!(found.0, StatusCode::OK);
        let matches = found.1.as_array().unwrap();
        // Lower case matches any case: `mod engine;` and `pub struct Engine;`.
        assert!(
            matches
                .iter()
                .any(|m| m["path"] == "src/lib.rs" && m["line"] == 0 && m["character"] == 4),
            "{matches:?}"
        );
        let engine = matches
            .iter()
            .find(|m| m["path"] == "src/engine.rs")
            .unwrap();
        assert_eq!(engine["module"], "sample::engine");
        assert_eq!(engine["preview"], "pub struct Engine;");
        // A capital makes it match case.
        let exact = search("Engine").await;
        assert!(
            exact
                .1
                .as_array()
                .unwrap()
                .iter()
                .all(|m| m["path"] != "src/lib.rs")
        );
        assert_eq!(search("").await.1, serde_json::json!([]));
    }

    #[tokio::test]
    async fn lists_the_workspaces_files_and_opens_any_of_them() {
        let project = sample_project();
        let app = test_router(project.path());
        let files = json_request(
            &app,
            "GET",
            "/api/files?token=test-token",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(files.0, StatusCode::OK);
        let name = files.1["name"].as_str().unwrap();
        assert!(
            files.1["beside"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["name"] == name && entry["folder"] == true),
            "{}",
            files.1["beside"]
        );
        let paths = files.1["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["path"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert!(paths.iter().any(|path| path == "Cargo.toml"), "{paths:?}");
        let source = files.1["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|file| !file["module"].is_null())
            .unwrap();
        assert!(source["path"].as_str().unwrap().ends_with(".rs"));
        let opened = json_request(
            &app,
            "GET",
            "/api/source?token=test-token&module=*&file=Cargo.toml",
            serde_json::Value::Null,
        )
        .await;
        assert_eq!(opened.0, StatusCode::OK);
        assert!(
            opened.1["content"].as_str().unwrap().contains("[package]")
                || opened.1["content"]
                    .as_str()
                    .unwrap()
                    .contains("[workspace]")
        );
        let escaped = json_request(
            &app,
            "GET",
            "/api/source?token=test-token&module=*&file=../outside",
            serde_json::Value::Null,
        )
        .await;
        assert_ne!(escaped.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn navigates_to_definitions_in_other_modules_with_rust_analyzer() {
        if !installed("rust-analyzer", "rust-analyzer") {
            return;
        }
        let project = sample_project();
        let lib = "mod engine;\npub fn start() -> engine::Engine {\n    engine::Engine\n}\n";
        fs::write(project.path().join("src/lib.rs"), lib).unwrap();
        let app = test_router(project.path());
        let response = navigate_when_ready(&app, "sample", lib, (2, 13)).await;
        assert_eq!(response.0, StatusCode::OK, "{}", response.1);
        let location = &response.1["locations"][0];
        assert_eq!(location["path"], "src/engine.rs");
        assert_eq!(location["module"], "sample::engine");
        assert_eq!(location["line"], 0);
        assert_eq!(location["preview"], "pub struct Engine;");

        let status = status_when_ready(&app, "sample").await;
        assert_eq!(status["server"], "rust-analyzer");
        assert_eq!(status["state"], "ready", "{status}");
    }

    #[tokio::test]
    async fn navigates_javascript_with_typescript() {
        if !installed("tsc", "Version 7") {
            return;
        }
        let project = sample_project();
        fs::create_dir_all(project.path().join("web/src")).unwrap();
        fs::write(
            project.path().join("web/package.json"),
            r#"{ "name": "web" }"#,
        )
        .unwrap();
        fs::write(
            project.path().join("web/src/engine.js"),
            "export class Engine {}\n",
        )
        .unwrap();
        let main =
            "import { Engine } from \"./engine.js\";\n\nexport const engine = new Engine();\n";
        fs::write(project.path().join("web/src/main.js"), main).unwrap();
        let app = test_router(project.path());
        let response = navigate_when_ready(&app, "web::main", main, (2, 27)).await;
        assert_eq!(response.0, StatusCode::OK, "{}", response.1);
        let location = &response.1["locations"][0];
        assert_eq!(location["path"], "web/src/engine.js");
        assert_eq!(location["module"], "web::engine");
        assert_eq!(location["preview"], "export class Engine {}");

        let status = status_when_ready(&app, "web::main").await;
        assert_eq!(status["server"], "TypeScript");
        assert_eq!(status["state"], "ready", "{status}");
        let rust = status_when_ready(&app, "sample::engine").await;
        assert_eq!(rust["server"], "rust-analyzer");
    }

    // Whether `program --version` succeeds and starts with `version`.
    fn installed(program: &str, version: &str) -> bool {
        let found = std::process::Command::new(program)
            .arg("--version")
            .output()
            .is_ok_and(|output| {
                output.status.success() && output.stdout.starts_with(version.as_bytes())
            });
        if !found {
            eprintln!("skipping: {program} ({version}) is not installed");
        }
        found
    }

    const LANGUAGE_SERVER_DEADLINE: Duration = Duration::from_secs(90);

    // Goes to the definition at `position` in `module`, retrying while the
    // language server is still indexing.
    async fn navigate_when_ready(
        app: &Router,
        module: &str,
        content: &str,
        (line, character): (u32, u32),
    ) -> (StatusCode, serde_json::Value) {
        let deadline = std::time::Instant::now() + LANGUAGE_SERVER_DEADLINE;
        loop {
            let response = json_request(
                app,
                "POST",
                "/api/navigate?token=test-token",
                serde_json::json!({
                    "module": module,
                    "kind": "definition",
                    "line": line,
                    "character": character,
                    "content": content,
                }),
            )
            .await;
            let indexing = response.0 == StatusCode::SERVICE_UNAVAILABLE
                && response.1["error"]
                    .as_str()
                    .is_some_and(|error| error.contains("indexing"));
            if !indexing || std::time::Instant::now() >= deadline {
                return response;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn status_when_ready(app: &Router, module: &str) -> serde_json::Value {
        let deadline = std::time::Instant::now() + LANGUAGE_SERVER_DEADLINE;
        loop {
            let (code, status) = json_request(
                app,
                "GET",
                &format!("/api/language-server?token=test-token&module={module}"),
                serde_json::Value::Null,
            )
            .await;
            assert_eq!(code, StatusCode::OK, "{status}");
            if status["state"] != "indexing" || std::time::Instant::now() >= deadline {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    #[tokio::test]
    async fn remembers_settings_across_requests() {
        let project = sample_project();
        let app = test_router(project.path());
        let get = || {
            json_request(
                &app,
                "GET",
                "/api/settings?token=test-token",
                serde_json::Value::Null,
            )
        };
        assert_eq!(get().await.1, serde_json::json!({ "helix": false }));
        let saved = json_request(
            &app,
            "PUT",
            "/api/settings?token=test-token",
            serde_json::json!({ "helix": true }),
        )
        .await;
        assert_eq!(saved.0, StatusCode::OK);
        assert_eq!(get().await.1, serde_json::json!({ "helix": true }));
    }

    #[tokio::test]
    async fn unsaved_rust_documents_refresh_the_workspace_after_a_debounce() {
        let project = sample_project();
        let server = DocumentationServer::new(
            project.path().to_path_buf(),
            HashMap::new(),
            Options::default(),
        )
        .await
        .unwrap();
        let mut revisions = server.control.state.revisions.subscribe();
        server
            .update_document(
                project.path().join("src/engine.rs"),
                "//! Unsaved engine docs.\npub struct Engine;\n".to_owned(),
            )
            .await;
        tokio::time::timeout(Duration::from_secs(2), revisions.recv())
            .await
            .unwrap()
            .unwrap();
        let model = server.control.state.model.read().await;
        let workspace = serde_json::to_value(&model.workspace).unwrap();
        let engine = workspace["modules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|module| module["id"] == "sample::engine")
            .unwrap();
        assert_eq!(engine["docs"], "Unsaved engine docs.");
    }

    #[tokio::test]
    async fn concurrent_open_requests_reuse_one_server() {
        let project = sample_project();
        let server = DocumentationServer::new(
            project.path().to_path_buf(),
            HashMap::new(),
            Options::default(),
        )
        .await
        .unwrap();
        let (left, right) = tokio::join!(server.open_url(), server.open_url());
        assert_eq!(left.unwrap(), right.unwrap());
    }

    #[test]
    fn titles_pages_after_the_workspace_folder() {
        let page = "<html><head><title></title></head><body></body></html>";
        assert_eq!(
            titled(page, "my<app>"),
            "<html><head><title>my&lt;app&gt;</title></head><body></body></html>"
        );
        assert_eq!(titled("<p>no title</p>", "app"), "<p>no title</p>");
    }

    #[test]
    fn names_drawing_files_as_the_page_names_notes() {
        assert_eq!(file_stem("Request Routing"), "request_routing");
        assert_eq!(file_stem("HTTP Request Parser"), "http_request_parser");
        assert_eq!(file_stem("frame_loop"), "frame_loop");
        assert_eq!(file_stem("  State / Preview  "), "state_preview");
        assert_eq!(
            file_stem("renderGraph v2Pass HTMLParser"),
            "render_graph_v2_pass_html_parser"
        );
    }

    #[test]
    fn serves_the_web_app_with_its_content_types() {
        // Every kind of file the web build makes has a type of its own.
        for asset in WebAssets::iter() {
            assert_ne!(content_type(&asset), "application/octet-stream", "{asset}");
        }
    }

    #[tokio::test]
    async fn compresses_responses_but_not_the_live_updates() {
        let project = sample_project();
        let app = test_router(project.path());
        let encoding = |uri: &'static str| {
            let app = app.clone();
            async move {
                let response = app
                    .oneshot(
                        Request::builder()
                            .uri(uri)
                            .header("accept-encoding", "gzip")
                            .body(Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                response
                    .headers()
                    .get("content-encoding")
                    .map(|value| value.to_str().unwrap().to_owned())
            }
        };
        assert_eq!(
            encoding("/api/workspace?token=test-token").await.as_deref(),
            Some("gzip")
        );
        assert_eq!(encoding("/api/events?token=test-token").await, None);
    }

    fn test_router(root: &Path) -> Router {
        test_router_with_documents(root, HashMap::new())
    }

    fn test_router_with_documents(root: &Path, documents: HashMap<PathBuf, String>) -> Router {
        let workspace = Workspace::load_with_documents(root, &documents).unwrap();
        let root = workspace.root().to_path_buf();
        let (revisions, _) = broadcast::channel(8);
        router(Arc::new(AppState {
            root: root.clone(),
            token: "test-token".to_owned(),
            comparison: None,
            model: RwLock::new(ModelState {
                revision: 1,
                workspace,
                changes: Changes::default(),
            }),
            refresh: Mutex::new(()),
            revisions,
            documents: RwLock::new(normalize_documents(&root, documents)),
            scheduled_refresh: StdMutex::new(None),
            language_servers: LanguageServers::new(root.clone()),
            settings: SettingsStore::at(Some(root.join("target/test-settings.json"))),
            notes: Notes::at(root.join("target/test-notes"), &root).unwrap(),
            storage: Storage::disk(),
            tracker: Arc::new(ChangeTracker::default()),
            debugger: Arc::new(debugger::Debugger::new(root.clone(), None)),
        }))
    }

    fn sample_project() -> TempDir {
        let project = tempfile::tempdir().unwrap();
        fs::write(
            project.path().join("Cargo.toml"),
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir(project.path().join("src")).unwrap();
        fs::write(project.path().join("src/lib.rs"), "mod engine;\n").unwrap();
        fs::write(project.path().join("src/engine.rs"), "pub struct Engine;\n").unwrap();
        project
    }

    async fn json_request(
        app: &Router,
        method: &str,
        uri: &str,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method)
                    .uri(uri)
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&body).unwrap())
    }
}
