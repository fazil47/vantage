import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, routes } from "./api.js";
import { lineChanges, markStaged } from "./gitChanges.js";
import LocationPicker from "./LocationPicker.jsx";
import Markdown from "./Markdown.jsx";
import PierreEditor from "./PierreEditor.jsx";
import { languageOf } from "./shikiLanguages.js";

const NAVIGATION_LABELS = {
  definition: "definition",
  declaration: "declaration",
  typeDefinition: "type definition",
  implementation: "implementation",
  references: "references",
};

// The selection to focus the editor on at load: a goto target from another
// module, the selection this history entry had when a jump left it, or the start.
// Where the page opens, and how to reveal it: a navigation target is centred,
// as Helix centres a goto; a selection restored from history (C-o, C-i, or the
// back button) only if it is out of view, as Helix's jump list does.
export function arrivalTarget() {
  const params = new URLSearchParams(window.location.search);
  const start = { line: 0, character: 0 };
  if (!params.has("line")) {
    return { target: window.history.state?.helixSelection ?? { start, end: start }, reveal: "centerIfHidden" };
  }
  const number = (name, fallback) => Number(params.get(name) ?? fallback) || 0;
  const target = {
    start: { line: number("line"), character: number("character") },
    end: { line: number("endLine", params.get("line")), character: number("endCharacter", params.get("character")) },
  };
  return { target, reveal: "center" };
}

// Jumps across modules live in browser history: each entry remembers its
// selection and whether an older or newer jump surrounds it.
function rememberInHistory(values, url = undefined) {
  window.history.replaceState({ ...window.history.state, ...values }, "", url);
}

// The primary selection as a goto target, its head at `end`.
function selectionTarget(editor) {
  const selections = editor?.getViewState().selections ?? [];
  const primary = selections[selections.length - 1];
  if (!primary) return undefined;
  return primary.direction === -1 ? { start: primary.end, end: primary.start } : { start: primary.start, end: primary.end };
}

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function Spinner() {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((current) => (current + 1) % SPINNER.length), 80);
    return () => clearInterval(timer);
  }, []);
  return SPINNER[frame];
}

// The file's language server's state, as Helix shows its progress.
function LanguageServerStatus({ server }) {
  if (!server) return null;
  const name = server.server;
  if (server.state === "indexing") {
    return (
      <span className="helix-language-server busy">
        <Spinner /> {name}{server.progress ? `: ${server.progress}` : ""}
      </span>
    );
  }
  if (server.state === "missing") return <span className="helix-language-server error">{name} not installed</span>;
  if (server.state === "failed") return <span className="helix-language-server error" title={server.message}>{name} failed</span>;
  return <span className="helix-language-server">{name}</span>;
}

