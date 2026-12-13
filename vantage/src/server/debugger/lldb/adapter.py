"""Vantage's lldb adapter: runs one native program under lldb and stops it
where control enters a module with a breakpoint, or wherever a pause finds
it, talking to the server in JSON lines (commands on stdin, events on
stdout). It knows no language: what reading one through lldb needs comes
from the language plugin the server puts beside it as `language.py` (see
`rust/language.py`), and what a library or API adds, from the library
plugins it puts in `plugins/` (see `Plugin`).

A frame belongs to the module whose code region holds its line (see
`CodeRegion`): the smallest region of the frame's file that contains it.
Frames with no region (the standard library, dependencies) belong to no
module. Control crosses into a module when a frame of it is called from a
frame of another module, or from outside the workspace's code; the nearest
workspace frame above is the caller. Every workspace function has a
breakpoint just after its prologue, where its arguments can be read, enabled
when a breakpoint the page set could stop there.

Breakpoints are of two kinds: a function's, which stops whenever it is
called, and a line's, which stops whenever that line runs. From a stop, the
stopped thread can step a line at a time, over calls, into them, or out of
its function, within the workspace's code.

Commands:
  {"cmd": "start", "program", "args", "cwd", "regions", "skip", "output",
   "functions", "function_breakpoints"}
  {"cmd": "breakpoints", "function_breakpoints":
   [{"file", "lines", "conditions"?: [{"path", "op", "value"}]}]
   (with conditions, it stops only when all hold; see `holds`),
   "step_function_breakpoints": [{"file", "lines"}]
   (those of them the module view shows: a step_frame stops only there),
   "line_breakpoints": [{"file", "line"}],
   "schedule_breakpoints": [...]}  (for a plugin: bevy's schedules' labels)
  {"cmd": "step", "kind": "over" | "into" | "out"}  a line, from a stop
  {"cmd": "frame", "index"}  the function view of a frame of the stack
  {"cmd": "step_frame", "index"}  runs that frame to its return, and tells
                       what its data structures were and are
  {"cmd": "continue"}  to the next breakpoint
  {"cmd": "pause"}     stops the program wherever it is
  {"cmd": "memory", "address", "size"}
  {"cmd": "value", "address", "type", "key"}  an instance read in full
  {"cmd": "buffer", "id"}  a buffer's bytes, at the last stop and now
  {"cmd": "texture", "id", "before"}  a texture's pixels, or what it held
                       before it was first written since the last stop
  {"cmd": "stop"}

Events: started, stopped, frame, stepped, memory, exited, error, and the
plugins' own (bevy's `schedule`).
"""

import collections
import faulthandler
import json
import os
import queue
import signal
import sys
import threading
import time

import lldb

# The language plugin the server put beside this file (see `rust/language.py`).
import language

MAX_CHILDREN = 32
MAX_DEPTH = 3
# How many parts of one value are read: reading goes through lldb and Rust's
# formatters, and a large struct read in full (a renderer's state) took
# minutes, the program paused all the while.
MAX_PARTS = 80
# How many variables of a frame are read.
MAX_VARIABLES = 16
# How long reading values may take at one stop, while the program waits: a
# formatter can walk a whole collection to show a part of it, so a cap on
# parts alone did not bound it. Values past it are named, not read.
READ_SECONDS = 1.5
deadline = [float("inf")]
MAX_MEMORY = 4096
# How many times a step steps out of code outside the workspace's, back to
# the workspace's.
MAX_STEP_OUTS = 16


