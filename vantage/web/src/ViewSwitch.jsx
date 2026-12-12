// The views of the workspace, in the top bar: the module graph, the files
// (see FilesPage), and, while a program is being debugged, the debugger
// view. A view on the same page switches in place (`onSelect`); the others
// are links.
import { routes } from "./api.js";

export default function ViewSwitch({ current, debugging, onSelect }) {
  const views = [
    ["modules", "Modules", routes.graph({ view: "modules" })],
    ["files", "Files", routes.files()],
    ...(debugging ? [["debugger", "Debugger", routes.graph({ view: "debugger" })]] : []),
  ];
  return (
    <nav className="view-switch" aria-label="Views">
      {views.map(([view, label, href]) => (
        <a
          key={view}
          href={href}
          className={view === current ? "active" : ""}
          aria-current={view === current ? "page" : undefined}
          onClick={(event) => {
            if (!onSelect || view === "files" || current === "files") return;
            event.preventDefault();
            onSelect(view);
          }}
        >
          {label}
        </a>
      ))}
    </nav>
  );
}
