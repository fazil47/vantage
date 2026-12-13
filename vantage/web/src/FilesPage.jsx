// The workspace's files, browsed as yazi browses them: three columns, the
// folder above the current one, the current folder, and a preview of what
// is selected (a folder's entries, or a file's text). `j`/`k` (or the
// arrows) move, `l` goes into a folder, `h` up out of it, `gg`/`G` to the
// first and last entry. Enter (or `l`) on a file edits it: the parent
// column goes, the folder moves left, and the editor (see Editor) takes the
// other two thirds, until its `:q`. Where it is stays in the address, so
// going back finds it as it was; a link names a module (`module`, opening
// its file) or a file (`file`), and a place in it (`line`, from 0), and
// opens it in the editor. While the debugger is stopped, it goes to the file
// where control is, its line marked in the preview or the editor.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, routes } from "./api.js";
import DebugBar from "./DebugBar.jsx";
import Editor, { arrivalTarget } from "./Editor.jsx";
import { Values } from "./DebugSidebar.jsx";
import { shortFunction, useBreakpointHit, useDebugger } from "./useDebugger.js";
import ViewSwitch from "./ViewSwitch.jsx";

// The most lines of a file the preview shows.
const PREVIEW_LINES = 5000;

// The workspace file (as `files` names it, from the root) that is the
// absolute `path`: the longest one it ends with.
export function workspacePath(files, path) {
  if (!path) return null;
  let found = null;
  for (const file of files) {
    if (path.endsWith(`/${file.path}`) && file.path.length > (found?.length ?? 0)) found = file.path;
  }
  return found;
}

// The folders and files under each folder, from the files' paths: by the
// folder's path ("" for the root), folders first, each sorted by name.
export function folderTree(files) {
  const entries = new Map([["", new Map()]]);
  for (const file of files) {
    const parts = file.path.split("/");
    let folder = "";
    parts.forEach((part, index) => {
      const path = folder ? `${folder}/${part}` : part;
      const last = index === parts.length - 1;
      if (!entries.has(folder)) entries.set(folder, new Map());
      if (!entries.get(folder).has(part)) {
        entries.get(folder).set(part, last ? { name: part, path, kind: "file", module: file.module } : { name: part, path, kind: "folder" });
      }
      if (!last && !entries.has(path)) entries.set(path, new Map());
      folder = path;
    });
  }
  const sorted = new Map();
  for (const [folder, children] of entries) {
    sorted.set(folder, [...children.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "folder" ? -1 : 1)));
  }
  return sorted;
}

// Whether `name` holds `query`, smart-case as yazi and Helix match: ignoring
// case unless the query has a capital.
export function matches(name, query) {
  if (!query) return true;
  return /[A-Z]/.test(query) ? name.includes(query) : name.toLowerCase().includes(query.toLowerCase());
}

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function place() {
  const params = new URLSearchParams(window.location.search);
  return { folder: params.get("dir") ?? "", selected: params.get("sel") };
}

// The file a link names: `file` itself, else the file of `module`, or of
// the nearest module around it that has one (an inline module's).
export function linkedPath(files, module, file) {
  if (file) return file;
  for (let id = module; id; id = id.includes("::") ? id.slice(0, id.lastIndexOf("::")) : "") {
    const found = files.find((entry) => entry.module === id);
    if (found) return found.path;
  }
  return null;
}

function Column({ entries, selected, className, onPick }) {
  const list = useRef(null);
  useEffect(() => {
    list.current?.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }, [selected, entries]);
  return (
    <ul className={`files-column ${className}`} ref={list}>
      {entries.map((entry) => (
        <li key={entry.path} className={`${entry.kind}${entry.path === selected ? " selected" : ""}`}>
          <button type="button" onClick={() => onPick?.(entry)} tabIndex={-1}>
            <span className="files-name">{entry.name}{entry.kind === "folder" ? "/" : ""}</span>
          </button>
        </li>
      ))}
      {entries.length === 0 && <li className="files-empty">empty</li>}
    </ul>
  );
}

