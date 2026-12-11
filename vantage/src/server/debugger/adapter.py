"""Vantage's debugger adapter: runs one program under lldb and steps it module
by module, talking to the server in JSON lines (commands on stdin, events on
stdout).

A frame belongs to the module whose code region holds its line (see
`CodeRegion`): the smallest region of the frame's file that contains it.
Frames with no region (the standard library, dependencies) belong to no
module. Control crosses into a module when a frame of it is called from a
frame of another module, or from outside the workspace's code; the nearest
workspace frame above is the caller. Every workspace function has a
breakpoint just after its prologue, where its arguments can be read; a stop
that is no crossing is passed over.

Commands:
  {"cmd": "start", "program", "args", "cwd", "regions", "skip", "output"}
  {"cmd": "breakpoints", "modules": [...]}  modules to stop on entering
  {"cmd": "continue"}  to the next entry into a module with a breakpoint
  {"cmd": "pause"}     stops the program wherever it is
  {"cmd": "step"}      to the next crossing out of the current module:
                       up to its caller, or down into another module
  {"cmd": "memory", "address", "size"}
  {"cmd": "buffer", "id"}  a buffer's bytes, before the last step and now
  {"cmd": "texture", "id", "before"}  a texture's pixels, or what it held
                       before the last step first wrote it
  {"cmd": "stop"}

Events: started, stopped, memory, exited, error.
"""

import base64
import collections
import faulthandler
import json
import os
import queue
import select
import signal
import subprocess
import sys
import threading
import time

import lldb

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


# The helper that tries types for `Layouts`: lldb with the program's file
# loaded, no process, sizing each type named on its input.
LAYOUT_HELPER = """
import lldb, sys
debugger = lldb.SBDebugger.Create()
target = debugger.CreateTarget(sys.argv[1])
print("ready", flush=True)
for line in sys.stdin:
    kind = target.FindFirstType(line.rstrip("\\n"))
    print(kind.GetByteSize() if kind.IsValid() else "unknown", flush=True)
"""


class Layouts:
    """Which types lldb can lay out. For some Rust types (egui's
    `ClippedPrimitive`) lldb's C++ type importer recurses until it overflows
    its stack, crashing the debugger, whenever their size or fields are
    asked for. A type's layout comes from the program's file alone, so each
    type is first tried by a helper lldb with that file loaded: one the
    helper crashes on is never laid out here, and the helper starts again."""

    # How long a try may take, the helper's start included.
    WAIT = 20.0

    def __init__(self, program):
        self.program = program
        self.known = {}
        self.helper = None
        self.size = lldb.SBType.GetByteSize
        self.start()

    def start(self):
        self.helper = subprocess.Popen(
            [sys.executable, "-c", LAYOUT_HELPER, self.program],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        )

    def answer(self):
        """The helper's next line, or None if it ended or took too long."""
        ready, _, _ = select.select([self.helper.stdout], [], [], self.WAIT)
        line = self.helper.stdout.readline() if ready else ""
        if not line:
            self.helper.kill()
            self.helper.wait()
            self.start()
            return None
        return line.strip()

    def safe(self, kind):
        name = kind.GetName() if kind and kind.IsValid() else None
        # Pointers and references are a word, whatever they point to.
        if not name or name.endswith("*") or name.endswith("&"):
            return True
        if name not in self.known:
            if self.helper.poll() is not None:
                self.start()
            if not getattr(self.helper, "ready", False):
                self.helper.ready = self.answer() == "ready"
            try:
                self.helper.stdin.write(name + "\n")
                self.helper.stdin.flush()
                self.known[name] = self.answer() is not None
            except OSError:
                self.known[name] = False
        return self.known[name]

    def close(self):
        if self.helper and self.helper.poll() is None:
            self.helper.kill()


layouts = None