def send(event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


class Regions:
    """Which module a line of code belongs to."""

    def __init__(self, regions):
        self.regions = regions
        self.by_file = {}
        for region in regions:
            path = os.path.realpath(region["file"])
            self.by_file.setdefault(path, []).append(region)

    def module(self, path, line):
        best = None
        for region in self.by_file.get(os.path.realpath(path), []):
            lines = region.get("lines")
            if lines is None:
                size = float("inf")
            elif lines[0] <= line <= lines[1]:
                size = lines[1] - lines[0]
            else:
                continue
            if best is None or size < best[0]:
                best = (size, region["module"])
        return best[1] if best else None


def render(value, depth=0, budget=None):
    """A value as the views show it: its name, type, text, and fields, at
    most `MAX_PARTS` of them in all, the rest counted as `more`."""
    if budget is None:
        budget = [MAX_PARTS]
    budget[0] -= 1
    if time.monotonic() > deadline[0]:
        return {"name": value.GetName() or "", "type": value.GetTypeName() or "", "value": None, "unread": True}
    if not language.readable(value.GetType()):
        return {"name": value.GetName() or "", "type": value.GetTypeName() or "", "value": None, "unreadable": True}
    text = value.GetSummary() or value.GetValue()
    entry = {
        "name": value.GetName() or "",
        "type": value.GetTypeName() or "",
        "value": text,
        "address": value.GetLoadAddress() if value.GetLoadAddress() != lldb.LLDB_INVALID_ADDRESS else None,
        "size": value.GetByteSize(),
    }
    # Counting stops past what is shown: counting a large map is slow too.
    count = value.GetNumChildren(MAX_CHILDREN + 1)
    if count and depth < MAX_DEPTH and budget[0] > 0:
        children = []
        for index in range(min(count, MAX_CHILDREN)):
            if budget[0] <= 0:
                break
            children.append(render(value.GetChildAtIndex(index), depth + 1, budget))
        entry["children"] = children
        if count > len(children):
            entry["more"] = count - len(children) if count <= MAX_CHILDREN else "some"
    return entry


def variables(frame, arguments=True, locals=False):
    """A frame's variables, rendered; at most `MAX_VARIABLES` of them."""
    values = frame.GetVariables(arguments, locals, False, True)
    return [render(values.GetValueAtIndex(index)) for index in range(min(values.GetSize(), MAX_VARIABLES))]


MAX_FIELDS = 40

class Values:
    """Which of the program's values belong where: the workspace module
    defining a value's type, or the library a plugin says it is a container
    of (a bevy `World`)."""

    def __init__(self, modules):
        self.modules = set(modules)

    def owner(self, type_name):
        """The workspace module defining the type named, if one does."""
        return language.owner(type_name, self.modules)

    def place_of(self, session, type_name):
        """Where a value of the type named belongs: the workspace module
        defining it, or the library a plugin says it is a container of;
        None if neither."""
        module = self.owner(type_name)
        if module is not None:
            return module
        for plugin in session.plugins:
            library = plugin_call(plugin, "container", type_name)
            if library:
                return library
        return None


def differences(before, after, path):
    """The fields that differ between two renderings of a value, as
    `{path, before, after}` with the texts each had. Only fields both read
    count: a rendering stops at `MAX_PARTS`, not always at the same field,
    so one missing from either says nothing; a collection whose size
    changed counts as itself. Flags each changed node of `after` with
    `changed`."""
    found = []

    def walk(old, new, path):
        # Not read on one side, for lack of time: nothing to compare.
        if new.get("unread") or old.get("unread"):
            return False
        old_children = {child["name"]: child for child in old.get("children", [])}
        new_children = new.get("children", [])
        changed = False
        grew = old.get("children") is not None and new_children and len(old_children) != len(new_children) and not (old.get("more") or new.get("more"))
        # A field's own value, or a collection's size; a struct's summary
        # is its fields', shown at whatever depth it was read at.
        leaf = not new_children and not old.get("children")
        if old.get("value") != new.get("value") and (leaf or grew):
            if len(found) < MAX_FIELDS:
                found.append({"path": path, "before": old.get("value"), "after": new.get("value")})
            changed = True
        for child in new_children:
            name = child["name"]
            if name not in old_children:
                continue
            child_path = path + name if name.startswith("[") else f"{path}.{name}"
            if walk(old_children[name], child, child_path):
                changed = True
        if changed:
            new["changed"] = True
        return changed

    walk(before, after, path)
    return found


# How far `Flows` looks inside a field for the value of a module it leads
# to (`Res<T>` keeps a `&T`): fields deep, and values looked at in all.
MAX_FLOW_DEPTH = 3
MAX_FLOW_LOOKS = 64


class Flows:
    """Where data went between modules since the last stop, as arrows. The
    server says, per function, which of its parameters' fields (or which
    parameters, whole) its body uses, from its code (see `functions` in the
    start command). The first call of such a function after each resume
    stops at a breakpoint of its own, which reads where each of those leads:
    a value of a module is a read of that value, drawn from it to the
    function (on the instance graph) or from its module to the function's
    (on the module graph, where one module's own reads are no arrow). A value the function could change (reached
    through a mutable reference, as the language plugin tells) and that
    did change by the stop is a write as well, drawn the other way. A
    function on the stack at a stop counts too, and so does a value two
    functions could have changed: both are said to have."""

    def __init__(self, session, functions):
        self.session = session
        self.by_file = {}
        for function in functions:
            self.by_file.setdefault(os.path.realpath(function["file"]), []).append(function)
        # Breakpoint id, and function start, to (uses, module, name, line).
        self.breakpoints = {}
        self.by_start = {}
        # Uses read since the last stop, by function and path; and those of
        # functions on the stack at it, with what their values were then.
        self.records = {}
        self.carried = {}

    def place(self, function, module, path, line, address):
        """A breakpoint for `function` (of `module`, starting at `line` of
        `path`), if the server said it uses its parameters."""
        for uses in self.by_file.get(os.path.realpath(path), []):
            first, last = uses["lines"]
            if first <= line <= last:
                about = (uses, module, function.GetName(), line)
                breakpoint = self.session.target.BreakpointCreateBySBAddress(address)
                breakpoint.SetEnabled(False)
                self.breakpoints[breakpoint.GetID()] = about
                self.by_start[function.GetStartAddress().GetFileAddress()] = about
                return

    def arm(self):
        """Each function's breakpoint, for its first call from here on."""
        for number in self.breakpoints:
            self.session.target.FindBreakpointByID(number).SetEnabled(True)

    def disarm(self):
        """No function's breakpoint, while the program steps."""
        for number in self.breakpoints:
            self.session.target.FindBreakpointByID(number).SetEnabled(False)

    def stopped(self):
        """Reads every thread stopped at a function's breakpoint; whether
        that was all the stop was, and the program is to run on."""
        other = None
        for thread in self.session.process:
            reason = thread.GetStopReason()
            if reason in (lldb.eStopReasonNone, lldb.eStopReasonInvalid):
                continue
            numbers = []
            if reason == lldb.eStopReasonBreakpoint:
                numbers = [thread.GetStopReasonDataAtIndex(index) for index in range(0, thread.GetStopReasonDataCount(), 2)]
            mine = [number for number in numbers if number in self.breakpoints]
            for number in mine:
                self.read(thread.GetFrameAtIndex(0), *self.breakpoints[number])
                self.session.target.FindBreakpointByID(number).SetEnabled(False)
            if len(mine) < len(numbers) or not numbers:
                other = other or thread
        if other is not None:
            # The stop is someone else's: theirs is the thread to look at.
            self.session.pinned = other
            return False
        return True

    def read(self, frame, uses, module, function, line):
        for use in uses["uses"]:
            key = (function, tuple(use["path"]))
            if key in self.records:
                continue
            if key in self.carried:
                self.records[key] = self.carried[key]
                continue
            found = self.leads_to(frame, use["path"], module, uses.get("mutable", ()))
            if found is None:
                continue
            value, owner, mutable = found
            record = {
                "owner": owner, "module": module, "function": function, "file": uses["file"], "line": line,
                "path": ".".join(use["path"]), "used": use["line"], "assigned": use["assigned"],
                "type": value.GetTypeName(), "kind": value.GetType(), "address": value.GetLoadAddress(),
                "mutable": mutable, "receiver": language.receiver(frame),
            }
            if mutable:
                record["before"] = render(value)
            self.records[key] = record

    def lends(self, value, mutable):
        """Whether what `value` leads to can be changed through it: as its
        type says, if a plugin or the language knows it, or as the value
        it is in."""
        name = value.GetTypeName() or ""
        for plugin in self.session.plugins:
            said = plugin_call(plugin, "mutable", name)
            if said is not None:
                return said
        said = language.mutable(name)
        return mutable if said is None else said

    def leads_to(self, frame, path, module, mutable_parameters=()):
        """The value of a module that `path` in `frame` leads to, its module,
        and whether it is reached through a mutable reference."""
        value = frame.FindVariable(path[0])
        if not value.IsValid():
            return None
        # A parameter the server says is a mutable reference; the types on
        # the way may say otherwise (`Res<T>` lends `T` shared).
        mutable = path[0] in mutable_parameters
        # Whose data it is: the first value of a module since the last
        # pointer followed, as in the tables (`value.view_proj` of a scene
        # camera is the camera's; `self.ui` of an engine, the engine's).
        holder = None
        for name in path[1:]:
            inner = value
            while inner.IsValid() and (inner.GetType().IsPointerType() or inner.GetType().IsReferenceType()):
                inner = inner.Dereference()
                holder = None
            holder = holder or self.session.values.owner(inner.GetTypeName() or "")
            field = inner.GetNonSyntheticValue().GetChildMemberWithName(name)
            if not field.IsValid():
                # Past what lldb sees (a field reached through a smart
                # pointer's `Deref`): the value it is in stands for it.
                break
            value = field
            mutable = self.lends(value, mutable)
        # The nearest value of a module, through the field's own wrappers.
        waiting = collections.deque([(value, mutable, 0, holder)])
        looks = 0
        while waiting and looks < MAX_FLOW_LOOKS:
            value, mutable, depth, holder = waiting.popleft()
            looks += 1
            if not value.IsValid() or not language.readable(value.GetType()):
                continue
            kind = value.GetType()
            if kind.IsPointerType() or kind.IsReferenceType():
                target = value.Dereference()
                if target.IsValid() and target.GetLoadAddress() not in (0, lldb.LLDB_INVALID_ADDRESS):
                    waiting.append((target, mutable, depth, None))
                continue
            owner = self.session.values.owner(value.GetTypeName() or "")
            if owner is not None:
                return value, holder or owner, mutable
            if depth < MAX_FLOW_DEPTH:
                inside = self.lends(value, mutable)
                raw = value.GetNonSyntheticValue()
                for index in range(min(raw.GetNumChildren(), 8)):
                    waiting.append((raw.GetChildAtIndex(index), inside, depth + 1, holder))
        return None

    def stop(self, thread):
        """The arrows since the last stop, as `{from, to, kind, functions}`,
        each function with what it used; and a fresh start for the next."""
        on_stack = []
        for frame in (list(thread) if thread is not None else []):
            about = self.by_start.get(frame.GetFunction().GetStartAddress().GetFileAddress())
            if about is not None:
                self.read(frame, *about)
                on_stack.append(about[2])
        arrows = {}
        written = collections.Counter()
        changes = {}
        for key, record in self.records.items():
            if record["mutable"] and "before" in record:
                now = self.session.target.CreateValueFromAddress(
                    record["path"], lldb.SBAddress(record["address"], self.session.target), record["kind"]
                )
                after = render(now)
                fields = differences(record["before"], after, record["path"])
                if fields:
                    changes[key] = (after, fields)
                    written[(record["address"], record["type"])] += 1
        for key, record in self.records.items():
            use = {"path": record["path"], "type": record["type"], "line": record["used"], "mutable": record["mutable"], "address": record["address"]}
            if not record["assigned"]:
                self.arrow(arrows, "read", record["owner"], record["module"], record, use)
            if key in changes:
                after, fields = changes[key]
                write = dict(use, before=record["before"], after=after, fields=fields,
                             shared=written[(record["address"], record["type"])] > 1)
                self.arrow(arrows, "write", record["module"], record["owner"], record, write)
        # What the functions still running hold now is the next stop's before.
        self.carried = {}
        for key, record in self.records.items():
            if record["function"] in on_stack:
                carried = dict(record)
                if record["mutable"]:
                    now = self.session.target.CreateValueFromAddress(
                        record["path"], lldb.SBAddress(record["address"], self.session.target), record["kind"]
                    )
                    carried["before"] = render(now)
                self.carried[key] = carried
        self.records = {}
        return [dict(arrow, functions=list(arrow["functions"].values())) for arrow in arrows.values()]

    @staticmethod
    def arrow(arrows, kind, source, target, record, use):
        arrow = arrows.setdefault((kind, source, target), {"kind": kind, "from": source, "to": target, "functions": {}})
        function = arrow["functions"].setdefault(record["function"], {
            "function": record["function"], "module": record["module"], "file": record["file"], "line": record["line"],
            "receiver": record.get("receiver"), "uses": [],
        })
        function["uses"].append(use)



# How far the debugger view looks through a parameter for the data
# structures it leads to, and how many it shows.
MAX_VIEW_DEPTH = 4
MAX_VIEW_NODES = 32


class FrameView:
    """A function on the stack as the debugger view shows it: the data
    structures it was given, found through its parameters (past references
    and wrappers such as `Res<T>`, and structs that only lend others, such
    as a system's parameter struct), each with what its code uses of it,
    and the side it is on: `input` if only lent to it, `inout` if it can
    change it (a `&mut`, a `ResMut`, as its signature and the wrappers say),
    or `output` (what a plugin says is one, such as bevy's `Commands`).
    Stepping it runs it to its return, and tells what each changed."""

    def __init__(self, session):
        self.session = session

    def facts(self, frame):
        """What the server's analysis says of the frame's function: its
        uses of its parameters, and which are mutable references."""
        about = self.session.flows.by_start.get(frame.GetFunction().GetStartAddress().GetFileAddress())
        return about[0] if about else {"uses": [], "mutable": []}

    def role(self, type_name):
        for plugin in self.session.plugins:
            said = plugin_call(plugin, "role", type_name)
            if said:
                return said
        return None

    def structures(self, frame):
        """The data structures the frame's parameters lead to, by place:
        each with its SBValue, path, and side."""
        facts = self.facts(frame)
        mutable_parameters = set(facts.get("mutable", []))
        found = {}
        parameters = frame.GetVariables(True, False, False, True)
        for index in range(parameters.GetSize()):
            parameter = parameters.GetValueAtIndex(index)
            name = parameter.GetName() or ""
            self.explore(parameter, name, name in mutable_parameters, 0, found)
            # A reference leading to none of the workspace's structures: what
            # it refers to, so a step can tell whether it changed that.
            if any(node["path"] == name or node["path"].startswith(name + ".") for node in found.values()):
                continue
            kind = parameter.GetType()
            target = parameter.Dereference() if kind.IsPointerType() or kind.IsReferenceType() else None
            if target is not None and target.IsValid() and language.readable(target.GetType()) \
                    and target.GetLoadAddress() not in (0, lldb.LLDB_INVALID_ADDRESS):
                type_name = target.GetTypeName() or ""
                found[f"{target.GetLoadAddress():x}:{type_name}"] = {
                    "key": f"{target.GetLoadAddress():x}:{type_name}", "type": type_name, "module": None, "path": name,
                    "value": target, "address": target.GetLoadAddress(),
                    "side": "inout" if name in mutable_parameters else "input", "uses": [],
                }
        # What its code uses of each: the uses whose path leads into it.
        for use in facts.get("uses", []):
            path = ".".join(use["path"])
            target = max((node for node in found.values() if path == node["path"] or path.startswith(node["path"] + ".")),
                         key=lambda node: len(node["path"]), default=None)
            if target is None:
                target = next((node for node in found.values() if node["path"].startswith(path + ".")), None)
            if target is not None:
                target["uses"].append({"path": path, "line": use["line"], "assigned": use["assigned"]})
                if use["assigned"] and target["side"] == "input":
                    target["side"] = "inout"
        return found

    def explore(self, value, path, mutable, depth, found):
        if not value.IsValid() or len(found) >= MAX_VIEW_NODES or depth > MAX_VIEW_DEPTH:
            return
        concrete = language.concrete(value, self.session.target)
        if concrete is not None:
            value = concrete
        kind = value.GetType()
        if not language.readable(kind):
            return
        if kind.IsPointerType() or kind.IsReferenceType():
            target = value.Dereference()
            if target.IsValid() and target.GetLoadAddress() not in (0, lldb.LLDB_INVALID_ADDRESS):
                self.explore(target, path, mutable, depth, found)
            return
        type_name = value.GetTypeName() or ""
        role = self.role(type_name)
        module = self.session.values.place_of(self.session, type_name)
        address = value.GetLoadAddress()
        place = f"{address:x}:{type_name}" if address != lldb.LLDB_INVALID_ADDRESS else f"{path}:{type_name}"
        children = [value.GetChildAtIndex(index) for index in range(value.GetNumChildren(MAX_CHILDREN))]
        children = [language.addressed(child, value) or child for child in children]
        # A struct of the workspace's that only lends others (a system's
        # parameters): what it lends are the structures, not it.
        lends = module is not None and children and all(
            child.GetType().IsPointerType() or self.session.flows.lends(child, None) is not None for child in children
        )
        if (module is not None or role) and not lends:
            if place not in found:
                found[place] = {
                    "key": place, "type": type_name, "module": module, "path": path, "value": value,
                    "address": address if address != lldb.LLDB_INVALID_ADDRESS else None,
                    "side": role or ("inout" if mutable else "input"), "uses": [],
                }
            return
        for child in children:
            name = child.GetName() or ""
            if name.startswith("$"):
                continue
            inner = self.session.flows.lends(child, mutable)
            # The path as the code writes it: through the fields of the
            # workspace's structs, not a wrapper's insides (`Res`'s value).
            through = f"{path}.{name.strip('[]')}" if module is not None and name else path
            self.explore(child, through, inner, depth + 1, found)

    @staticmethod
    def shown(node, **extra):
        """A structure as the page takes it."""
        return dict({key: node[key] for key in ("key", "type", "module", "path", "address", "side", "uses")}, **extra)

    def event(self, thread, index):
        """The view of the frame at `index` of the thread, at a stop."""
        frame = thread.GetFrameAtIndex(index)
        entry = frame.GetLineEntry()
        nodes = self.structures(frame)
        return dict({
            "event": "frame", "index": index, "function": frame.GetFunctionName(),
            "module": self.session.module_of(frame), "file": entry.GetFileSpec().fullpath, "line": entry.GetLine(),
            "nodes": [self.shown(node, value=render(node["value"])) for node in nodes.values()],
            "parameters": self.parameters(frame),
        }, **self.session.described(thread, index), event="frame")

    @staticmethod
    def parameters(frame):
        """The frame's parameters, in order, each with its value."""
        parameters = frame.GetVariables(True, False, False, True)
        return [
            {"name": value.GetName() or "", "type": value.GetTypeName() or "", "value": render(value)}
            for value in (parameters.GetValueAtIndex(index) for index in range(parameters.GetSize()))
        ]

    def step(self, thread, index):
        """Runs the frame at `index` to its return, and tells what its
        structures were when stepping began and are now; stopped short by
        a breakpoint on the way, as a debugger is, it says where."""
        frame = thread.GetFrameAtIndex(index)
        described = self.session.described(thread, index)
        function = described.get("function", frame.GetFunctionName())
        module = described.get("module", self.session.module_of(frame))
        # The function stepped, as the view showed it: what the page shows
        # after the step, though it has left the stack.
        shown_frame = self.event(thread, index)
        nodes = self.structures(frame)
        before = {key: render(node["value"]) for key, node in nodes.items()}
        kinds = {key: node["value"].GetType() for key, node in nodes.items()}
        session = self.session
        for plugin in session.plugins:
            plugin_call(plugin, "stepping", thread, index)
        session.resumed()
        session.flows.disarm()
        session.enable()
        error = lldb.SBError()
        thread.StepOutOfFrame(frame, error)
        interrupted = None
        while True:
            if session.exited():
                return
            if thread.GetStopReason() == lldb.eStopReasonBreakpoint and session.plugin_stop(thread):
                session.process.Continue()
                continue
            if thread.GetStopReason() == lldb.eStopReasonPlanComplete:
                break
            why = session.why_stop(thread, shown_only=True)
            if why is not None:
                interrupted = why
                break
            if thread.GetStopReason() == lldb.eStopReasonBreakpoint:
                # Another of the debugger's breakpoints, not the page's.
                session.process.Continue()
                continue
            break
        session.pinned = thread
        shown = self.compared(nodes, before, kinds)
        returned = None
        if interrupted is None:
            value = thread.GetStopReturnValue()
            if value.IsValid():
                returned = render(value)
        here = thread.GetFrameAtIndex(0)
        event = {
            "event": "stepped", "index": index, "function": function, "module": module, "nodes": shown,
            "returned": returned, "interrupted": interrupted, "system": described.get("system", False),
            "frame": shown_frame,
            "at": {"function": here.GetFunctionName(), "module": session.module_of(here),
                   "file": here.GetLineEntry().GetFileSpec().fullpath, "line": here.GetLineEntry().GetLine()},
        }
        for plugin in session.plugins:
            plugin_call(plugin, "stop", event)
        send(event)
        # Stopped short by a breakpoint: a stop at it, as any other.
        if interrupted:
            session.report(thread, interrupted)
        else:
            session.report_step(thread)


    def compared(self, nodes, before, kinds):
        """The structures `nodes` now, read again where they are, each with
        what changed since `before`."""
        session = self.session
        shown = []
        for key, node in nodes.items():
            address = node["address"]
            after = render(session.target.CreateValueFromAddress(node["path"], lldb.SBAddress(address, session.target), kinds[key])) if address else before[key]
            changes = differences(before[key], after, node["path"])
            shown.append(self.shown(node, value=after, before=before[key], changes=changes, changed=bool(changes)))
        return shown

class Plugin:
    """What a library plugin is: a module in `plugins/` whose `Plugin` class
    has these, all optional but `name`, `applies` and `__init__`. A plugin
    knows one library or API (Metal, wgpu, bevy); the adapter knows none of
    them. Each plugin module's `vantage` is set to this adapter, for `send`,
    `language`, and the like."""

    name = ""

    def __init__(self, session, config):
        """Made before the program is launched, with its server config."""

    @staticmethod
    def applies(target, config):
        """Whether the plugin has anything to do in this program."""
        return False

    def environment(self):
        """Variables for the program's environment; path lists (such as
        DYLD_INSERT_LIBRARIES) are joined with others'."""
        return {}

    def launched(self):
        """The program is launched and stopped at its entry: breakpoints
        the plugin needs go in now."""

    def owns(self, thread):
        """Whether a stop is at one of the plugin's own breakpoints; it reads
        what it needs there and the program runs on, or, for a stop the page
        asked for (a bevy schedule's), the crossing to report it as."""
        return False

    def want(self, command):
        """The page's breakpoints (see the commands), for those that are the
        plugin's to place (bevy's schedules')."""

    def frame(self, frame):
        """A frame outside the workspace's code that the stack shows all the
        same, as what it runs (bevy's `Schedule::run`, as the schedule): its
        `function`, `module`, and anything else the page shows of it; None
        for others."""
        return None

    def container(self, type_name):
        """The library a value of the type named is a container of, whose
        values are shown as held by it (a bevy `World`); None if it is no
        container."""
        return None

    def role(self, type_name):
        """The side a parameter of the type named is on in the debugger
        view, whatever its mutability (`output` for bevy's `Commands`);
        None to leave it to the signature."""
        return None

    def stepping(self, thread, index):
        """Frame `index` of `thread` is about to be run to its return (Step
        function): what the plugin compares after it goes in now; `stop`
        gets the step's event."""

    def resumed(self):
        """The program is about to run on, after a stop."""

    def stop(self, event):
        """Adds what the plugin shows to a stop's event."""


    def command(self, command):
        """Handles a command from the page; True if it was the plugin's."""
        return False


def load_plugins(session, configs):
    """The plugins the server named (`plugins/<name>.py`) that apply to the
    program, made for this session."""
    folder = os.path.join(os.path.dirname(os.path.abspath(__file__)), "plugins")
    if folder not in sys.path:
        sys.path.insert(0, folder)
    loaded = []
    for name, config in configs.items():
        try:
            module = __import__(name)
        except ImportError as error:
            send({"event": "error", "message": f"plugin {name}: {error}"})
            continue
        module.vantage = sys.modules[__name__]
        if module.Plugin.applies(session.target, config):
            loaded.append(module.Plugin(session, config))
    return loaded


def plugin_call(plugin, method, *args):
    """`method` of `plugin` if it has one; a plugin failing is reported, not
    fatal."""
    function = getattr(plugin, method, None)
    if function is None:
        return None
    try:
        return function(*args)
    except Exception as error:  # A plugin's fault stays the plugin's.
        send({"event": "error", "message": f"plugin {plugin.name}: {error}"})
        return None


class Session:
    def __init__(self, command):
        self.debugger = lldb.SBDebugger.Create()
        self.debugger.SetAsync(False)
        language.setup(self.debugger, command)
        self.target = self.debugger.CreateTarget(command["program"])
        if not self.target.IsValid():
            raise RuntimeError("lldb could not load " + command["program"])
        self.regions = Regions(command["regions"])
        self.values = Values(region["module"] for region in command["regions"])
        self.flows = Flows(self, command.get("functions", []))
        self.view = FrameView(self)
        self.skip = set(command.get("skip", []))
        self.breakpoints = {}  # module -> [SBBreakpoint]
        # Each function breakpoint's id to its function: module, file, line
        # of its start, and name.
        self.functions = {}
        # Each line breakpoint's id, by its file and line.
        self.lines = {}
        self.sources = {}  # path -> its lines, to tell the compiler's code
        self.place_breakpoints()
        self.want(command)
        # Interrupting the running program: why it was (`pause`, or
        # `rearm` to take new breakpoints), and the thread a pause shows.
        self.interrupt = None
        self.pinned = None
        self.running = False
        info = lldb.SBLaunchInfo(command.get("args", []))
        # Stopped at its entry, so its process id is known before it runs.
        info.SetLaunchFlags(info.GetLaunchFlags() | lldb.eLaunchFlagStopAtEntry)
        info.SetWorkingDirectory(command["cwd"])
        # The program gets the server's environment, as it would run from the
        # same shell (a quint-connect test finds `quint` on its PATH); lldb
        # otherwise starts it with none. Not this adapter's own Python path.
        environment = {name: value for name, value in os.environ.items() if name != "PYTHONPATH"}
        self.plugins = load_plugins(self, command.get("plugins", {}))
        for plugin in self.plugins:
            for name, value in (plugin_call(plugin, "environment") or {}).items():
                joined = name.endswith("_LIBRARIES") or name.endswith("PATH")
                environment[name] = value + (":" + environment[name] if joined and environment.get(name) else "")
        info.SetEnvironmentEntries([f"{name}={value}" for name, value in environment.items()], False)
        output = command["output"]
        info.AddOpenFileAction(0, "/dev/null", True, False)
        info.AddOpenFileAction(1, output, False, True)
        info.AddOpenFileAction(2, output, False, True)
        error = lldb.SBError()
        self.process = self.target.Launch(info, error)
        if not error.Success():
            raise RuntimeError(error.GetCString() or "could not launch")
        # The interrupts are Vantage's SIGSTOPs: stop for them, and never
        # pass them on to the program.
        result = lldb.SBCommandReturnObject()
        self.debugger.GetCommandInterpreter().HandleCommand("process handle SIGSTOP -p false -s true -n false", result)
        for plugin in self.plugins:
            plugin_call(plugin, "launched")
            plugin_call(plugin, "want", self.wants)

    def plugin_stop(self, thread):
        """Whether a stop is a plugin's own, which it has read: True if the
        program is to run on, or the crossing to report it as (see
        `Plugin.owns`)."""
        for plugin in self.plugins:
            owned = plugin_call(plugin, "owns", thread)
            if owned:
                return owned
        return False

    def resumed(self):
        """Tells the plugins the program is about to run on."""
        for plugin in self.plugins:
            plugin_call(plugin, "resumed")

    def place_breakpoints(self):
        # Only the workspace's crates' functions, by name: the crate's own
        # (`app::run`), its types' impls (`<app::World as Debug>::fmt`), and
        # its traits' impls (`<Vec<T> as app::Store>::put`). Asking for every
        # function takes minutes on a binary with large dependencies.
        seen = set()
        for function in self.workspace_functions():
            if function.GetName() in self.skip:
                continue
            start = function.GetStartAddress()
            entry = start.GetLineEntry()
            path = entry.GetFileSpec().fullpath
            if not path:
                continue
            module = self.regions.module(path, entry.GetLine())
            if module is None or start.GetFileAddress() in seen or self.generated(path, entry.GetLine()):
                continue
            seen.add(start.GetFileAddress())
            # Past the prologue, the arguments are in place.
            address = lldb.SBAddress(
                start.GetSection(), start.GetOffset() + function.GetPrologueByteSize()
            )
            breakpoint = self.target.BreakpointCreateBySBAddress(address)
            self.breakpoints.setdefault(module, []).append(breakpoint)
            self.functions[breakpoint.GetID()] = {
                "module": module, "file": os.path.realpath(path), "line": entry.GetLine(), "name": function.GetName() or "",
            }
            self.flows.place(function, module, path, entry.GetLine(), address)

    def workspace_functions(self):
        """The functions in the compile units of the workspace's own code,
        found through their line tables. Searching the whole binary by name
        instead demangles every symbol in it, all of its dependencies', and
        took minutes on a program using wgpu."""
        files = [os.path.realpath(region["file"]) for region in self.regions.regions]
        root = os.path.commonpath(files) if files else "/"
        found = {}
        for module in self.target.module_iter():
            for unit in module.compile_unit_iter():
                path = unit.GetFileSpec().fullpath or ""
                if not os.path.realpath(path).startswith(root):
                    continue
                for index in range(unit.GetNumLineEntries()):
                    function = unit.GetLineEntryAtIndex(index).GetStartAddress().GetFunction()
                    if function.IsValid():
                        found.setdefault(function.GetStartAddress().GetFileAddress(), function)
        return list(found.values())

    def generated(self, path, line):
        """Whether the code at `line` of `path` is the compiler's, written by an
        attribute such as `#[derive(Hash)]`: nobody steps into it, and code
        like a hash runs so often that stopping there would stall the program."""
        lines = self.sources.get(path)
        if lines is None:
            try:
                with open(path, encoding="utf-8", errors="replace") as source:
                    lines = source.read().splitlines()
            except OSError:
                lines = []
            self.sources[path] = lines
        return 0 < line <= len(lines) and language.generated(lines[line - 1])

    def want(self, command):
        """The breakpoints the page set (see the commands): which function
        breakpoints stop, and the lines."""
        self.wanted_functions = self.placed(command.get("function_breakpoints", []))
        # Those the module view shows: the only ones a step of a function
        # in the debugger view stops at (see `why_stop`).
        self.step_functions = self.placed(command.get("step_function_breakpoints", []))
        # The conditions on function breakpoints, by breakpoint number: one
        # with some stops only when all of them hold (see `holds`).
        self.conditions = {}
        for place in command.get("function_breakpoints", []):
            for number in self.placed([place]) if place.get("conditions") else ():
                self.conditions[number] = place["conditions"]
        # Set by `enable`, on the thread running the program, as lldb wants.
        self.wanted_lines = {(os.path.realpath(place["file"]), place["line"]) for place in command.get("line_breakpoints", [])}
        self.wants = command
        for plugin in getattr(self, "plugins", []):
            plugin_call(plugin, "want", command)

    def placed(self, places):
        """The function breakpoints (their numbers) in `places`: functions'
        files and line ranges."""
        found = set()
        for number, function in self.functions.items():
            for place in places:
                first, last = place["lines"]
                if os.path.realpath(place["file"]) == function["file"] and first <= function["line"] <= last:
                    found.add(number)
        return found

    def enable(self):
        for breakpoints in self.breakpoints.values():
            for breakpoint in breakpoints:
                number = breakpoint.GetID()
                breakpoint.SetEnabled(number in self.wanted_functions)
        # The lines' breakpoints, made or deleted to match the wanted ones.
        for place in list(self.lines):
            if place not in self.wanted_lines:
                self.target.BreakpointDelete(self.lines.pop(place))
        for place in self.wanted_lines - set(self.lines):
            self.lines[place] = self.target.BreakpointCreateByLocation(place[0], place[1]).GetID()

    def why_stop(self, thread, shown_only=False):
        """Why a stop at the workspace's breakpoints is one to report: a
        line's breakpoint (`line`) or a function's (`function`); None if it
        is no stop of either. `shown_only`, for a step of a function in the
        debugger view: only the module view's breakpoints count, not lines'
        or private functions' the editor set, which the step runs past."""
        reason = thread.GetStopReason()
        numbers = []
        if reason == lldb.eStopReasonBreakpoint:
            numbers = [thread.GetStopReasonDataAtIndex(index) for index in range(0, thread.GetStopReasonDataCount(), 2)]
        if not shown_only and any(number in self.lines.values() for number in numbers):
            return "line"
        functions = self.step_functions if shown_only else self.wanted_functions
        hit = [number for number in numbers if number in functions]
        # Each one's conditions read, so `changed` sees every call.
        if any([self.holds(number, thread.GetFrameAtIndex(0)) for number in hit]):
            return "function"
        return None

    def holds(self, number, frame):
        """Whether the conditions on function breakpoint `number` all hold
        in `frame`, the function's, entered."""
        return all([self.condition(number, condition, frame) for condition in getattr(self, "conditions", {}).get(number, [])])

    def condition(self, number, condition, frame):
        """Whether `condition` holds in `frame`: the value at its path (a
        parameter, then fields by the names the page shows them by),
        compared as its `op` says with its `value`."""
        path, op, wanted = condition.get("path") or [""], condition.get("op", ""), str(condition.get("value", ""))
        parameters = frame.GetVariables(True, False, False, True)
        value = next((parameter for parameter in (parameters.GetValueAtIndex(index) for index in range(parameters.GetSize()))
                      if parameter.GetName() == path[0]), lldb.SBValue())
        for name in path[1:]:
            if not value.IsValid():
                break
            value = next((child for child in (value.GetChildAtIndex(index) for index in range(value.GetNumChildren(MAX_CHILDREN)))
                          if child.GetName() == name), lldb.SBValue())
        if not value.IsValid():
            return False
        if op == "changed":
            seen = getattr(self, "seen", None)
            if seen is None:
                seen = self.seen = {}
            now = json.dumps(render(value), sort_keys=True)
            before = seen.get((number, tuple(path)))
            seen[(number, tuple(path))] = now
            return before is not None and before != now
        text = value.GetSummary() or value.GetValue() or ""
        if op in ("==", "!=", "<", "<=", ">", ">="):
            try:
                number_now, number_wanted = float(value.GetValue()), float(wanted)
            except (TypeError, ValueError):
                return False
            return {"==": number_now == number_wanted, "!=": number_now != number_wanted, "<": number_now < number_wanted,
                    "<=": number_now <= number_wanted, ">": number_now > number_wanted, ">=": number_now >= number_wanted}[op]
        if op in ("true", "false"):
            return text == op
        if op == "equals":
            return text in (wanted, f'"{wanted}"')
        if op == "contains":
            return wanted in text
        if op in ("len ==", "len <", "len >", "empty"):
            count = value.GetNumChildren()
            if op == "empty":
                return count == 0
            try:
                limit = int(wanted)
            except ValueError:
                return False
            return {"len ==": count == limit, "len <": count < limit, "len >": count > limit}[op]
        return False

    def module_of(self, frame):
        entry = frame.GetLineEntry()
        path = entry.GetFileSpec().fullpath
        if not path:
            return None
        return self.regions.module(path, entry.GetLine())

    def thread(self):
        if self.pinned is not None and self.pinned.IsValid():
            return self.pinned
        for thread in self.process:
            if thread.GetStopReason() not in (lldb.eStopReasonNone, lldb.eStopReasonInvalid):
                return thread
        return self.process.GetSelectedThread()

    def caller_module(self, thread):
        for frame in list(thread)[1:]:
            module = self.module_of(frame)
            if module:
                return module
        return None

    def frames(self, thread):
        """The thread's frames in the workspace's code, innermost first,
        each by its index on the thread's stack; and those a plugin shows as
        what they run (a bevy schedule), the workspace frame they run
        marked `system`."""
        found = []
        for index, frame in enumerate(thread):
            shown = self.plugin_frame(frame)
            if shown is not None:
                if found and "schedule" not in found[-1]:
                    found[-1]["system"] = True
                found.append(dict(shown, index=index))
                continue
            module = self.module_of(frame)
            if module is None:
                continue
            entry = frame.GetLineEntry()
            found.append({"index": index, "function": frame.GetFunctionName(), "module": module,
                          "file": entry.GetFileSpec().fullpath, "line": entry.GetLine()})
        return found

    def plugin_frame(self, frame):
        for plugin in self.plugins:
            shown = plugin_call(plugin, "frame", frame)
            if shown:
                return shown
        return None

    def described(self, thread, index):
        """The frame at `index` as `frames` describes it."""
        return next((frame for frame in self.frames(thread) if frame["index"] == index), {})

    def stack(self, thread):
        """The module call stack: frames of one module, with only code outside
        the workspace between them, as one entry, innermost first."""
        stack = []
        for frame in thread:
            module = self.module_of(frame)
            if module is None:
                continue
            place = {
                "module": module,
                "function": frame.GetFunctionName(),
                "file": frame.GetLineEntry().GetFileSpec().fullpath,
                "line": frame.GetLineEntry().GetLine(),
            }
            if stack and stack[-1]["module"] == module:
                # The outermost frame of the run is where the module was entered.
                stack[-1]["entered"] = place
                continue
            stack.append(dict(place, entered=place))
        return stack

    def exited(self):
        state = self.process.GetState()
        if state in (lldb.eStateExited, lldb.eStateDetached, lldb.eStateCrashed):
            send({"event": "exited", "code": self.process.GetExitStatus()})
            return True
        return False

    def interrupted(self, thread):
        """Whether this stop is to be taken as Vantage's own interrupt: one
        is pending (its SIGSTOP, or any stop that came first), or the stop
        is a SIGSTOP left over from one already handled, to pass over."""
        if self.interrupt is not None:
            return True
        return (
            thread.GetStopReason() == lldb.eStopReasonSignal
            and thread.GetStopReasonDataAtIndex(0) == signal.SIGSTOP
        )

    def handle_interrupt(self):
        """After any stop: a pause is reported where it is, and True returned;
        an interrupt to take new breakpoints arms them."""
        reason, self.interrupt = self.interrupt, None
        if reason == "rearm":
            self.enable()
        if reason != "pause":
            return False
        self.report_pause()
        return True

    def report_pause(self):
        """The stop a pause made: where control is, at the workspace's code
        nearest the top of the stack of the thread running it (the main
        thread first)."""
        threads = sorted(self.process, key=lambda thread: thread.GetIndexID())
        for thread in threads:
            for index, frame in enumerate(thread):
                if self.module_of(frame) is not None:
                    self.pinned = thread
                    self.process.SetSelectedThread(thread)
                    self.report(thread, "pause", frame_index=index)
                    return
        self.pinned = threads[0] if threads else None
        event = {"event": "stopped", "crossing": "pause", "module": None, "from": None, "stack": [], "values": []}
        event["flows"] = self.flows.stop(None)
        for plugin in self.plugins:
            plugin_call(plugin, "stop", event)
        send(event)

    def resume(self):
        """Lets the program run on, until it next stops."""
        self.pinned = None
        self.running = True
        self.process.Continue()
        self.running = False

    def report(self, thread, crossing, frame_index=0):
        """A stop at a breakpoint (`line` or `function`, see `why_stop`, or
        a plugin's, such as bevy's `schedule`), or where a pause found it
        (`pause`)."""
        started = time.monotonic()
        deadline[0] = started + READ_SECONDS
        frame = thread.GetFrameAtIndex(frame_index)
        stack = self.stack(thread)
        event = {
            "event": "stopped",
            "crossing": crossing,
            "module": stack[0]["module"] if stack else None,
            "from": None if crossing == "pause" else self.caller_module(thread),
            "stack": stack,
        }
        # What the plugins show: the GPU's work since the last stop, say.
        for plugin in self.plugins:
            plugin_call(plugin, "stop", event)
        # Entered, what it was given; paused, the variables where it is.
        event["values"] = variables(frame, locals=crossing == "pause")
        # The stack's frames in the workspace's code, and the view of the
        # one control is in.
        event["frames"] = self.frames(thread)
        if event["frames"]:
            event["view"] = self.view.event(thread, event["frames"][0]["index"])
        event["flows"] = self.flows.stop(thread)
        # How long reading the stop took, while the program waited.
        event["took"] = round(time.monotonic() - started, 3)
        deadline[0] = float("inf")
        send(event)

    def run_to_crossing(self, resume=True):
        """Continues until a breakpoint the page set stops it, or a pause;
        without `resume`, the stop the process is at counts too."""
        self.enable()
        self.flows.arm()
        while True:
            if resume:
                self.resume()
            resume = True
            if self.exited():
                return
            thread = self.thread()
            if self.interrupted(thread):
                if self.handle_interrupt():
                    return
                continue
            if self.flows.stopped():
                continue
            thread = self.thread()
            owned = self.plugin_stop(thread)
            if isinstance(owned, str):
                self.report(thread, owned)
                return
            if owned:
                continue
            why = self.why_stop(thread)
            if why is not None:
                self.report(thread, why)
                return

    def step(self, kind):
        """Runs the stopped thread a line on: over calls, into them, or out
        of its function; within the workspace's code, stepping out of any
        other code it lands in. Only the step stops it, or a line's
        breakpoint on the way; the plugins' own breakpoints are read and
        passed, and the program's other threads run meanwhile."""
        thread = self.thread()
        if thread is None or not thread.IsValid():
            send({"event": "error", "message": "no thread to step"})
            return
        self.pinned = thread
        # The functions' and data flows' breakpoints
        # wait for the next continue; lines' and the plugins' stay.
        for breakpoints in self.breakpoints.values():
            for breakpoint in breakpoints:
                breakpoint.SetEnabled(False)
        self.flows.disarm()
        moves = {"over": thread.StepOver, "into": thread.StepInto, "out": thread.StepOut}
        if not self.step_once(thread, moves.get(kind, thread.StepOver)):
            return
        for _ in range(MAX_STEP_OUTS):
            if self.module_of(thread.GetFrameAtIndex(0)) is not None:
                break
            if not self.step_once(thread, thread.StepOut):
                return
        self.report_step(thread)

    def step_once(self, thread, move):
        """One step, through the plugins' breakpoints it meets; False if the
        program ended."""
        move()
        while True:
            if self.exited():
                return False
            if thread.GetStopReason() == lldb.eStopReasonBreakpoint and self.plugin_stop(thread):
                # The step's plan is still the thread's: it goes on.
                self.process.Continue()
                continue
            return True

    def report_step(self, thread):
        """Where a step ended: the stack, and the variables there. The
        program's instances are not walked again (it takes a second); they
        stay as the last stop showed them."""
        frame = thread.GetFrameAtIndex(0)
        stack = self.stack(thread)
        frames = self.frames(thread)
        send({
            "event": "stopped",
            "crossing": "step",
            "module": stack[0]["module"] if stack else None,
            "from": None,
            "stack": stack,
            "frames": frames,
            "values": variables(frame, locals=True),
            "view": self.view.event(thread, frames[0]["index"]) if frames else None,
        })

    def value(self, address, type_name, key):
        """An instance read in full, as the views show a value (`render`):
        the value of type `type_name` at `address`."""
        kind = self.target.FindFirstType(type_name)
        if not kind.IsValid():
            send({"event": "value", "key": key, "error": f"lldb does not know the type {type_name}"})
            return
        value = self.target.CreateValueFromAddress(type_name.split("::")[-1], lldb.SBAddress(int(address), self.target), kind)
        send({"event": "value", "key": key, "value": render(value)})

    def memory(self, address, size):
        size = max(0, min(int(size), MAX_MEMORY))
        error = lldb.SBError()
        data = self.process.ReadMemory(int(address), size, error) if size else b""
        if not error.Success():
            send({"event": "error", "message": error.GetCString() or "could not read memory"})
            return
        send({"event": "memory", "address": int(address), "bytes": data.hex()})

    def stop(self):
        if self.process.IsValid():
            self.process.Kill()
        language.close()


def main():
    session = None

    def end(*_):
        if session is not None:
            session.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, end)
    # `kill -USR1` writes where the adapter is to stacks.txt beside it, to
    # find what a slow stop is doing; a crash (lldb's own, say) writes it
    # too, for the server to report.
    stacks = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "stacks.txt"), "w")
    faulthandler.register(signal.SIGUSR1, file=stacks, all_threads=False)
    faulthandler.enable(file=stacks, all_threads=True)
    # Commands are read on a thread of their own, so a pause, or new
    # breakpoints, reach a program that is running: they interrupt it with a
    # SIGSTOP, which the run waiting for it then handles.
    commands = queue.Queue()

    def read():
        for line in sys.stdin:
            try:
                command = json.loads(line)
            except ValueError:
                continue
            kind = command.get("cmd")
            current = session
            if current is not None and kind in ("pause", "breakpoints"):
                if kind == "breakpoints":
                    current.want(command)
                if current.running:
                    current.interrupt = "pause" if kind == "pause" or current.interrupt == "pause" else "rearm"
                    os.kill(current.process.GetProcessID(), signal.SIGSTOP)
                continue
            commands.put(command)
        commands.put(None)

    threading.Thread(target=read, daemon=True).start()
    for command in iter(commands.get, None):
        try:
            kind = command.get("cmd")
            if kind == "start":
                session = Session(command)
                send({"event": "started", "pid": session.process.GetProcessID()})
                # On to the first breakpoint, or a pause.
                session.run_to_crossing()
            elif kind == "breakpoints":
                # Before a run starts, or between stops: taken at the next run.
                if session is not None:
                    session.want(command)
            elif session is None:
                send({"event": "error", "message": "no program is running"})
            elif kind == "continue":
                session.resumed()
                session.run_to_crossing()
            elif kind == "memory":
                session.memory(command["address"], command["size"])
            elif kind == "frame":
                send(session.view.event(session.thread(), int(command["index"])))
            elif kind == "step_frame":
                session.view.step(session.thread(), int(command["index"]))
            elif kind == "value":
                session.value(command["address"], command["type"], command.get("key"))
            elif kind == "step":
                session.step(command.get("kind", "over"))
            elif kind == "stop":
                session.stop()
                send({"event": "exited", "code": None})
                return
            elif not any(plugin_call(plugin, "command", command) for plugin in session.plugins):
                send({"event": "error", "message": f"unknown command {kind}"})
        except Exception as error:  # Reported, and the session goes on.
            send({"event": "error", "message": str(error)})
    end()


if __name__ == "__main__":
    main()
