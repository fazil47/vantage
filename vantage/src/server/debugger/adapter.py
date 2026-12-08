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
  {"cmd": "step"}      to the next crossing out of the current module:
                       up to its caller, or down into another module
  {"cmd": "memory", "address", "size"}
  {"cmd": "stop"}

Events: started, stopped, memory, exited, error.
"""

import json
import os
import re
import signal
import sys

import lldb

MAX_CHILDREN = 32
MAX_DEPTH = 3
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


def render(value, depth=0):
    """A value as the views show it: its name, type, text, and fields."""
    text = value.GetSummary() or value.GetValue()
    entry = {
        "name": value.GetName() or "",
        "type": value.GetTypeName() or "",
        "value": text,
        "address": value.GetLoadAddress() if value.GetLoadAddress() != lldb.LLDB_INVALID_ADDRESS else None,
        "size": value.GetByteSize(),
    }
    count = value.GetNumChildren()
    if count and depth < MAX_DEPTH:
        entry["children"] = [
            render(value.GetChildAtIndex(index), depth + 1)
            for index in range(min(count, MAX_CHILDREN))
        ]
        if count > MAX_CHILDREN:
            entry["more"] = count - MAX_CHILDREN
    return entry


class Session:
    def __init__(self, command):
        self.debugger = lldb.SBDebugger.Create()
        self.debugger.SetAsync(False)
        self.target = self.debugger.CreateTarget(command["program"])
        if not self.target.IsValid():
            raise RuntimeError("lldb could not load " + command["program"])
        self.regions = Regions(command["regions"])
        self.skip = set(command.get("skip", []))
        self.breakpoints = {}  # module -> [SBBreakpoint]
        self.wanted = set()  # modules to stop on entering
        # What the arguments of the module last entered pointed to, to show
        # what it changed when control leaves it.
        self.entered = []
        self.place_breakpoints()
        info = lldb.SBLaunchInfo(command.get("args", []))
        info.SetWorkingDirectory(command["cwd"])
        # The program gets the server's environment, as it would run from the
        # same shell (a quint-connect test finds `quint` on its PATH); lldb
        # otherwise starts it with none. Not this adapter's own Python path.
        info.SetEnvironmentEntries(
            [f"{name}={value}" for name, value in os.environ.items() if name != "PYTHONPATH"], False
        )
        output = command["output"]
        info.AddOpenFileAction(0, "/dev/null", True, False)
        info.AddOpenFileAction(1, output, False, True)
        info.AddOpenFileAction(2, output, False, True)
        error = lldb.SBError()
        self.process = self.target.Launch(info, error)
        if not error.Success():
            raise RuntimeError(error.GetCString() or "could not launch")

    def place_breakpoints(self):
        # Only the workspace's crates' functions, by name: the crate's own
        # (`app::run`), its types' impls (`<app::World as Debug>::fmt`), and
        # its traits' impls (`<Vec<T> as app::Store>::put`). Asking for every
        # function takes minutes on a binary with large dependencies.
        crates = sorted({region["module"].split("::")[0] for region in self.regions.regions})
        names = "|".join(re.escape(name) for name in crates)
        pattern = rf"^<?({names})::| as ({names})::"
        seen = set()
        for context in self.target.FindGlobalFunctions(pattern, 0, lldb.eMatchTypeRegex):
            function = context.GetFunction()
            if not function.IsValid() or function.GetName() in self.skip:
                continue
            start = function.GetStartAddress()
            entry = start.GetLineEntry()
            path = entry.GetFileSpec().fullpath
            if not path:
                continue
            module = self.regions.module(path, entry.GetLine())
            if module is None or start.GetFileAddress() in seen:
                continue
            seen.add(start.GetFileAddress())
            # Past the prologue, the arguments are in place.
            address = lldb.SBAddress(
                start.GetSection(), start.GetOffset() + function.GetPrologueByteSize()
            )
            breakpoint = self.target.BreakpointCreateBySBAddress(address)
            self.breakpoints.setdefault(module, []).append(breakpoint)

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

    def remember_arguments(self, frame):
        """What the arguments of a module being entered point to."""
        self.entered = []
        for value in frame.GetVariables(True, False, False, True):
            target = value.Dereference() if value.GetType().IsReferenceType() or value.GetType().IsPointerType() else None
            if target is None or not target.IsValid() or target.GetLoadAddress() == lldb.LLDB_INVALID_ADDRESS:
                continue
            before = render(target)
            # Named as the value read back when the module is left is.
            before["name"] = value.GetName()
            self.entered.append((value.GetName(), target.GetLoadAddress(), target.GetType(), before))

    def changes(self):
        """What the module left changed: each argument whose target differs now."""
        changed = []
        for name, address, kind, before in self.entered:
            now = self.target.CreateValueFromAddress(name, lldb.SBAddress(address, self.target), kind)
            after = render(now)
            if json.dumps(after, sort_keys=True) != json.dumps(before, sort_keys=True):
                changed.append({"name": name, "before": before, "after": after})
        return changed

    def report(self, thread, crossing, returned=None, left=None):
        """A stop where control crossed into a module (`down`), or back into
        one from `left` (`up`)."""
        frame = thread.GetFrameAtIndex(0)
        stack = self.stack(thread)
        event = {
            "event": "stopped",
            "crossing": crossing,
            "module": stack[0]["module"] if stack else None,
            "from": left if crossing == "up" else self.caller_module(thread),
            "stack": stack,
        }
        if crossing == "up":
            event["values"] = [render(value) for value in frame.GetVariables(True, True, False, True)]
            event["changed"] = self.changes()
            event["returned"] = returned
        else:
            event["values"] = [render(value) for value in frame.GetVariables(True, False, False, True)]
            self.remember_arguments(frame)
        send(event)

    def run_to_crossing(self, stop_on, resume=True):
        """Continues until control enters a module in `stop_on` from another
        one; without `resume`, the stop the process is at counts too."""
        self.enable(stop_on)
        while True:
            if resume:
                self.process.Continue()
            resume = True
            if self.exited():
                return
            thread = self.thread()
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
        error = lldb.SBError()
        thread.StepOutOfFrame(frames[outermost], error)
        while True:
            if self.exited():
                return
            thread = self.thread()
            module = self.module_of(thread.GetFrameAtIndex(0))
            if thread.GetStopReason() == lldb.eStopReasonBreakpoint:
                if module is not None and module != self.caller_module(thread):
                    self.report(thread, "down")
                    return
                self.process.Continue()
                continue
            if module is None:
                # Returned into code outside the workspace, such as `main` or
                # an event loop, which may call into this module again: on to
                # where control enters another one.
                self.run_to_crossing(set(self.breakpoints) - {current})
                return
            self.report(thread, "up", self.returned(thread), left=current)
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


def main():
    session = None

    def end(*_):
        if session is not None:
            session.stop()
        sys.exit(0)

    signal.signal(signal.SIGTERM, end)
    for line in sys.stdin:
        try:
            command = json.loads(line)
            kind = command.get("cmd")
            if kind == "start":
                session = Session(command)
                send({"event": "started", "pid": session.process.GetProcessID()})
                # To the first entry into the workspace's code. Launching
                # already stops at the first breakpoint it reaches.
                session.run_to_crossing(set(session.breakpoints), resume=False)
            elif session is None:
                send({"event": "error", "message": "no program is running"})
            elif kind == "breakpoints":
                session.wanted = set(command.get("modules", []))
            elif kind == "continue":
                session.run_to_crossing(session.wanted)
            elif kind == "step":
                session.step()
            elif kind == "memory":
                session.memory(command["address"], command["size"])
            elif kind == "stop":
                session.stop()
                send({"event": "exited", "code": None})
                return
        except Exception as error:  # Reported, and the session goes on.
            send({"event": "error", "message": str(error)})
    end()


if __name__ == "__main__":
    main()