def guard_layouts(program):
    """Routes every size lldb is asked for through `Layouts`: a type it
    cannot lay out has size 0, which the Rust formatters' `Vec` shows as
    empty rather than reading elements of it."""
    global layouts
    layouts = Layouts(program)
    type_size = layouts.size
    value_size = lldb.SBValue.GetByteSize
    lldb.SBType.GetByteSize = lambda kind: type_size(kind) if layouts.safe(kind) else 0
    lldb.SBValue.GetByteSize = lambda value: value_size(value) if layouts.safe(value.GetType()) else 0
    providers = sys.modules.get("lldb_providers")
    vec = getattr(providers, "StdVecSyntheticProvider", None)
    if vec is not None:
        update = vec.update

        def guarded_update(self):
            update(self)
            if not self.element_type_size:
                self.length = 0

        vec.update = guarded_update


def render(value, depth=0, budget=None):
    """A value as the views show it: its name, type, text, and fields, at
    most `MAX_PARTS` of them in all, the rest counted as `more`."""
    if budget is None:
        budget = [MAX_PARTS]
    budget[0] -= 1
    if time.monotonic() > deadline[0]:
        return {"name": value.GetName() or "", "type": value.GetTypeName() or "", "value": None, "unread": True}
    if layouts is not None and not layouts.safe(value.GetType()):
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

# How far the walk for modules' values goes: values looked at, fields deep
# from a frame's variable, and the time it may take.
MAX_WALK = 600
MAX_WALK_DEPTH = 4
WALK_SECONDS = 1.0
# The most text a value's row shows.
MAX_ROW_TEXT = 200


class Values:
    """Each module's values, as reachable at a stop: from the variables of
    the stopped thread's frames in the workspace's code, through fields and
    what pointers lead to. A value belongs to the module defining its type
    (the outer type: a `Vec` of a module's values is not the module's, its
    elements are). Each is known by address and type, so a later stop tells
    which are new, changed, the same, or gone since this one."""

    def __init__(self, modules):
        self.modules = set(modules)
        self.last = {}

    def owner(self, type_name):
        """The workspace module defining the type named, if one does."""
        outer = type_name.split("<", 1)[0].strip().rstrip("*&").strip()
        segments = outer.split("::")
        for end in range(len(segments) - 1, 0, -1):
            module = "::".join(segments[:end])
            if module in self.modules:
                return module
        return None

    def walk(self, session, thread, roots=()):
        """The rows of the values reachable from the thread's frames in the
        workspace's code, and from `roots` (name, value pairs plugins give),
        breadth first, so every frame's variables are seen before any one
        value's depths use up the budget."""
        rows = {}
        seen = set()
        budget = MAX_WALK
        stop_at = time.monotonic() + WALK_SECONDS
        waiting = collections.deque()
        for frame in thread:
            if session.module_of(frame) is None:
                continue
            function = (frame.GetFunctionName() or "").split("::")[-1]
            variables = frame.GetVariables(True, True, False, True)
            for index in range(variables.GetSize()):
                variable = variables.GetValueAtIndex(index)
                waiting.append((variable, f"{function}:{variable.GetName()}", 0))
        for name, value in roots:
            waiting.append((value, name, 0))
        while waiting and budget > 0 and time.monotonic() < stop_at:
            value, path, depth = waiting.popleft()
            if not value.IsValid():
                continue
            budget -= 1
            kind = value.GetType()
            if layouts is not None and not layouts.safe(kind):
                continue
            if kind.IsPointerType() or kind.IsReferenceType():
                target = value.Dereference()
                if target.IsValid() and target.GetLoadAddress() not in (0, lldb.LLDB_INVALID_ADDRESS):
                    waiting.append((target, path, depth))
                continue
            address = value.GetLoadAddress()
            type_name = value.GetTypeName() or ""
            key = f"{address:x}:{type_name}" if address != lldb.LLDB_INVALID_ADDRESS else f"{path}:{type_name}"
            if key in seen:
                continue
            seen.add(key)
            module = self.owner(type_name)
            if module is not None:
                text = value.GetSummary() or value.GetValue() or ""
                rows[key] = {
                    "key": key,
                    "module": module,
                    "name": path,
                    "type": type_name,
                    "value": text[:MAX_ROW_TEXT] + ("…" if len(text) > MAX_ROW_TEXT else ""),
                    "address": address if address != lldb.LLDB_INVALID_ADDRESS else None,
                }
            if depth >= MAX_WALK_DEPTH:
                continue
            for index in range(value.GetNumChildren(MAX_CHILDREN)):
                child = value.GetChildAtIndex(index)
                name = child.GetName() or str(index)
                waiting.append((child, f"{path}[{name.strip('[]')}]" if name.startswith("[") else f"{path}.{name}", depth + 1))
        return rows

    def stop(self, session, thread):
        """Every module's rows at this stop, each marked against the last
        stop: new, modified, unchanged, or deleted (as it was then)."""
        rows = self.walk(session, thread)
        by_module = {}
        for key, row in rows.items():
            before = self.last.get(key)
            row["status"] = "new" if before is None else ("modified" if before["value"] != row["value"] else "unchanged")
            if row["status"] == "modified":
                row["before"] = before["value"]
            by_module.setdefault(row["module"], []).append(row)
        for key, row in self.last.items():
            if key not in rows:
                by_module.setdefault(row["module"], []).append(dict(row, status="deleted"))
        self.last = {key: {k: v for k, v in row.items() if k not in ("status", "before")} for key, row in rows.items()}
        return by_module