export default function FilesPage({ folder: workspaceFolder, workspaceRevision }) {
  const debug = useDebugger();
  const [files, setFiles] = useState(null);
  const [error, setError] = useState("");
  const [{ folder, selected: chosen }, setPlace] = useState(place);
  useEffect(() => {
    api("/api/files").then(setFiles, (reason) => setError(reason.message));
  }, [workspaceRevision]);
  const tree = useMemo(() => folderTree(files?.files ?? []), [files]);
  // yazi's filter (`f`): the folder's entries whose names hold it, until
  // cleared or another folder is opened; and its input line, open while
  // typing a filter or a find (`/`, then `n`/`N` for the next and previous).
  const [filter, setFilter] = useState("");
  const [input, setInput] = useState(null);
  const [found, setFound] = useState("");
  useEffect(() => setFilter(""), [folder]);
  const entries = (tree.get(folder) ?? []).filter((entry) => matches(entry.name, filter));
  const selected = entries.some((entry) => entry.path === chosen) ? chosen : entries[0]?.path ?? null;
  const current = entries.find((entry) => entry.path === selected);

  // Editing the selected file, and where the editor opens in it; its
  // unsaved edits, which keep it on the file; its Helix actions.
  const params = useRef(new URLSearchParams(window.location.search));
  const linked = params.current.has("module") || params.current.has("file");
  const [editing, setEditing] = useState(() => linked || params.current.get("edit") === "1");
  const [arrival, setArrival] = useState(() => (linked || params.current.get("edit") === "1" ? arrivalTarget() : undefined));
  const [dirty, setDirty] = useState(false);
  const editorActions = useRef(undefined);
  const edit = (entry, at = undefined) => {
    setPlace({ folder: parentOf(entry.path), selected: entry.path });
    setArrival(at);
    setEditing(true);
  };
  const quit = useCallback(() => setEditing(false), []);
  // Another file, while editing: not over unsaved edits.
  const busy = () => {
    if (!editing || !dirty) return false;
    editorActions.current?.notify("unsaved changes; save with :w before leaving this file", true);
    return true;
  };

  // A breakpoint hit shows it in the debugger view, unless that would lose
  // unsaved edits.
  useBreakpointHit(debug.state, () => {
    if (editing && dirty) return;
    window.location.assign(routes.graph({ view: "debugger" }));
  });

  // A link's file, once the files are known.
  useEffect(() => {
    if (!files || !linked) return;
    const path = linkedPath(files.files, params.current.get("module"), params.current.get("file"));
    const url = new URL(window.location.href);
    for (const name of ["module", "file"]) url.searchParams.delete(name);
    window.history.replaceState(window.history.state, "", url);
    if (path) setPlace({ folder: parentOf(path), selected: path });
    else setEditing(false);
  }, [files]);

  // Where control is, while stopped; each new stop goes there (a link's
  // place first, if it named one), and the editor to its line.
  const stop = debug.state.status === "stopped" ? debug.state.stop : null;
  const here = stop?.frames?.[0];
  const herePath = useMemo(() => workspacePath(files?.files ?? [], here?.file), [files, here?.file]);
  const followed = useRef(linked ? "link" : null);
  useEffect(() => {
    if (!herePath || followed.current === stop) return;
    const first = followed.current === "link";
    followed.current = stop;
    if (first || (editing && dirty && herePath !== selected)) return;
    const at = { line: here.line - 1, character: 0 };
    setPlace({ folder: parentOf(herePath), selected: herePath });
    if (herePath !== selected) setArrival({ target: { start: at, end: at }, reveal: "center" });
  }, [herePath, stop]);
  const hereLine = current?.path === herePath ? here?.line : null;

  // Where it is, kept in the address without a new history entry.
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("dir", folder);
    if (selected) url.searchParams.set("sel", selected);
    else url.searchParams.delete("sel");
    if (editing) url.searchParams.set("edit", "1");
    else url.searchParams.delete("edit");
    window.history.replaceState(window.history.state, "", url);
  }, [folder, selected, editing]);

  // The preview of a file: its first lines, read again after editing it.
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (current?.kind !== "file" || editing) {
      setPreview(null);
      return undefined;
    }
    let live = true;
    setPreview({ path: current.path, loading: true });
    api("/api/source", {}, { module: "*", file: current.path })
      .then((source) => live && setPreview({ path: current.path, lines: source.content.split("\n").slice(0, PREVIEW_LINES) }))
      .catch((reason) => live && setPreview({ path: current.path, error: reason.message }));
    return () => {
      live = false;
    };
  }, [current?.path, current?.kind, editing]);

  // Its line, in view.
  const previewRef = useRef(null);
  useEffect(() => {
    previewRef.current?.querySelector(".files-here")?.scrollIntoView({ block: "center" });
  }, [hereLine, preview]);

  const open = (entry) => {
    if (!entry) return;
    if (entry.kind === "folder") {
      setPlace({ folder: entry.path, selected: null });
      return;
    }
    const at = entry.path === herePath ? { line: here.line - 1, character: 0 } : null;
    edit(entry, at ? { target: { start: at, end: at }, reveal: "center" } : undefined);
  };
  const select = (path) => setPlace({ folder, selected: path });
  // A file at a place in it, from the editor's pickers (space f, space /).
  const openAt = (location) => {
    if (busy()) return;
    const at = { line: location.line ?? 0, character: location.character ?? 0 };
    const arrival = { target: { start: at, end: at }, reveal: "center" };
    if (editingFile?.path === location.path) editorActions.current?.jumpTo(arrival.target, { reveal: "center" });
    else edit({ path: location.path, kind: "file" }, arrival);
  };
  const up = () => {
    if (!folder) return;
    setPlace({ folder: parentOf(folder), selected: folder });
  };

  // yazi's keys, while not editing.
  const pending = useRef("");
  useEffect(() => {
    if (editing) return undefined;
    const pressed = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const at = entries.findIndex((entry) => entry.path === selected);
      // The next entry (or previous, `step` -1) from `from` whose name holds
      // `query`, round the folder.
      const seek = (query, from, step) => {
        for (let offset = 0; offset < entries.length; offset += 1) {
          const entry = entries[(((from + step * offset) % entries.length) + entries.length) % entries.length];
          if (matches(entry.name, query)) return entry;
        }
        return null;
      };
      if (input) {
        event.preventDefault();
        const key = event.key;
        const change = (text) => {
          setInput({ ...input, text });
          if (input.kind === "filter") setFilter(text);
          else {
            setFound(text);
            const entry = text && seek(text, Math.max(at, 0), 1);
            if (entry) select(entry.path);
          }
        };
        if (key === "Escape") {
          if (input.kind === "filter") setFilter(input.before);
          setInput(null);
        } else if (key === "Enter") setInput(null);
        else if (key === "Backspace") change(input.text.slice(0, -1));
        else if (key.length === 1) change(input.text + key);
        return;
      }
      const move = (to) => {
        event.preventDefault();
        const entry = entries[Math.max(0, Math.min(entries.length - 1, to))];
        if (entry) select(entry.path);
      };
      const key = event.key;
      if (key === "g") {
        if (pending.current === "g") {
          pending.current = "";
          move(0);
        } else pending.current = "g";
        return;
      }
      pending.current = "";
      if (key === "f") {
        event.preventDefault();
        setInput({ kind: "filter", text: filter, before: filter });
        return;
      }
      if (key === "/") {
        event.preventDefault();
        setInput({ kind: "find", text: "" });
        return;
      }
      if ((key === "n" || key === "N") && found) {
        event.preventDefault();
        const entry = seek(found, at + (key === "n" ? 1 : -1), key === "n" ? 1 : -1);
        if (entry) select(entry.path);
        return;
      }
      if (key === "Escape" && filter) {
        event.preventDefault();
        setFilter("");
        return;
      }
      if (key === "j" || key === "ArrowDown") move(at + 1);
      else if (key === "k" || key === "ArrowUp") move(at - 1);
      else if (key === "G") move(entries.length - 1);
      else if (key === "l" || key === "ArrowRight" || key === "Enter") {
        event.preventDefault();
        open(current);
      } else if (key === "h" || key === "ArrowLeft") {
        event.preventDefault();
        up();
      }
    };
    window.addEventListener("keydown", pressed);
    return () => window.removeEventListener("keydown", pressed);
  });

  // At the root, what is next to the workspace on disk, out of reach.
  const outside = (files?.beside ?? []).map((entry) => ({
    name: entry.name, path: `../${entry.name}`, kind: entry.folder ? "folder" : "file",
  }));
  const parent = folder ? tree.get(parentOf(folder)) ?? [] : outside;
  const editingFile = editing && current?.kind === "file" ? current : null;
  // The folder's share of the width while editing, dragged at its edge.
  const [left, setLeft] = useState(0.25);
  const columnsRef = useRef(null);
  const resize = (event) => {
    event.preventDefault();
    const width = columnsRef.current.getBoundingClientRect().width;
    const from = left;
    const x = event.clientX;
    const move = (next) => setLeft(Math.max(0.12, Math.min(0.6, from + (next.clientX - x) / width)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const editedModule = editingFile?.module;
  return (
    <main className="files-page">
      <header className="topbar graph-toolbar">
        <a className="brand" href={routes.graph()}>{workspaceFolder}</a>
        <ViewSwitch current="files" debugging={debug.state.status !== "idle"} />
        <span className="files-path">{folder ? `${workspaceFolder}/${folder}` : workspaceFolder}</span>
      </header>
      {error && <div className="warning-strip">{error}</div>}
      {!files && !error && <p className="empty-copy files-loading">Listing files…</p>}
      {files && (
        <div ref={columnsRef} className={editingFile ? "files-columns editing" : "files-columns"}
          style={editingFile ? { gridTemplateColumns: `minmax(0, ${left}fr) 5px minmax(0, ${1 - left}fr)` } : undefined}>
          {!editingFile && (folder ? (
            <Column entries={parent} selected={folder} className="parent" onPick={(entry) => (entry.kind === "folder" ? setPlace({ folder: entry.path, selected: null }) : null)} />
          ) : (
            <Column entries={parent} selected={`../${files.name}`} className="parent outside" />
          ))}
          <Column entries={entries} selected={selected} className="current" onPick={(entry) => {
            if (busy()) return;
            if (entry.kind === "folder") setPlace({ folder: entry.path, selected: null });
            else if (editingFile || entry.path === selected) open(entry);
            else select(entry.path);
          }} />
          {editingFile && <div className="files-splitter" onPointerDown={resize} role="separator" aria-orientation="vertical" aria-label="Resize the folder" />}
          {editingFile ? (
            <Editor
              key={editingFile.path}
              debug={debug}
              moduleId={editedModule ?? "*"}
              testFile={editedModule ? undefined : editingFile.path}
              workspaceRevision={workspaceRevision}
              arrival={arrival}
              onQuit={quit}
              onDirty={setDirty}
              actionsRef={editorActions}
              files={files.files}
              onOpen={openAt}
            />
          ) : (
            <div className="files-preview" ref={previewRef}>
              {current?.kind === "folder" && <Column entries={tree.get(current.path) ?? []} selected={null} className="preview" />}
              {current?.kind === "file" && preview?.path === current.path && (
                preview.error ? <p className="empty-copy">{preview.error}</p>
                  : preview.loading ? <p className="empty-copy">Reading…</p>
                    : (
                      <pre className="files-text">
                        {preview.lines.map((line, index) => (
                          <span key={index} className={index + 1 === hereLine ? "files-here" : undefined}><span className="files-line">{index + 1}</span>{line}{"\n"}</span>
                        ))}
                      </pre>
                    )
              )}
            </div>
          )}
        </div>
      )}
      {!editingFile && (input || filter) && (
        <div className="files-input" role="status">
          {input
            ? <>{input.kind === "filter" ? "Filter:" : "Find:"} <code>{input.text}<span className="helix-prompt-cursor" /></code></>
            : <>Filtered by <code>{filter}</code> <span className="files-input-hint">f to change, Esc to clear</span></>}
        </div>
      )}
      <DebugBar
        debug={debug}
        lines={Boolean(editingFile)}
        drawer={editingFile && stop ? (
          <>
            <h3>{stop.stack?.[0] ? shortFunction(stop.stack[0].function, stop.stack[0].module) : "Variables"}</h3>
            <Values values={stop.values} onMemory={() => {}} empty="No variables here." />
          </>
        ) : null}
        onSelectModule={(id, frame) => {
          // Where control is: its file, at its line.
          const path = (frame?.file && workspacePath(files?.files ?? [], frame.file)) || linkedPath(files?.files ?? [], id, null);
          if (!path || busy()) return;
          const at = frame?.line ? { line: frame.line - 1, character: 0 } : null;
          if (editingFile?.path === path && at) editorActions.current?.jumpTo({ start: at, end: at }, { reveal: "center" });
          else edit({ path, kind: "file" }, at ? { target: { start: at, end: at }, reveal: "center" } : undefined);
        }}
      />
    </main>
  );
}
