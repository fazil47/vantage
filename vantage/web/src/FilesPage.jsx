// The workspace's files, browsed as yazi browses them: three columns, the
// folder above the current one, the current folder, and a preview of what
// is selected (a folder's entries, or a file's text). `j`/`k` (or the
// arrows) move, `l` goes into a folder, `h` up out of it, `gg`/`G` to the
// first and last entry; Enter (or `l`) on a file opens it in the editor,
// whose `:q` comes back here. Where it is stays in the address, so going
// back finds it as it was.
import { useEffect, useMemo, useRef, useState } from "react";

import { api, routes } from "./api.js";
import { useDebugger } from "./useDebugger.js";
import ViewSwitch from "./ViewSwitch.jsx";

// The most lines of a file the preview shows.
const PREVIEW_LINES = 400;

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

const parentOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

function place() {
  const params = new URLSearchParams(window.location.search);
  return { folder: params.get("dir") ?? "", selected: params.get("sel") };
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
            {entry.module && <span className="files-module">{entry.module}</span>}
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
  const entries = tree.get(folder) ?? [];
  const selected = entries.some((entry) => entry.path === chosen) ? chosen : entries[0]?.path ?? null;
  const current = entries.find((entry) => entry.path === selected);

  // Where it is, kept in the address without a new history entry.
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("dir", folder);
    if (selected) url.searchParams.set("sel", selected);
    else url.searchParams.delete("sel");
    window.history.replaceState(window.history.state, "", url);
  }, [folder, selected]);

  // The preview of a file: its first lines.
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    if (current?.kind !== "file") {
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
  }, [current?.path, current?.kind]);

  const open = (entry) => {
    if (!entry) return;
    if (entry.kind === "folder") {
      setPlace({ folder: entry.path, selected: null });
      return;
    }
    // Back here on `:q`, as it is now.
    const back = `${window.location.pathname}${window.location.search}`;
    window.location.assign(entry.module
      ? routes.code(entry.module, { back })
      : routes.code("*", { file: entry.path, back }));
  };
  const select = (path) => setPlace({ folder, selected: path });
  const up = () => {
    if (!folder) return;
    setPlace({ folder: parentOf(folder), selected: folder });
  };

  // yazi's keys.
  const pending = useRef("");
  useEffect(() => {
    const pressed = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const at = entries.findIndex((entry) => entry.path === selected);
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
        <div className="files-columns">
          {folder ? (
            <Column entries={parent} selected={folder} className="parent" onPick={(entry) => (entry.kind === "folder" ? setPlace({ folder: entry.path, selected: null }) : null)} />
          ) : (
            <Column entries={parent} selected={`../${files.name}`} className="parent outside" />
          )}
          <Column entries={entries} selected={selected} className="current" onPick={(entry) => (entry.path === selected ? open(entry) : select(entry.path))} />
          <div className="files-preview">
            {current?.kind === "folder" && <Column entries={tree.get(current.path) ?? []} selected={null} className="preview" />}
            {current?.kind === "file" && preview?.path === current.path && (
              preview.error ? <p className="empty-copy">{preview.error}</p>
                : preview.loading ? <p className="empty-copy">Reading…</p>
                  : (
                    <pre className="files-text">
                      {preview.lines.map((line, index) => (
                        <span key={index}><span className="files-line">{index + 1}</span>{line}{"\n"}</span>
                      ))}
                    </pre>
                  )
            )}
          </div>
        </div>
      )}
    </main>
  );
}