def load_rust_formatters(debugger, folder):
    """Rust's own lldb formatters, as `rust-lldb` loads them, from the
    toolchain the program is built with: they show a `Vec`'s elements, a
    `String`'s text, and an enum's variant, which lldb alone shows as raw
    fields."""
    try:
        sysroot = subprocess.run(
            ["rustc", "--print", "sysroot"], cwd=folder, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return
    scripts = os.path.join(sysroot, "lib", "rustlib", "etc")
    lookup = os.path.join(scripts, "lldb_lookup.py")
    commands = os.path.join(scripts, "lldb_commands")
    interpreter = debugger.GetCommandInterpreter()
    result = lldb.SBCommandReturnObject()
    # Importing registers them; older toolchains also have a commands file.
    if os.path.exists(lookup):
        interpreter.HandleCommand(f"command script import {json.dumps(lookup)}", result)
    if os.path.exists(commands):
        interpreter.HandleCommand(f"command source -s 1 {json.dumps(commands)}", result)
    bound_struct_summaries()


def bound_struct_summaries():
    """Makes the struct and tuple summaries of Rust's formatters shallow:
    they summarise every field, recursively, so one summary of a large struct
    (a renderer's state) never finished. Now two levels deep at most, six
    fields each, a field's own value preferred to its summary."""
    providers = sys.modules.get("lldb_providers")
    if providers is None or not hasattr(providers, "aggregate_field_summary"):
        return
    depth = [0]
    shown = 6

    def aggregate_field_summary(valobj, _dict):
        if depth[0] >= 2:
            return
        depth[0] += 1
        try:
            count = valobj.GetNumChildren(shown + 1)
            for index in range(min(count, shown)):
                child = valobj.GetChildAtIndex(index)
                if layouts is not None and not layouts.safe(child.GetType()):
                    yield "…"
                    continue
                summary = child.value
                if summary is None:
                    summary = child.summary
                yield "…" if summary is None else summary
            if count > shown:
                yield "…"
        finally:
            depth[0] -= 1

    providers.aggregate_field_summary = aggregate_field_summary
    bound_text(providers)


# The most text a string's summary reads.
MAX_TEXT = 256


def bound_text(providers):
    """Makes Rust's formatters read at most `MAX_TEXT` bytes of a string: they
    read whatever length a value claims, and a value not yet set up (a local
    before its first assignment) can claim billions, which read a byte at a
    time took minutes."""
    read_string = providers.read_string

    def text(process, address, length):
        """Up to `MAX_TEXT` bytes at `address` as text, marked when cut."""
        error = lldb.SBError()
        data = process.ReadMemory(address, min(length, MAX_TEXT), error) if address else None
        if not error.Success() or data is None:
            return "<error: cannot read it>"
        return data.decode("utf-8", "replace") + ("…" if length > MAX_TEXT else "")

    def bounded_read_string(process, address, length, error=None):
        if length <= MAX_TEXT:
            return read_string(process, address, length, error)
        return '"%s"' % text(process, address, length)

    def vec_to_string(vec):
        length = vec.GetNumChildren(MAX_TEXT + 1)
        return text(vec.GetProcess(), vec.GetChildAtIndex(0).GetLoadAddress(), length) if length else ""

    def str_summary(valobj, _dict):
        valobj = valobj.GetNonSyntheticValue()
        length = valobj.GetChildMemberWithName("length").GetValueAsUnsigned()
        if length == 0:
            return '""'
        start = valobj.GetChildMemberWithName("data_ptr").GetValueAsUnsigned()
        return '"%s"' % text(valobj.GetProcess(), start, length)

    providers.read_string = bounded_read_string
    providers.vec_to_string = vec_to_string
    providers.StdStrSummaryProvider = str_summary
    lookup = sys.modules.get("lldb_lookup")
    if lookup is not None:
        lookup.StdStrSummaryProvider = str_summary


def differences(before, after, path):
    """The fields that differ between two renderings of a value, as
    `{path, before, after}` with the texts each had, a field `before` lacks
    counting as new. Flags each changed node of `after` with `changed`."""
    found = []

    def walk(old, new, path):
        # Not read on one side, for lack of time: nothing to compare.
        if new.get("unread") or (old or {}).get("unread"):
            return False
        old_children = {child["name"]: child for child in (old or {}).get("children", [])}
        new_children = new.get("children", [])
        changed = False
        if old is None or (old.get("value") != new.get("value") and not new_children):
            # Only the fields themselves: a struct's summary changes with them.
            if len(found) < MAX_FIELDS:
                found.append({"path": path, "before": None if old is None else old.get("value"), "after": new.get("value")})
            changed = True
        for child in new_children:
            name = child["name"]
            child_path = path + name if name.startswith("[") else f"{path}.{name}"
            if walk(old_children.get(name) if old is not None else None, child, child_path) and old is not None:
                changed = True
        if changed:
            new["changed"] = True
        return changed

    walk(before, after, path)
    return found


MAX_GPU_CALLS = 400
# The largest buffer whose bytes are compared and shown (as in `metal.m`).
MAX_BUFFER_BYTES = 64 * 1024
# How many bytes of the program's shared buffers are compared at a stop.
MAX_COMPARED_BYTES = 16 * 1024 * 1024


class Gpu:
    """What the program asks Metal to do, from the log `metal.m` keeps in its
    memory, and its textures read back as images."""

    def __init__(self, session):
        self.session = session
        self.read = 0
        self.addresses = {}
        # Every texture and buffer seen, by id: as made, with its label.
        self.resources = {}
        # The bytes of each small buffer the CPU can read, as at the last
        # stop, to see what the program wrote into them; and, for those that
        # changed in the last step, what they held before it.
        self.bytes = {}
        self.before_bytes = {}
        # What was freed in the step being read.
        self.destroyed = []

    def address(self, name):
        """Where the recorder's variable `name` is, looked up in its own small
        library only, and once."""
        if name in self.addresses:
            return self.addresses[name]
        target = self.session.target
        for module in target.module_iter():
            if module.GetFileSpec().GetFilename() != "libvantage_metal.dylib":
                continue
            symbol = module.FindSymbol(name)
            address = symbol.GetStartAddress().GetLoadAddress(target) if symbol.IsValid() else lldb.LLDB_INVALID_ADDRESS
            if address != lldb.LLDB_INVALID_ADDRESS:
                self.addresses[name] = address
                return address
        return None

    def next_step(self):
        """Tells the recorder the program is about to run another step, so
        textures are copied again before the step first writes them."""
        address = self.address("vantage_metal_step")
        if address is None:
            return
        error = lldb.SBError()
        step = self.session.process.ReadUnsignedFromMemory(address, 8, error)
        if error.Success():
            self.session.process.WriteMemory(address, (step + 1).to_bytes(8, "little"), error)

    def read_unsigned(self, name):
        address = self.address(name)
        if address is None:
            return None
        error = lldb.SBError()
        value = self.session.process.ReadUnsignedFromMemory(address, 8, error)
        return value if error.Success() else None

    def since_last_stop(self):
        """The Metal calls made since the last stop, and every resource made
        so far; None when the recorder is not in the program."""
        length = self.read_unsigned("vantage_metal_log_length")
        log = self.read_unsigned("vantage_metal_log")
        if length is None or log is None:
            return None
        calls = []
        if length > self.read and log:
            error = lldb.SBError()
            data = self.session.process.ReadMemory(log + self.read, length - self.read, error)
            if error.Success():
                self.read = length
                for line in data.decode("utf-8", "replace").splitlines():
                    try:
                        calls.append(json.loads(line))
                    except ValueError:
                        continue
        self.destroyed = []
        for call in calls:
            self.learn(call)
        return {
            "calls": calls[:MAX_GPU_CALLS],
            "more": max(0, len(calls) - MAX_GPU_CALLS),
            "step": self.step_changes(calls),
            # Every texture and buffer made so far, so any can be named.
            "resources": self.resources,
            # Every texture made so far, to look at whatever the step wrote.
            "textures": [resource for resource in self.resources.values() if resource.get("kind") == "texture"],
        }

    def step_changes(self, calls):
        """What a step's calls did to the GPU's resources: the ids it created,
        those it wrote (by the GPU, or by the CPU into a buffer's bytes),
        those a compute pass was given and so may have written, and what it
        freed."""
        created, modified, possibly = [], [], []

        def add(into, id):
            if id and id not in into:
                into.append(id)

        for call in calls:
            op = call.get("op")
            if op in ("new texture", "new buffer"):
                add(created, call["id"])
            elif op == "render pass":
                # MTLStoreActionDontCare (0) throws the result away.
                for attachment in call.get("attachments", []):
                    if attachment.get("store") != 0:
                        add(modified, attachment["texture"]["id"])
            elif op in ("copy", "fill"):
                add(modified, call.get("to"))
            elif op == "write texture":
                add(modified, call["id"])
            elif op == "present" and call.get("frame"):
                add(modified, call["frame"]["id"])
            elif op == "bind":
                add(possibly, call["id"])
        for id in self.cpu_writes():
            add(modified, id)
        created_now = set(created)
        modified = [id for id in modified if id not in created_now]
        possibly = [id for id in possibly if id not in created_now and id not in modified]
        return {"created": created, "modified": modified, "possibly": possibly, "destroyed": self.destroyed}

    def cpu_writes(self):
        """The small buffers whose bytes the CPU can read that changed since
        the last stop, keeping what each held before."""
        self.before_bytes = {}
        changed = []
        budget = MAX_COMPARED_BYTES
        for id, resource in self.resources.items():
            contents = resource.get("contents")
            length = resource.get("length", 0)
            if resource.get("kind") != "buffer" or not contents or length > MAX_BUFFER_BYTES or length > budget:
                continue
            budget -= length
            error = lldb.SBError()
            data = self.session.process.ReadMemory(int(contents, 16), length, error)
            if not error.Success():
                continue
            previous = self.bytes.get(id)
            if previous is not None and previous != data:
                self.before_bytes[id] = previous
                changed.append(id)
            self.bytes[id] = data
        return changed

    def maker(self, stack):
        """The workspace module whose code made a resource: the first of the
        return addresses on the stack (the recorder's `stack`) in the
        workspace's code."""
        target = self.session.target
        for address in stack or []:
            # A return address points just after the call; the call's line
            # is the byte before it.
            resolved = target.ResolveLoadAddress(int(address, 16) - 1)
            entry = resolved.GetLineEntry()
            path = entry.GetFileSpec().fullpath
            if path:
                module = self.session.regions.module(path, entry.GetLine())
                if module:
                    return module
        return None

    def learn(self, call):
        op = call.get("op")
        if op == "destroy":
            gone = self.resources.pop(call["id"], None)
            self.bytes.pop(call["id"], None)
            if gone:
                self.destroyed.append(gone)
            return
        if op in ("new texture", "new buffer"):
            stack = call.pop("stack", None)
            self.resources[call["id"]] = dict(call, kind=op.split()[1], module=self.maker(stack))
        elif op == "label" and call["id"] in self.resources:
            self.resources[call["id"]]["label"] = call["label"]
        for texture in [attachment["texture"] for attachment in call.get("attachments", [])] + (
            [call["frame"]] if call.get("frame") else []
        ):
            known = self.resources.setdefault(texture["id"], dict(texture, kind="texture"))
            if texture.get("label"):
                known["label"] = texture["label"]

    def evaluate(self, expression):
        """`expression`, a call into the recorder, as an unsigned number; 0
        if it failed."""
        frame = self.session.thread().GetFrameAtIndex(0)
        options = lldb.SBExpressionOptions()
        options.SetLanguage(lldb.eLanguageTypeC)
        # The GPU's own threads must run for its work to finish.
        options.SetTryAllThreads(True)
        options.SetTimeoutInMicroSeconds(10_000_000)
        result = frame.EvaluateExpression(expression, options)
        return result.GetValueAsUnsigned(0) if result.GetError().Success() else 0

    def snapshot_bytes(self, address):
        """The bytes of buffer `address`, read through the recorder; None if
        it cannot be read."""
        length = self.evaluate(f"(unsigned long)vantage_metal_buffer_snapshot((unsigned long){address})")
        pixels = self.read_unsigned("vantage_metal_pixels")
        if not length or not pixels:
            return None
        error = lldb.SBError()
        data = self.session.process.ReadMemory(pixels, length, error)
        return data if error.Success() else None

    def buffer(self, id):
        """Sends buffer `id`'s bytes now, and what it held before the last
        step changed it, when it did."""
        resource = self.resources.get(id)
        if resource is None:
            send({"event": "buffer", "id": id, "error": "no such buffer"})
            return
        if resource.get("length", 0) > MAX_BUFFER_BYTES:
            send({"event": "buffer", "id": id, "error": f"too large to show ({resource['length']} bytes)"})
            return
        after = self.bytes.get(id) if resource.get("contents") else self.snapshot_bytes(int(id, 16))
        before = self.before_bytes.get(id)
        if before is None:
            copy = self.evaluate(f"(unsigned long)vantage_metal_before((unsigned long){int(id, 16)})")
            before = self.snapshot_bytes(copy) if copy else None
        send({
            "event": "buffer",
            "id": id,
            "after": after.hex() if after is not None else None,
            "before": before.hex() if before is not None else None,
        })

    def texture(self, id, before=False):
        """Reads texture `id` back, the GPU's work on it done, and sends its
        pixels; with `before`, what it held before the last step first
        wrote it."""
        thread = self.session.thread()
        frame = thread.GetFrameAtIndex(0)
        options = lldb.SBExpressionOptions()
        options.SetLanguage(lldb.eLanguageTypeC)
        # The GPU's own threads must run for its work to finish.
        options.SetTryAllThreads(True)
        options.SetTimeoutInMicroSeconds(10_000_000)
        address = int(id, 16)
        if before:
            found = frame.EvaluateExpression(f"(unsigned long)vantage_metal_before((unsigned long){address})", options)
            address = found.GetValueAsUnsigned(0) if found.GetError().Success() else 0
            if not address:
                send({"event": "texture", "id": id, "before": True, "error": "the step did not write it"})
                return
        result = frame.EvaluateExpression(f"(unsigned long)vantage_metal_snapshot((unsigned long){address})", options)
        per_row = result.GetValueAsUnsigned(0) if result.GetError().Success() else 0
        info = self.resources.get(id, {})
        if not per_row:
            reason = "it is only ever drawn to (a window's drawable)" if info.get("framebufferOnly") else (
                result.GetError().GetCString() or "Metal could not copy it")
            send({"event": "texture", "id": id, "before": before, "error": f"cannot read this texture: {reason}"})
            return
        length = self.read_unsigned("vantage_metal_pixels_length") or 0
        pixels = self.read_unsigned("vantage_metal_pixels")
        error = lldb.SBError()
        data = self.session.process.ReadMemory(pixels, length, error) if pixels and length else b""
        if not error.Success():
            send({"event": "texture", "id": id, "before": before, "error": error.GetCString() or "could not read its pixels"})
            return
        send({
            "event": "texture",
            "id": id,
            "before": before,
            "width": info.get("width"),
            "height": info.get("height"),
            "format": info.get("format"),
            "perRow": per_row,
            "pixels": base64.b64encode(data).decode("ascii"),
        })


class Session:
    def __init__(self, command):
        self.debugger = lldb.SBDebugger.Create()
        self.debugger.SetAsync(False)
        load_rust_formatters(self.debugger, command["cwd"])
        guard_layouts(command["program"])
        self.target = self.debugger.CreateTarget(command["program"])
        if not self.target.IsValid():
            raise RuntimeError("lldb could not load " + command["program"])
        self.regions = Regions(command["regions"])
        self.values = Values(region["module"] for region in command["regions"])
        self.skip = set(command.get("skip", []))
        self.breakpoints = {}  # module -> [SBBreakpoint]
        self.sources = {}  # path -> its lines, to tell the compiler's code
        self.wanted = set()  # modules to stop on entering
        # What the arguments of the module last entered pointed to, to show
        # what it changed when control leaves it.
        self.entered = []
        self.place_breakpoints()
        self.wanted = set(command.get("modules", []))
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
        # Vantage's Metal recorder (`metal.m`), when the server built it.
        if command.get("metal"):
            inserted = environment.get("DYLD_INSERT_LIBRARIES")
            environment["DYLD_INSERT_LIBRARIES"] = command["metal"] + (":" + inserted if inserted else "")
        info.SetEnvironmentEntries([f"{name}={value}" for name, value in environment.items()], False)
        self.gpu = Gpu(self)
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
        return 0 < line <= len(lines) and lines[line - 1].lstrip().startswith("#[")

    def enable(self, modules):
        for module, breakpoints in self.breakpoints.items():
            for breakpoint in breakpoints:
                breakpoint.SetEnabled(module in modules)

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

    def remember_entry(self, thread, module):
        """What a module being entered could change: what its arguments point
        to, and the variables of the code that called it."""
        frame = thread.GetFrameAtIndex(0)
        targets = []
        for value in frame.GetVariables(True, False, False, True):
            kind = value.GetType()
            target = value.Dereference() if kind.IsReferenceType() or kind.IsPointerType() else None
            if target is None or not target.IsValid() or target.GetLoadAddress() == lldb.LLDB_INVALID_ADDRESS:
                continue
            before = render(target)
            # Named as the value read back when the module is left is.
            before["name"] = value.GetName()
            targets.append((value.GetName(), target.GetLoadAddress(), target.GetType(), before))
        self.entered.append({"module": module, "targets": targets})

    def changes(self, left, frame):
        """What module `left` changed, now that control is back in `frame`: in
        what its arguments point to, each before and after, with the fields
        that changed listed and flagged in the after; and the variables here.
        (A value it returned is stored in a variable here only after the
        stop, so comparing them showed little, and reading them all at every
        entry cost seconds in a large program.)"""
        entry = None
        while self.entered:
            candidate = self.entered.pop()
            if candidate["module"] == left:
                entry = candidate
                break
        if entry is None:
            return [], variables(frame, locals=True)
        changed = []
        for name, address, kind, before in entry["targets"]:
            now = self.target.CreateValueFromAddress(name, lldb.SBAddress(address, self.target), kind)
            after = render(now)
            fields = differences(before, after, name)
            if fields:
                changed.append({"name": name, "before": before, "after": after, "fields": fields})
        return changed, variables(frame, locals=True)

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

    def handle_interrupt(self, stop_on=None):
        """After any stop: a pause is reported where it is, and True returned;
        an interrupt to take new breakpoints arms them (for `stop_on`, the
        modules a continue stops on, when that is the wanted ones)."""
        reason, self.interrupt = self.interrupt, None
        if reason == "rearm" and stop_on is not None:
            stop_on.clear()
            stop_on.update(self.wanted)
            self.enable(stop_on)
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
        send({"event": "stopped", "crossing": "pause", "module": None, "from": None, "stack": [], "values": [],
              "gpu": self.gpu.since_last_stop()})

    def resume(self):
        """Lets the program run on, until it next stops."""
        self.pinned = None
        self.running = True
        self.process.Continue()
        self.running = False

    def report(self, thread, crossing, returned=None, left=None, returning=None, frame_index=0):
        """A stop where control crossed into a module (`down`), or back into
        one from `left` (`up`), or where a pause found it (`pause`)."""
        started = time.monotonic()
        deadline[0] = started + READ_SECONDS
        frame = thread.GetFrameAtIndex(frame_index)
        stack = self.stack(thread)
        event = {
            "event": "stopped",
            "crossing": crossing,
            "module": stack[0]["module"] if stack else None,
            "from": left if crossing == "up" else self.caller_module(thread),
            "stack": stack,
            # Going up, the function of the module left that returned.
            "returning": returning,
            # What the program asked Metal to do since the last stop.
            "gpu": self.gpu.since_last_stop(),
        }
        if crossing == "up":
            event["changed"], event["values"] = self.changes(left, frame)
            event["returned"] = returned
        elif crossing == "pause":
            event["from"] = None
            event["values"] = variables(frame, locals=True)
        else:
            event["values"] = variables(frame)
            self.remember_entry(thread, event["module"])
        # Every module's values, against the last stop.
        event["modules"] = self.values.stop(self, thread)
        # How long reading the stop took, while the program waited.
        event["took"] = round(time.monotonic() - started, 3)
        deadline[0] = float("inf")
        send(event)

    def run_to_crossing(self, stop_on, resume=True):
        """Continues until control enters a module in `stop_on` from another
        one, or a pause; without `resume`, the stop the process is at counts
        too. `stop_on` follows the wanted modules when it is them."""
        following = stop_on is self.wanted
        stop_on = set(stop_on)
        self.enable(stop_on)
        while True:
            if resume:
                self.resume()
            resume = True
            if self.exited():
                return
            thread = self.thread()
            if self.interrupted(thread):
                if self.handle_interrupt(stop_on if following else None):
                    return
                continue
            module = self.module_of(thread.GetFrameAtIndex(0))
            if module is not None and module != self.caller_module(thread) and module in stop_on:
                self.report(thread, "down")
                return

    def step(self):
        """Runs until control leaves the current module, up or down."""
        thread = self.thread()
        current = self.module_of(thread.GetFrameAtIndex(0))
        frames = list(thread)
        # The outermost frame of the current module's run of frames.
        outermost = 0
        for index, frame in enumerate(frames):
            module = self.module_of(frame)
            if module == current:
                outermost = index
            elif module is not None:
                break
        self.enable(set(self.breakpoints) - {current})
        returning = frames[outermost].GetFunctionName()
        error = lldb.SBError()
        self.pinned = None
        self.running = True
        thread.StepOutOfFrame(frames[outermost], error)
        self.running = False
        while True:
            if self.exited():
                return
            thread = self.thread()
            if self.interrupted(thread):
                if self.handle_interrupt():
                    return
                self.resume()
                continue
            module = self.module_of(thread.GetFrameAtIndex(0))
            if thread.GetStopReason() == lldb.eStopReasonBreakpoint:
                if module is not None and module != self.caller_module(thread):
                    self.report(thread, "down")
                    return
                self.resume()
                continue
            if module is None:
                # Returned into code outside the workspace, such as `main` or
                # an event loop, which may call into this module again: on to
                # where control enters another one.
                self.run_to_crossing(set(self.breakpoints) - {current})
                return
            self.report(thread, "up", self.returned(thread), left=current, returning=returning)
            return

    def returned(self, thread):
        value = thread.GetStopReturnValue()
        if not value.IsValid():
            return None
        if value.GetType().IsAggregateType():
            # Rust returns these through memory lldb cannot find afterwards.
            return {"name": "returned", "type": value.GetTypeName(), "value": "not readable: returned through memory"}
        return render(value)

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
        if layouts is not None:
            layouts.close()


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
                    current.wanted = set(command.get("modules", []))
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
                session.run_to_crossing(session.wanted)
            elif session is None:
                send({"event": "error", "message": "no program is running"})
            elif kind == "continue":
                session.gpu.next_step()
                session.run_to_crossing(session.wanted)
            elif kind == "step":
                session.gpu.next_step()
                session.step()
            elif kind == "memory":
                session.memory(command["address"], command["size"])
            elif kind == "buffer":
                session.gpu.buffer(command["id"])
            elif kind == "texture":
                session.gpu.texture(command["id"], command.get("before", False))
            elif kind == "stop":
                session.stop()
                send({"event": "exited", "code": None})
                return
        except Exception as error:  # Reported, and the session goes on.
            send({"event": "error", "message": str(error)})
    end()


if __name__ == "__main__":
    main()
