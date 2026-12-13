"""Vantage's Metal plugin: what a program asks Metal to do, for any program
on macOS that uses Metal, whatever made the calls (wgpu, another library,
or Metal used directly).

The program runs with `metal.m`'s recorder injected (DYLD_INSERT_LIBRARIES),
which hooks Metal through the Objective-C runtime and logs each call to
memory. At each stop this plugin reads the log since the last stop, keeps
every texture and buffer the program has made, works out what the step
created, modified, and destroyed, and reads textures and buffers back, each
before and after the step, on request."""

import base64
import json

import lldb

# The debugger's adapter, which loads this plugin (`send`, `language`).
vantage = None


MAX_GPU_CALLS = 400
# The largest buffer whose bytes are compared and shown (as in `metal.m`).
MAX_BUFFER_BYTES = 64 * 1024
# How many bytes of the program's shared buffers are compared at a stop.
MAX_COMPARED_BYTES = 16 * 1024 * 1024


# Metal's pixel formats (MTLPixelFormat) by the plain names the page reads,
# which plugins for other APIs share.
FORMATS = {
    70: "rgba8",
    71: "rgba8-srgb",
    80: "bgra8",
    81: "bgra8-srgb",
    115: "rgba16f",
    55: "r32f",
    252: "depth32f",
}


