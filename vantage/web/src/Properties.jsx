import { useState } from "react";

import { api, routes, WORKSPACE } from "./api.js";
import DebugSidebar, { FunctionBreakpoints } from "./DebugSidebar.jsx";
import Markdown from "./Markdown.jsx";
import { suggestedFilename } from "./names.js";

const PLACEHOLDER = "Alternative rendering model";

// A new note about `subject`: a module, or a crate or package as a whole.
function NewNoteDialog({ subject, onClose }) {
  const [title, setTitle] = useState("");
  const [filename, setFilename] = useState("");
  const [filenameEdited, setFilenameEdited] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function create(event) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const document = await api(
        "/api/notes",
        {
          method: "POST",
          body: JSON.stringify({ module: subject, title, filename }),
        },
      );
      window.location.assign(routes.note(subject, document.filename));
    } catch (reason) {
      setError(reason.message);
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-note-title"
        onMouseDown={(event) => event.stopPropagation()}
        // Escape closes the dialog only, not the sidebar it was opened from.
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          onClose();
        }}
      >
        <h2 id="new-note-title">New note</h2>
        <form onSubmit={create}>
          <label>
            Title
            <input
              autoFocus
              value={title}
              onChange={(event) => {
                const next = event.target.value;
                setTitle(next);
                if (!filenameEdited) setFilename(suggestedFilename(next));
              }}
              placeholder={PLACEHOLDER}
            />
          </label>
          <label>
            Filename
            <span className="filename-field">
              <input
                value={filename}
                onChange={(event) => {
                  setFilenameEdited(true);
                  setFilename(event.target.value.replace(/\.md$/i, ""));
                }}
                placeholder={suggestedFilename(PLACEHOLDER)}
              />
              <span>.md</span>
            </span>
          </label>
          {error && <p className="form-error">{error}</p>}
          <footer className="modal-actions">
            <button type="button" onClick={onClose}>Cancel</button>
            <button className="primary" type="submit" disabled={saving || !title.trim() || !filename.trim()}>
              {saving ? "Creating…" : "Create note"}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}

// The files of `modules`: each one's own file and its test files, as an
// explorer's tree of folders, each file opening in the source view.
function fileTree(modules) {
  const root = { folders: new Map(), files: new Map() };
  for (const module of modules) {
    const files = module.tests.map((test) => test.file).filter(Boolean)
      .map((file) => [file, routes.code(module.id, { file })]);
    if (module.path) files.unshift([module.path, routes.code(module.id)]);
    for (const [path, href] of files) {
      const parts = path.split("/");
      let folder = root;
      for (const name of parts.slice(0, -1)) {
        if (!folder.folders.has(name)) folder.folders.set(name, { folders: new Map(), files: new Map() });
        folder = folder.folders.get(name);
      }
      folder.files.set(parts.at(-1), href);
    }
  }
  return root;
}

const byName = ([left], [right]) => left.localeCompare(right);

// A folder's folders, then its files, each by name. A folder holding nothing
// but one folder shows as one row with it, like `vantage/src/`.
function FileTree({ folder }) {
  return (
    <ul className="file-tree">
      {[...folder.folders].sort(byName).map(([name, inner]) => {
        while (inner.files.size === 0 && inner.folders.size === 1) {
          const [[only, next]] = inner.folders;
          name = `${name}/${only}`;
          inner = next;
        }
        return (
          <li key={name}>
            <details open>
              <summary>{name}/</summary>
              <FileTree folder={inner} />
            </details>
          </li>
        );
      })}
      {[...folder.files].sort(byName).map(([name, href]) => (
        <li key={name}><a className="file-link" href={href}>{name}</a></li>
      ))}
    </ul>
  );
}

function Files({ modules }) {
  const tree = fileTree(modules);
  return (
    <Section title="Files">
      {tree.folders.size + tree.files.size > 0
        ? <FileTree folder={tree} />
        : <p className="empty-copy">No files of its own.</p>}
    </Section>
  );
}

