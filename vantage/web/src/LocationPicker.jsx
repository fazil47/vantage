import { useEffect, useMemo, useRef, useState } from "react";

// Helix-style picker: type to filter, arrows or C-n/C-p to move, Enter to
// open, Esc to close. Keys never reach the editor while open. Its entries are
// `locations` filtered by what is typed, or with `search` (a query to a
// promise of them, as Helix's global search), what that finds as it is
// typed. `openable` says which can be opened (by default, those in a
// module), `label` how each reads.
const SEARCH_WAIT = 150;
const placeOf = (location) => `${location.path}:${location.line + 1}`;

export default function LocationPicker({ title, locations = [], search, onPick, onClose, openable = (location) => Boolean(location.module), label = placeOf }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState(null);
  const [index, setIndex] = useState(() => Math.max(0, locations.findIndex(openable)));
  const list = useRef(null);
  useEffect(() => {
    if (!search) return undefined;
    let live = true;
    const timer = setTimeout(() => {
      search(query).then((results) => live && setFound(results), () => live && setFound([]));
    }, SEARCH_WAIT);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [search, query]);
  const all = search ? found ?? [] : locations;
  const visible = useMemo(() => {
    if (search) return all;
    const needle = query.toLowerCase();
    return all.filter((location) => `${label(location)} ${location.preview ?? ""}`.toLowerCase().includes(needle));
  }, [all, query, search, label]);

  useEffect(() => {
    const keydown = (event) => {
      if (event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();
      const key = event.key;
      // Moves to the next location that can be opened, skipping ones outside the workspace.
      const step = (direction) => setIndex((current) => {
        for (let offset = 1; offset <= visible.length; offset += 1) {
          const next = (((current + direction * offset) % visible.length) + visible.length) % visible.length;
          if (openable(visible[next])) return next;
        }
        return current;
      });
      if (key === "Escape" || (event.ctrlKey && key === "c")) onClose();
      else if (key === "Enter") {
        if (visible[index] && openable(visible[index])) onPick(visible[index]);
      } else if (key === "ArrowDown" || (event.ctrlKey && key === "n") || (key === "Tab" && !event.shiftKey)) {
        step(1);
      } else if (key === "ArrowUp" || (event.ctrlKey && key === "p") || (key === "Tab" && event.shiftKey)) {
        step(-1);
      } else if (key === "Backspace") {
        setQuery((current) => current.slice(0, -1));
        setIndex(0);
      } else if (key.length === 1 && !event.ctrlKey && !event.altKey) {
        setQuery((current) => current + key);
        setIndex(0);
      }
    };
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [visible, index, onPick, onClose, openable]);

  useEffect(() => {
    list.current?.children[index]?.scrollIntoView({ block: "nearest" });
  }, [index]);

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="modal picker" role="dialog" aria-modal="true" aria-label={title} onMouseDown={(event) => event.stopPropagation()}>
        <header className="picker-header">
          <h2>{title}</h2>
          <span className="picker-query">{query}<span className="helix-prompt-cursor" /></span>
          <span className="picker-count">{search ? (query ? `${visible.length}${visible.length >= 1000 ? "+" : ""} found` : "type to search") : `${visible.length}/${all.length}`}</span>
        </header>
        <ul ref={list} className="picker-list">
          {visible.map((location, position) => (
            <li key={`${location.path}:${location.line}:${location.character}`}>
              <button
                type="button"
                className={position === index ? "selected" : ""}
                disabled={!openable(location)}
                title={openable(location) ? undefined : "Outside the workspace modules"}
                onClick={() => onPick(location)}
              >
                <code>{label(location)}</code>
                <span>{location.preview}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
