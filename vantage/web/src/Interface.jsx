import { routes } from "./api.js";

// A place in a module's code, opening its source page there: in the module's
// own file, or in `file` (a JavaScript test file). Lines count from 1. An
// inline module has no page of its own, so its places are not links.
export function CodeLink({ module, file, line, children }) {
  if (!module.path && !file) return <span className="code-link">{children}</span>;
  return <a className="code-link" href={routes.code(module.id, { file, line: line - 1 })}>{children}</a>;
}

// What a module makes visible outside itself, as declared; in Rust, each
// function with the dot that sets a breakpoint in it.
export default function Interface({ module, debug }) {
  const breakable = module.language === "rust";
  return module.items.length > 0 ? (
        <ul className={breakable ? "code-list interface-list" : "code-list"}>
          {module.items.map((item) => {
            const key = `${module.id}#${item.name}`;
            const set = debug.state.breakpoints.has(key);
            return (
              <li key={`${item.kind} ${item.name} ${item.line}`}>
                {breakable && (item.kind === "fn" ? (
                  <button type="button" className={set ? "breakpoint-dot set" : "breakpoint-dot"} aria-pressed={set}
                    aria-label={`${set ? "Remove the breakpoint on" : "Break in"} ${item.name}`}
                    title={set ? "Breaks whenever it is called" : "Break whenever it is called"}
                    onClick={() => debug.toggleBreakpoint(key)} />
                ) : <i aria-hidden="true" />)}
                <CodeLink module={module} line={item.line}><code>{item.visibility} {item.kind} {item.name}</code></CodeLink>
                {item.summary && <span>{item.summary}</span>}
              </li>
            );
          })}
        </ul>
  ) : <p className="empty-copy">Nothing visible outside it.</p>;
}