def plain(resource):
    """`resource` as the page reads it, whatever API made it: a texture's
    format by name, and why it cannot be read, if it cannot."""
    if resource.get("kind") != "texture":
        return
    if isinstance(resource.get("format"), int):
        number = resource["format"]
        resource["format"] = FORMATS.get(number, f"Metal format {number}")
    if resource.get("framebufferOnly"):
        resource["unreadable"] = "only drawn to; Metal keeps it unreadable"
    elif resource.get("presentedTo"):
        resource["unreadable"] = "presented; the window holds it until it gives it back for a later frame"
    else:
        resource.pop("unreadable", None)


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
        # Which command buffer each encoder records into, and the writes
        # recorded into command buffers not yet committed: the GPU runs a
        # write only once its command buffer is committed, so until then it
        # is pending. (Metal records only into uncommitted command buffers,
        # and reuses their objects, so a buffer's address says nothing of
        # whether it was committed before.)
        self.encoders = {}
        self.waiting = {}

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
                # Each call with where its line starts in the log, for
                # plugins relating calls to their own (see `log_position`).
                offset = self.read
                for line in data.split(b"\n"):
                    start, offset = offset, offset + len(line) + 1
                    try:
                        call = json.loads(line.decode("utf-8", "replace"))
                    except ValueError:
                        continue
                    call["offset"] = start
                    calls.append(call)
                self.read = length
        self.destroyed = []
        for call in calls:
            self.learn(call)
        for resource in self.resources.values():
            plain(resource)
        # Every call of the step, for other plugins (wgpu's) to read.
        self.calls = calls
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
        those written (by the GPU, or by the CPU into a buffer's bytes),
        those written by commands the program has not yet committed, so the
        GPU has not run them (`pending`; they count as written at the stop
        where they are committed), those a compute pass was given and so may
        have written, and what it freed."""
        created, modified, possibly = [], [], []

        def add(into, id):
            if id and id not in into:
                into.append(id)

        # Writes recorded in this step into command buffers not committed.
        recorded = []

        def written(commands, id):
            """A GPU write, in command buffer `commands`."""
            if commands is None:
                add(modified, id)
            else:
                self.waiting.setdefault(commands, [])
                add(self.waiting[commands], id)
                add(recorded, id)

        for call in calls:
            op = call.get("op")
            if call.get("encoder") and call.get("commands"):
                self.encoders[call["encoder"]] = call["commands"]
            commands = call.get("commands") or self.encoders.get(call.get("encoder"))
            if op in ("new texture", "new buffer"):
                add(created, call["id"])
            elif op == "render pass":
                # MTLStoreActionDontCare (0) throws the result away.
                for attachment in call.get("attachments", []):
                    if attachment.get("store") != 0:
                        written(commands, attachment["texture"]["id"])
            elif op in ("copy", "fill"):
                written(commands, call.get("to"))
            elif op == "write texture":
                # From the CPU: done at once.
                add(modified, call["id"])
            elif op == "commit":
                # What it wrote is the GPU's to run now.
                for id in self.waiting.pop(call["commands"], []):
                    add(modified, id)
            elif op == "bind":
                add(possibly, call["id"])
        for id in self.cpu_writes():
            add(modified, id)
        # Pending only in the step that recorded the write: until the step
        # that commits it, nothing more happens to it.
        waiting = {id for ids in self.waiting.values() for id in ids}
        pending = [id for id in recorded if id in waiting and id not in modified]
        created_now = set(created)
        modified = [id for id in modified if id not in created_now]
        possibly = [id for id in possibly if id not in created_now and id not in modified]
        return {"created": created, "modified": modified, "pending": pending, "possibly": possibly, "destroyed": self.destroyed}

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
        """Where the workspace's code made a resource: the module, file and
        line of the first of the return addresses on the stack (the
        recorder's `stack`) in the workspace's code; None if none is."""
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
                    return {"module": module, "file": path, "line": entry.GetLine()}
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
            made = self.maker(stack) or {}
            self.resources[call["id"]] = dict(call, kind=op.split()[1], module=made.get("module"), made=made or None)
        elif op == "drawable":
            # A window's texture, which the system makes and reuses: its
            # maker is the program's code that asked for it.
            stack = call.pop("stack", None)
            known = self.resources.setdefault(call["id"], dict(call, kind="texture"))
            known.update({key: value for key, value in call.items() if key != "op"}, kind="texture", drawable=True)
            made = self.maker(stack)
            if made:
                known["module"] = made["module"]
                known["made"] = made
            # Back from the window for a new frame: readable again, and
            # its copy as last presented is of an older frame.
            known.pop("presentedTo", None)
            known.pop("standIn", None)
            # The window takes turns between a few textures; the one it gave
            # last is the window's texture now, the others hidden.
            for other_id, other in self.resources.items():
                if other.get("drawable"):
                    other["hidden"] = other_id != call["id"]
        elif op == "label" and call["id"] in self.resources:
            self.resources[call["id"]]["label"] = call["label"]
        for texture in [attachment["texture"] for attachment in call.get("attachments", [])] + (
            [call["frame"]] if call.get("frame") else []
        ):
            known = self.resources.setdefault(texture["id"], dict(texture, kind="texture"))
            if texture.get("label"):
                known["label"] = texture["label"]
        # Vantage's copy of a frame as presented is no resource of the
        # program's: hidden, and standing in for the drawable it copies,
        # whose images (now, and before the step) are read from it. The
        # recorder keeps what the copy held before each step's present, the
        # frame shown before, so the drawable compares as frames shown.
        if op == "present" and call.get("frame") and call.get("drawable"):
            self.resources[call["frame"]["id"]]["hidden"] = True
            # One copy is kept, of the frame shown last: no other drawable
            # stands on it any more.
            for other in self.resources.values():
                if other.get("standIn", {}).get("texture") == call["frame"]["id"]:
                    other.pop("standIn")
            drawable = self.resources.get(call["drawable"])
            if drawable is not None:
                drawable["standIn"] = {"texture": call["frame"]["id"], "note": "* frames as presented to the window"}
                # Reading the texture itself now gives whatever the window
                # has in it, so it is not read until it comes back.
                drawable["presentedTo"] = True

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
            vantage.send({"event": "buffer", "id": id, "error": "no such buffer"})
            return
        if resource.get("length", 0) > MAX_BUFFER_BYTES:
            vantage.send({"event": "buffer", "id": id, "error": f"too large to show ({resource['length']} bytes)"})
            return
        after = self.bytes.get(id) if resource.get("contents") else self.snapshot_bytes(int(id, 16))
        before = self.before_bytes.get(id)
        if before is None:
            copy = self.evaluate(f"(unsigned long)vantage_metal_before((unsigned long){int(id, 16)})")
            before = self.snapshot_bytes(copy) if copy else None
        vantage.send({
            "event": "buffer",
            "id": id,
            "after": after.hex() if after is not None else None,
            "before": before.hex() if before is not None else None,
        })

    def texture(self, id, before=False, thumbnail=0):
        """Reads texture `id` back, the GPU's work on it done, and sends its
        pixels; with `before`, what it held before the last step first
        wrote it; with `thumbnail`, a copy at most that many pixels on its
        longer side."""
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
                vantage.send({"event": "texture", "id": id, "before": True, "error": "the step did not write it"})
                return
        call = (f"vantage_metal_thumbnail((unsigned long){address}, (unsigned long){int(thumbnail)})" if thumbnail
                else f"vantage_metal_snapshot((unsigned long){address})")
        result = frame.EvaluateExpression(f"(unsigned long){call}", options)
        per_row = result.GetValueAsUnsigned(0) if result.GetError().Success() else 0
        info = self.resources.get(id, {})
        if not per_row:
            reason = "it is only ever drawn to (a window's drawable)" if info.get("framebufferOnly") else (
                result.GetError().GetCString() or "Metal could not copy it")
            vantage.send({"event": "texture", "id": id, "before": before, "error": f"cannot read this texture: {reason}"})
            return
        length = self.read_unsigned("vantage_metal_pixels_length") or 0
        pixels = self.read_unsigned("vantage_metal_pixels")
        error = lldb.SBError()
        data = self.session.process.ReadMemory(pixels, length, error) if pixels and length else b""
        if not error.Success():
            vantage.send({"event": "texture", "id": id, "before": before, "error": error.GetCString() or "could not read its pixels"})
            return
        width, height = info.get("width"), info.get("height")
        if thumbnail:
            width = self.read_unsigned("vantage_metal_thumbnail_width") or width
            height = self.read_unsigned("vantage_metal_thumbnail_height") or height
        vantage.send({
            "event": "texture",
            "id": id,
            "before": before,
            "thumbnail": bool(thumbnail),
            "width": width,
            "height": height,
            "format": info.get("format"),
            "perRow": per_row,
            "pixels": base64.b64encode(data).decode("ascii"),
        })


class Plugin:
    """The plugin as the adapter sees it (see `Plugin` in `adapter.py`).
    Other plugins reach it through the session's plugins, by `name`: its
    `gpu` holds the resources, the step's `calls` (each with its `offset`
    in the log), and `log_position()`."""

    name = "metal"

    def __init__(self, session, config):
        self.library = config.get("library")
        self.gpu = Gpu(session)
        self.gpu.calls = []

    @staticmethod
    def applies(target, config):
        return bool(config.get("library"))

    def environment(self):
        return {"DYLD_INSERT_LIBRARIES": self.library}

    def log_position(self):
        """How long the recorder's log is now: calls logged from here on
        are later than whatever the program is doing at this moment."""
        return self.gpu.read_unsigned("vantage_metal_log_length") or 0

    def resumed(self):
        self.gpu.next_step()

    def stop(self, event):
        event["gpu"] = self.gpu.since_last_stop()

    def command(self, command):
        kind = command.get("cmd")
        if kind == "buffer":
            self.gpu.buffer(command["id"])
        elif kind == "texture":
            self.gpu.texture(command["id"], command.get("before", False), command.get("thumbnail", 0))
        else:
            return False
        return True
