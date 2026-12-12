import { routes } from "./api.js";
import { BevyTag } from "./BevyIcon.jsx";
import { accessText, functionName, typeLabel } from "./debugNames.js";

// A place in a module's code, opening its source page there: in the module's
// own file, or in `file` (a JavaScript test file). Lines count from 1. An
// inline module has no page of its own, so its places are not links.
export function CodeLink({ module, file, line, children }) {
  if (!module.path && !file) return <span className="code-link">{children}</span>;
  return <a className="code-link" href={routes.code(module.id, { file, line: line - 1 })}>{children}</a>;
}

// What a module makes visible outside itself, as declared; in Rust, each
// function with the dot that sets a breakpoint in it, and each bevy schedule
// (a struct labelling one) with the dot that stops as it runs, and the
// systems it ran, once seen running.
export default function Interface({ module, debug }) {
  const breakable = module.language === "rust";
  return module.items.length > 0 ? (
        <ul className={breakable ? "code-list interface-list" : "code-list"}>
          {module.items.map((item) => {
            const key = item.schedule ? `${module.id}#schedule:${item.name}` : `${module.id}#${item.name}`;
            const systems = item.schedule ? debug.state.schedules?.[`${module.id}::${item.name}`] : null;
            const set = debug.state.breakpoints.has(key);
            return (
              <li key={`${item.kind} ${item.name} ${item.line}`}>
                {breakable && (item.kind === "fn" || item.schedule ? (
                  <button type="button" className={set ? "breakpoint-dot set" : "breakpoint-dot"} aria-pressed={set}
                    aria-label={`${set ? "Remove the breakpoint on" : "Break in"} ${item.name}`}
                    title={item.schedule ? (set ? "Breaks as this schedule runs" : "Break as this schedule runs") : set ? "Breaks whenever it is called" : "Break whenever it is called"}
                    onClick={() => debug.toggleBreakpoint(key)} />
                ) : <i aria-hidden="true" />)}
                <CodeLink module={module} line={item.line}><code>{item.visibility} {item.kind} {item.name}</code>{item.schedule && <BevyTag>schedule</BevyTag>}</CodeLink>
                {item.summary && <span>{item.summary}</span>}
                {systems?.length > 0 && (
                  <ol className="schedule-systems">
                    {systems.map((system) => (
                      <li key={system.function}><code>{functionName(system.function)}</code>{accessText(system) && <span>{accessText(system)}</span>}</li>
                    ))}
                  </ol>
                )}
              </li>
            );
          })}
        </ul>
  ) : <p className="empty-copy">Nothing visible outside it.</p>;
}

// The bevy systems a module defines (its functions that schedules run, as
// seen running this run), in the order their schedules run them: each with
// the schedule running it and what it reads and writes.
export function systemsOf(module, schedules) {
  const found = [];
  for (const [label, systems] of Object.entries(schedules ?? {})) {
    for (const system of systems) {
      const at = system.function.lastIndexOf("::");
      if (system.function.slice(0, at) === module.id) found.push({ ...system, name: system.function.slice(at + 2), schedule: label });
    }
  }
  return found;
}

// Those systems, each with the dot that sets a breakpoint in it.
export function Systems({ module, debug, systems }) {
  return (
    <ul className="code-list interface-list">
      {systems.map((system) => {
        const key = `${module.id}#${system.name}`;
        const set = debug.state.breakpoints.has(key);
        return (
          <li key={`${system.schedule} ${system.name}`}>
            <button type="button" className={set ? "breakpoint-dot set" : "breakpoint-dot"} aria-pressed={set}
              aria-label={`${set ? "Remove the breakpoint on" : "Break in"} ${system.name}`}
              title={set ? "Breaks whenever it runs" : "Break whenever it runs"}
              onClick={() => debug.toggleBreakpoint(key)} />
            <code>fn {system.name}<BevyTag>system</BevyTag></code>
            <span>Run by {typeLabel(system.schedule)}{accessText(system) ? `; ${accessText(system)}` : ""}</span>
          </li>
        );
      })}
    </ul>
  );
}