// Polls the server, which starts the file's language server the first time, as
// Helix does on opening a file. Mounted with the Helix status line, so it polls
// only in Helix mode. Polling stops for a file no server handles, or on a missing
// or failed server, and resumes after the next lookup, which restarts it.
function useLanguageServer(moduleId, testFile, lookups) {
  const [server, setServer] = useState(undefined);
  useEffect(() => {
    // Not the previous file's server while the first poll is in flight.
    setServer(undefined);
    let stopped = false;
    let timer;
    const poll = async () => {
      let delay = 1000;
      try {
        const status = await api("/api/language-server", {}, { module: moduleId, file: testFile });
        if (stopped) return;
        setServer(status);
        if (!status || status.state === "missing" || status.state === "failed") return;
      } catch {
        if (stopped) return;
        delay = 5000;
      }
      timer = setTimeout(poll, delay);
    };
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [moduleId, testFile, lookups]);
  return server;
}

// In the Helix status line, so it polls only in Helix mode.
function LanguageServer({ moduleId, testFile, lookups }) {
  return <LanguageServerStatus server={useLanguageServer(moduleId, testFile, lookups)} />;
}

// The workspace's lines holding `query` (see the server's `search`).
export const searchFiles = (query) => api("/api/search", { method: "POST", body: JSON.stringify({ query, scope: "files" }) });

// The editor of the Files view (see FilesPage), in Helix mode: the source
// of module `moduleId`, or `testFile`, a file of the workspace by its path
// (with `moduleId` "*", any file; with a module's id, one of its test
// files). It opens at `arrival` (see `arrivalTarget`), else the start; `:q`
// calls `onQuit`. `onDirty` hears whether it has unsaved edits, and
// `actionsRef` gets its Helix actions (`notify`, `jumpTo`). While the
// debugger is stopped in its code, it follows the stopped line.
// `debug` is the page's debugger (see `useDebugger`), whose events it shares.
// `files`, the workspace's (as the Files view lists them), for `space f`;
// `onOpen` opens a file of them at a place (`space f`, `space /`).
export default function Editor({ debug, moduleId, testFile, workspaceRevision, arrival: arriveAt, onQuit, onDirty, actionsRef, files = [], onOpen }) {
  // Breakpoints from the gutter: a click on a line number sets or clears
  // one there; on a function's first line, the function's, as its module's
  // sidebar lists it.
  const [functions, setFunctions] = useState([]);
  useEffect(() => {
    if (testFile) return undefined;
    let current = true;
    api("/api/debug/functions", {}, { module: moduleId })
      .then((found) => current && setFunctions(found))
      .catch(() => current && setFunctions([]));
    return () => {
      current = false;
    };
  }, [moduleId, testFile, workspaceRevision]);
  const functionKeys = useMemo(
    () => new Map(functions.map((function_) => [function_.line, `${moduleId}#${function_.name}`])),
    [functions, moduleId],
  );
  const lineKey = (line) => functionKeys.get(line) ?? `${moduleId}#L${line + 1}`;
  const breakpointLines = useMemo(() => {
    const lines = [];
    for (const [line, key] of functionKeys) if (debug.state.breakpoints.has(key)) lines.push(line);
    for (const key of debug.state.breakpoints) {
      const name = key.startsWith(`${moduleId}#`) ? key.slice(moduleId.length + 1) : "";
      if (/^L\d+$/.test(name)) lines.push(Number(name.slice(1)) - 1);
    }
    return lines;
  }, [functionKeys, debug.state.breakpoints, moduleId]);
  // Where a stopped thread is, if it is in this module's code.
  const stopped = debug.state.status === "stopped" ? debug.state.stop : null;
  const here = stopped?.stack?.[0];
  const currentLine = !testFile && here?.module === moduleId ? here.line - 1 : null;
  const [source, setSource] = useState(null);
  const [file, setFile] = useState(null);
  const [generation, setGeneration] = useState(0);
  const [editing, setEditing] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState("Loading…");
  const [error, setError] = useState("");
  const [externalChange, setExternalChange] = useState(false);
  const [editor, setEditor] = useState(undefined);
  const draft = useRef("");
  // The file as of the last commit (null if it does not have the file), or
  // undefined outside a git repository, and what changed in the text since;
  // `index` is the file as staged, to tell staged changes from the rest.
  const [base, setBase] = useState(undefined);
  const [index, setIndex] = useState(null);
  const [text, setText] = useState("");
  const [showChanges, setShowChanges] = useState(false);
  const saveRequested = useRef(false);
  const quitAfterSave = useRef(false);
  const leaving = useRef(false);
  const seenWorkspaceRevision = useRef(workspaceRevision);

  const fetchSource = useCallback(() => api("/api/source", {}, { module: moduleId, file: testFile }), [moduleId, testFile]);

  const showSource = useCallback((loaded) => {
    draft.current = loaded.content;
    setText(loaded.content);
    setSource(loaded);
    setFile({ name: loaded.path, contents: loaded.content, lang: languageOf(loaded.path) });
    setGeneration((current) => current + 1);
    setEditing(true);
    setDirty(false);
    setExternalChange(false);
    setStatus("Saved");
  }, []);

  const load = useCallback(async () => {
    setError("");
    try {
      showSource(await fetchSource());
    } catch (reason) {
      setError(reason.message);
      setStatus("Load failed");
    }
  }, [fetchSource, showSource]);

  useEffect(() => { load(); }, [load]);

  // Read again on every workspace change, which includes commits.
  useEffect(() => {
    let cancelled = false;
    api("/api/source-base", {}, { module: moduleId, file: testFile })
      .then((answer) => {
        if (cancelled) return;
        setBase(answer.repository ? answer.base : undefined);
        setIndex(answer.index);
      })
      .catch(() => { if (!cancelled) setBase(undefined); });
    return () => { cancelled = true; };
  }, [moduleId, testFile, workspaceRevision]);

  // Recomputed once typing pauses, not on every key.
  const [changes, setChanges] = useState([]);
  useEffect(() => {
    if (base === undefined) {
      setChanges([]);
      return undefined;
    }
    const timer = setTimeout(() => {
      const name = source?.path;
      setChanges(markStaged(lineChanges(base, text, name), lineChanges(index, text, name)));
    }, 150);
    return () => clearTimeout(timer);
  }, [base, index, text, source?.path]);

  useEffect(() => {
    if (seenWorkspaceRevision.current === workspaceRevision || !source) return;
    let cancelled = false;
    fetchSource()
      .then((loaded) => {
        // Mark the revision seen only once handled, so a rerun cancelled by typing still refetches.
        if (cancelled) return;
        seenWorkspaceRevision.current = workspaceRevision;
        if (loaded.revision === source.revision) return;
        if (loaded.content === draft.current) {
          setSource(loaded);
          setDirty(false);
        } else if (dirty) {
          setExternalChange(true);
        } else {
          showSource(loaded);
        }
      })
      .catch((reason) => {
        if (!cancelled) {
          setError(reason.message);
          setStatus("Load failed");
        }
      });
    return () => { cancelled = true; };
  }, [workspaceRevision, dirty, source, fetchSource, showSource]);

  const persist = useCallback(async (content) => {
    setStatus("Saving…");
    setError("");
    try {
      const saved = await api(
        "/api/source",
        { method: "PUT", body: JSON.stringify({ content, revision: source.revision }) },
        { module: moduleId, file: testFile },
      );
      setSource(saved);
      setDirty(false);
      setExternalChange(false);
      setStatus("Saved");
      if (quitAfterSave.current) {
        quitAfterSave.current = false;
        onQuit();
      }
    } catch (reason) {
      quitAfterSave.current = false;
      setError(reason.message);
      if (reason.status === 409) {
        setStatus("Conflict");
        setExternalChange(true);
      } else {
        setStatus("Save failed");
      }
    } finally {
      setEditing(true);
    }
  }, [source, moduleId, testFile, onQuit]);

  // Saving ends the edit session so Pierre hands back the final file; editing resumes after the PUT.
  const save = useCallback(() => {
    if (!dirty || !editing) return;
    saveRequested.current = true;
    setEditing(false);
  }, [dirty, editing]);

  const onEditChange = useCallback((event) => {
    draft.current = event.file.contents;
    setText(event.file.contents);
    setDirty(event.file.contents !== source?.content);
  }, [source]);

  const onEditComplete = useCallback((event) => {
    if (!saveRequested.current) return "reject";
    saveRequested.current = false;
    setFile(event.file);
    persist(event.file.contents);
    return "accept";
  }, [persist]);

  useEffect(() => {
    const keydown = (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        save();
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [save]);

  useEffect(() => {
    const beforeUnload = (event) => {
      if (!dirty || leaving.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);

  const [picker, setPicker] = useState(null);
  const [lookups, setLookups] = useState(0);
  const ownActions = useRef(undefined);
  const helixActions = actionsRef ?? ownActions;
  const arrival = useRef(arriveAt ?? { target: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, reveal: "center" });
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  // Navigation answers arrive later, so they read the editor and dirty state when they land.
  const current = useRef({});
  current.current = { editor, dirty };

  // Returns an error for the Helix status line when the location cannot be opened.
  const openLocation = useCallback((location) => {
    const target = {
      start: { line: location.line, character: location.character },
      end: { line: location.end_line, character: location.end_character },
    };
    if (!location.module) return `${location.path} is outside the workspace modules`;
    if (location.module === moduleId && (location.file ?? undefined) === testFile) {
      helixActions.current?.jumpTo(target);
      return undefined;
    }
    if (current.current.dirty) return "unsaved changes; save with :w before leaving this file";
    rememberInHistory({ helixSelection: selectionTarget(current.current.editor), helixNewer: true });
    leaving.current = true;
    window.location.assign(routes.code(location.module, {
      file: location.file,
      line: target.start.line,
      character: target.start.character,
      endLine: target.end.line,
      endCharacter: target.end.character,
    }));
    return undefined;
  }, [moduleId, testFile]);

  const navigate = useCallback(async ({ kind, line, character }) => {
    const content = current.current.editor?.getText() ?? "";
    const label = NAVIGATION_LABELS[kind];
    const notify = (text, failed) => helixActions.current?.notify(text, failed);
    notify(`looking up ${label}…`);
    setLookups((count) => count + 1);
    try {
      const { locations } = await api("/api/navigate", {
        method: "POST",
        body: JSON.stringify({ module: moduleId, file: testFile, kind, line, character, content }),
      });
      if (current.current.editor?.getText() !== content) {
        notify("the file changed during the lookup; try again", true);
        return;
      }
      if (locations.length === 0) notify(`no ${label} found`, true);
      else if (locations.length === 1) {
        const failure = openLocation(locations[0]);
        notify(failure ?? "", Boolean(failure));
      } else {
        notify("");
        setPicker({ title: `${label[0].toUpperCase()}${label.slice(1)}`, locations });
      }
    } catch (reason) {
      notify(reason.message, true);
    }
  }, [moduleId, testFile, openLocation]);

  // The language server's hover (`space k`), in a popup at the cursor
  // until the next key or click, as Helix shows it.
  const [hover, setHover] = useState(null);
  const paneRef = useRef(null);
  const showHover = useCallback(async ({ line, character }) => {
    const content = current.current.editor?.getText() ?? "";
    const notify = (text, failed) => helixActions.current?.notify(text, failed);
    // The language server may take a while on the first question after it
    // starts, when it analyses what it needs: said, as gotos say it.
    notify("looking up hover…");
    setLookups((count) => count + 1);
    try {
      const { text } = await api("/api/hover", {
        method: "POST",
        body: JSON.stringify({ module: moduleId, file: testFile, line, character, content }),
      });
      if (!text) {
        notify("no hover for this", true);
        return;
      }
      // At the primary caret, below its line, kept inside the pane.
      const pane = paneRef.current?.getBoundingClientRect();
      const carets = [...(document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll("[data-caret]") ?? [])];
      const caret = carets.at(-1)?.getBoundingClientRect();
      const left = caret && pane ? Math.max(8, Math.min(caret.left - pane.left, pane.width - 520)) : 16;
      const top = caret && pane ? caret.bottom - pane.top + 4 : 16;
      notify("");
      setHover({ text, left, top, below: !pane || top < pane.height * 0.6 });
    } catch (reason) {
      notify(reason.message, true);
    }
  }, [moduleId, testFile]);
  useEffect(() => {
    if (!hover) return undefined;
    const close = () => setHover(null);
    window.addEventListener("keydown", close, true);
    window.addEventListener("pointerdown", close, true);
    return () => {
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("pointerdown", close, true);
    };
  }, [hover]);

  const onHelixCommand = useCallback((command) => {
    // Returns an error for the Helix status line when the command cannot run.
    const leave = (force) => {
      if (dirty && !force) return "unsaved changes; use :q! to discard them or :wq to save first";
      onQuit();
      return undefined;
    };
    if (command.type === "write") {
      if (!dirty) return command.quit ? leave(false) : undefined;
      quitAfterSave.current = Boolean(command.quit);
      save();
    } else if (command.type === "quit") {
      return leave(command.force);
    } else if (command.type === "reload") {
      load();
    } else if (command.type === "toggleChanges") {
      if (base === undefined) return "not in a git repository";
      setShowChanges((current) => !current);
    } else if (command.type === "filePicker" || command.type === "globalSearch") {
      if (!onOpen) return "no files to pick from here";
      setPicker({ kind: command.type });
    } else if (command.type === "hover") {
      showHover(command);
    } else if (command.type === "navigate") {
      navigate(command);
    } else if (command.type === "jumpFile") {
      const state = window.history.state ?? {};
      if (!(command.direction < 0 ? state.helixOlder : state.helixNewer)) return undefined;
      if (dirty) return "unsaved changes; save with :w before leaving this file";
      rememberInHistory({ helixSelection: selectionTarget(current.current.editor) });
      window.history.go(command.direction);
    }
    return undefined;
  }, [dirty, save, load, navigate, base, onQuit, showHover, onOpen]);

  useEffect(() => {
    const actions = helixActions.current;
    if (!editor || !arrival.current) return undefined;
    editor.focus();
    // Pierre places its caret when focused, so select the target on the next frame.
    // Arriving is not a jump within this file, so C-o goes straight back to the previous one.
    const frame = requestAnimationFrame(() => {
      const { target, reveal } = arrival.current;
      arrival.current = undefined;
      actions.jumpTo(target, { record: false, reveal });
      const url = new URL(window.location.href);
      if (!url.searchParams.has("line")) return;
      for (const name of ["line", "character", "endLine", "endCharacter"]) url.searchParams.delete(name);
      rememberInHistory({ helixOlder: true }, url);
    });
    return () => cancelAnimationFrame(frame);
  }, [editor]);

  // Saving's and loading's errors, in the Helix status line.
  useEffect(() => {
    if (error && editor) helixActions.current?.notify(error, true);
  }, [error, editor]);

  // Each stop in its code moves it to the stopped line (one elsewhere is
  // the Files view's to follow).
  useEffect(() => {
    if (currentLine == null || !editor || arrival.current) return;
    const at = { line: currentLine, character: 0 };
    helixActions.current?.jumpTo({ start: at, end: at }, { record: false, reveal: "centerIfHidden" });
  }, [stopped, editor]);

  // A page restored from the back-forward cache is not leaving anymore.
  useEffect(() => {
    const pageshow = (event) => {
      if (event.persisted) leaving.current = false;
    };
    window.addEventListener("pageshow", pageshow);
    return () => window.removeEventListener("pageshow", pageshow);
  }, []);

  if (!source && error) return <div className="files-editor"><p className="empty-copy">{error}</p></div>;
  if (!source) return <div className="files-editor"><p className="empty-copy">Reading…</p></div>;

  return (
    <div className="files-editor" ref={paneRef}>
      {externalChange && (
        <div className="conflict-banner">
          This file changed outside this editor.
          <button type="button" onClick={load}>Discard local edits and reload</button>
        </div>
      )}
      <PierreEditor
        file={file}
        editing={editing}
        editStateKey={`source:${moduleId}:${testFile ?? ""}:${generation}`}
        onEditChange={onEditChange}
        onEditComplete={onEditComplete}
        onEditor={setEditor}
        helixEnabled
        fileHeader={false}
        onCommand={onHelixCommand}
        actionsRef={helixActions}
        changes={changes}
        showChanges={showChanges}
        statusExtra={<LanguageServer moduleId={moduleId} testFile={testFile} lookups={lookups} />}
        breakpointLines={breakpointLines}
        currentLine={currentLine}
        onLineNumberClick={testFile ? undefined : (line) => debug.toggleBreakpoint(lineKey(line))}
      />
      {hover && (
        <div className="helix-hover" style={hover.below ? { left: hover.left, top: hover.top } : { left: hover.left, bottom: `calc(100% - ${hover.top - 28}px)` }}>
          <Markdown>{hover.text}</Markdown>
        </div>
      )}
      {picker?.kind === "filePicker" && (
        <LocationPicker
          title="Files"
          locations={files.map((file) => ({ path: file.path, line: 0, character: 0, preview: file.module ?? "" }))}
          openable={() => true}
          label={(location) => location.path}
          onPick={(location) => {
            setPicker(null);
            onOpen(location);
          }}
          onClose={() => setPicker(null)}
        />
      )}
      {picker?.kind === "globalSearch" && (
        <LocationPicker
          title="Search the workspace"
          search={searchFiles}
          openable={() => true}
          onPick={(location) => {
            setPicker(null);
            onOpen(location);
          }}
          onClose={() => setPicker(null)}
        />
      )}
      {picker?.locations && (
        <LocationPicker
          title={picker.title}
          locations={picker.locations}
          onPick={(location) => {
            const failure = openLocation(location);
            if (failure) helixActions.current?.notify(failure, true);
            else setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}