function Section({ title, action, children }) {
  return (
    <section className="properties-section">
      <div className="section-heading-row">
        <h3>{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

// Rough notes about `subject`, kept outside the repository (see the README).
function Notes({ subject, notes }) {
  const [creating, setCreating] = useState(false);
  const list = notes[subject] ?? [];
  return (
    <Section title="Notes" action={<button className="primary" type="button" onClick={() => setCreating(true)}>New note</button>}>
      {list.length > 0 ? (
        <ul className="document-list">
          {list.map((note) => (
            <li key={note.filename}>
              <a href={routes.note(subject, note.filename)}>
                <span>{note.title}</span>
                <code>{note.filename}</code>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty-copy">No notes yet.</p>
      )}
      {creating && <NewNoteDialog subject={subject} onClose={() => setCreating(false)} />}
    </Section>
  );
}

// The workspace as a whole: its own notes, about no one module.
function WorkspaceProperties({ folder, notes }) {
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">Workspace</div>
        <h2>{folder}</h2>
      </header>
      <Notes subject={WORKSPACE} notes={notes} />
    </>
  );
}

// A crate or package as a whole: its modules' files and its own notes, and
// for a Rust program, a way to debug it.
function GroupProperties({ name, workspace, notes, debug }) {
  const members = workspace.modules.filter((module) => module.crate_name === name);
  const program = workspace.programs?.includes(name);
  // This crate's program being debugged now.
  const { status, target } = debug.state;
  const debugging = target === name && ["building", "running", "stopped"].includes(status);
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{members[0]?.language === "rust" ? "Crate" : "Package"}</div>
        <h2>{name}</h2>
        {program && (
          <div className="debug-actions">
            {debugging ? (
              <>
                <span className="debug-running">● {debug.state.status === "building" ? "Building…" : "Debugging"}</span>
                <button type="button" onClick={() => debug.debugProgram(name)} title="Build it again and start from the beginning">Restart</button>
                <button type="button" onClick={debug.stop}>Stop</button>
              </>
            ) : (
              <button type="button" className="primary" onClick={() => debug.debugProgram(name)}>Debug program</button>
            )}
          </div>
        )}
      </header>
      <Files modules={members} />
      <Notes subject={name} notes={notes} />
    </>
  );
}

// A place in a module's code, opening its source page there: in the module's
// own file, or in `file` (a JavaScript test file). Lines count from 1. An
// inline module has no page of its own, so its places are not links.
function CodeLink({ module, file, line, children }) {
  if (!module.path && !file) return <span className="code-link">{children}</span>;
  return <a className="code-link" href={routes.code(module.id, { file, line: line - 1 })}>{children}</a>;
}

// What a module makes visible outside itself, as declared.
function Interface({ module }) {
  return (
    <Section title="Interface">
      {module.items.length > 0 ? (
        <ul className="code-list">
          {module.items.map((item) => (
            <li key={`${item.kind} ${item.name} ${item.line}`}>
              <CodeLink module={module} line={item.line}><code>{item.visibility} {item.kind} {item.name}</code></CodeLink>
              {item.summary && <span>{item.summary}</span>}
            </li>
          ))}
        </ul>
      ) : <p className="empty-copy">Nothing visible outside it.</p>}
    </Section>
  );
}

// A module's tests, property tests and those replaying a Quint model marked;
// a Rust test can be debugged.
function Tests({ module, debug }) {
  return (
    <Section title="Tests">
      {module.tests.length > 0 ? (
        <ul className="code-list">
          {module.tests.map((test) => (
            <li key={`${test.file ?? ""} ${test.name} ${test.line}`}>
              <CodeLink module={module} file={test.file ?? undefined} line={test.line}>
                <code>{test.name}</code>
                {test.property && <span className="tag">property</span>}
                {test.model && <span className="tag" title={`Replays ${test.model}`}>Quint model</span>}
              </CodeLink>
              {test.summary && <span>{test.summary}</span>}
              {module.language === "rust" && (
                <button type="button" className="debug-link" onClick={() => debug.debugTest(module.id, test.name)}>Debug</button>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="empty-copy">No tests.</p>}
    </Section>
  );
}

// A module: its documentation, interface and tests, its and its submodules'
// files, and its notes.
function ModuleProperties({ module, workspace, notes, debug }) {
  const breaks = debug.state.breakpoints.has(module.id);
  const members = workspace.modules.filter((other) => other.id === module.id || other.id.startsWith(`${module.id}::`));
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{module.path ? "Module" : "Inline module"}</div>
        <h2>{module.id}</h2>
        {module.language === "rust" && (
          <div className="debug-actions">
            <button type="button" className={breaks ? "toggle active" : "toggle"} aria-pressed={breaks} onClick={() => debug.toggleBreakpoint(module.id)}
              title="Stop the debugger whenever control enters this module from another">
              {breaks ? "● Breaks on entry" : "Break on entry"}
            </button>
          </div>
        )}
      </header>
      <Section title="Documentation">
        {module.docs
          ? <Markdown module={module.id}>{module.docs}</Markdown>
          : <p className="empty-copy">No module documentation.</p>}
      </Section>
      <Interface module={module} />
      <FunctionBreakpoints module={module} debug={debug} />
      <Tests module={module} debug={debug} />
      <Files modules={members} />
      <Notes subject={module.id} notes={notes} />
    </>
  );
}

// The sidebar showing what is focused: the workspace as a whole (`whole`, named
// by its `folder`), a module of the workspace (`moduleId`), or a crate or
// package (`group`, by name). While the debugger runs, a module shows only
// what debugging needs.
export default function Properties({ whole, folder, moduleId, group, workspace, notes, debug, onClose }) {
  const module = workspace.modules.find((candidate) => candidate.id === moduleId);
  if (!whole && !module && !group) return null;
  return (
    <aside className="properties" aria-label="Properties">
      <button className="properties-close" type="button" aria-label="Close" onClick={onClose}>×</button>
      {whole
        ? <WorkspaceProperties folder={folder} notes={notes} />
        : group
          ? <GroupProperties key={group} name={group} workspace={workspace} notes={notes} debug={debug} />
          : debug.state.status !== "idle"
            ? <DebugSidebar key={module.id} module={module} workspace={workspace} debug={debug} />
            : <ModuleProperties key={module.id} module={module} workspace={workspace} notes={notes} debug={debug} />}
    </aside>
  );
}
