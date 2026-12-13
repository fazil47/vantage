// The views of the workspace, in the top bar: the module graph, the
// function view (see FunctionView), and the files (see FilesPage). A view
// on the same page switches in place (`onSelect`); the others are links.
import { routes } from "./api.js";

export default function ViewSwitch({ current, onSelect }) {
  const views = [
    ["modules", "Modules", routes.graph({ view: "modules" })],
    ["function", "Function", routes.graph({ view: "function" })],
    ["files", "Files", routes.files()],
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
