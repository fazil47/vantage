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
# The largest buffer whose bytes are compared (as in `metal.m`).
MAX_BUFFER_BYTES = 64 * 1024
# The largest buffer read back to be shown (as in `metal.m`).
MAX_READ_BYTES = 4 * 1024 * 1024
# The most draws kept for each buffer they read.
MAX_DRAWS = 200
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


def vertex_format(number):
    """Metal's vertex format `number` (MTLVertexFormat) as the page reads it:
    each component's type, how many there are, whether integers are
    normalized to 0..1 (or -1..1), and its name as wgpu names it."""
    scalar = {
        **{n: ("u8", c, False) for n, c in ((45, 1), (1, 2), (2, 3), (3, 4))},
        **{n: ("i8", c, False) for n, c in ((46, 1), (4, 2), (5, 3), (6, 4))},
        **{n: ("u8", c, True) for n, c in ((47, 1), (7, 2), (8, 3), (9, 4), (42, 4))},
        **{n: ("i8", c, True) for n, c in ((48, 1), (10, 2), (11, 3), (12, 4))},
        **{n: ("u16", c, False) for n, c in ((49, 1), (13, 2), (14, 3), (15, 4))},
        **{n: ("i16", c, False) for n, c in ((50, 1), (16, 2), (17, 3), (18, 4))},
        **{n: ("u16", c, True) for n, c in ((51, 1), (19, 2), (20, 3), (21, 4))},
        **{n: ("i16", c, True) for n, c in ((52, 1), (22, 2), (23, 3), (24, 4))},
        **{n: ("f16", c, False) for n, c in ((53, 1), (25, 2), (26, 3), (27, 4))},
        **{n: ("f32", c, False) for n, c in ((28, 1), (29, 2), (30, 3), (31, 4))},
        **{n: ("i32", c, False) for n, c in ((32, 1), (33, 2), (34, 3), (35, 4))},
        **{n: ("u32", c, False) for n, c in ((36, 1), (37, 2), (38, 3), (39, 4))},
    }.get(number)
    if scalar is None:
        return {"name": f"Metal vertex format {number}"}
    kind, count, normalized = scalar
    base = {"f32": "float32", "f16": "float16"}.get(kind) or (
        ("unorm" if kind[0] == "u" else "snorm") if normalized else ("uint" if kind[0] == "u" else "sint")
    ) + kind[1:]
    name = base + (f"x{count}" if count > 1 else "") + ("-bgra" if number == 42 else "")
    return {"type": kind, "count": count, "normalized": normalized, "bgra": number == 42, "name": name}


PRIMITIVES = {0: "point", 1: "line", 2: "line-strip", 3: "triangle", 4: "triangle-strip"}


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
        # The buffer-to-buffer copies in command buffers not yet committed,
        # to show what a buffer will hold once they run.
        self.copies = {}
        # Each render pipeline's vertex layout, and for each buffer the
        # latest step's draws that read it (as vertices or as indices).
        self.pipelines = {}
        self.draws = {}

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
        # Draws and pipelines reach the page with the buffers they read.
        listed = [call for call in calls if call.get("op") not in ("draw", "pipeline")]
        return {
            "calls": listed[:MAX_GPU_CALLS],
            "more": max(0, len(listed) - MAX_GPU_CALLS),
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

        drawn = {}
        for call in calls:
            op = call.get("op")
            if op == "draw":
                draw = self.described_draw(call)
                for id in {buffer["id"] for buffer in (draw or {}).get("buffers", [])} | {(draw or {}).get("index", {}).get("id")} - {None}:
                    drawn.setdefault(id, []).append(draw)
                continue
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
                if op == "copy" and commands is not None and "toOffset" in call:
                    self.copies.setdefault(commands, []).append(call)
            elif op == "write texture":
                # From the CPU: done at once.
                add(modified, call["id"])
            elif op == "commit":
                # What it wrote is the GPU's to run now.
                for id in self.waiting.pop(call["commands"], []):
                    add(modified, id)
                self.copies.pop(call["commands"], None)
            elif op == "bind":
                add(possibly, call["id"])
        for id, draws in drawn.items():
            self.draws[id] = draws[:MAX_DRAWS]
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

    def described_draw(self, call):
        """Draw `call` as the page reads it: what it draws (`primitive`),
        from which vertices (`start`, or `index` into the vertex buffers,
        offset by `baseVertex`), and each vertex buffer's layout; None for a
        pipeline that reads no vertex buffers."""
        pipeline = self.pipelines.get(call.get("pipeline"))
        if pipeline is None:
            return None
        buffers = []
        for index, layout in pipeline["layouts"].items():
            bound = call.get("buffers", {}).get(index)
            if not bound:
                continue
            buffers.append({
                "id": bound[0], "offset": bound[1], "stride": layout["stride"], "perInstance": layout["step"] == 2,
                "attributes": [
                    {"location": attribute["location"], "name": attribute.get("name") or None,
                     "format": vertex_format(attribute["format"]), "offset": attribute["offset"]}
                    for attribute in pipeline["attributes"] if str(attribute["buffer"]) == index
                ],
            })
        if not buffers:
            return None
        draw = {
            "pipeline": pipeline.get("label") or pipeline["id"], "pipelineId": pipeline["id"],
            "primitive": PRIMITIVES.get(call.get("primitive"), "triangle"),
            "count": call.get("count", 0), "instances": call.get("instances", 1), "buffers": buffers,
        }
        if call.get("indices"):
            draw["index"] = {"id": call["indices"], "type": "u32" if call.get("indexType") == 1 else "u16", "offset": call.get("indexOffset", 0)}
            draw["baseVertex"] = call.get("baseVertex", 0)
        else:
            draw["start"] = call.get("start", 0)
        return draw

    def read_range(self, id, offset, length):
        """`length` bytes of buffer `id` from `offset`, as it holds them now;
        None if they cannot be read."""
        resource = self.resources.get(id) or {}
        if resource.get("contents"):
            error = lldb.SBError()
            data = self.session.process.ReadMemory(int(resource["contents"], 16) + offset, length, error)
            return data if error.Success() else None
        whole = self.snapshot_bytes(int(id, 16))
        return whole[offset:offset + length] if whole is not None and len(whole) >= offset + length else None

    def once_submitted(self, id, now):
        """What buffer `id` will hold once the copies into it that wait for
        their command buffer's commit run, from what it holds `now` and what
        their sources hold; None if none wait, or a source cannot be read."""
        copies = sorted(
            (copy for waiting in self.copies.values() for copy in waiting if copy["to"] == id),
            key=lambda copy: copy.get("n", 0),
        )
        if not copies or now is None:
            return None
        after = bytearray(now)
        for copy in copies:
            data = self.read_range(copy["from"], copy["fromOffset"], copy["bytes"])
            if data is None or copy["toOffset"] + len(data) > len(after):
                return None
            after[copy["toOffset"]:copy["toOffset"] + len(data)] = data
        return bytes(after)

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
        if op == "pipeline":
            self.pipelines[call["id"]] = call
            return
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
        # With what plugins for the libraries drawing know of their
        # positions (`positions`: which way y points, in what space).
        draws = [
            dict(draw, positions=self.pipelines.get(draw["pipelineId"], {}).get("positions"))
            for draw in self.draws.get(id, []) if draw
        ]
        if resource.get("length", 0) > MAX_READ_BYTES:
            vantage.send({"event": "buffer", "id": id, "draws": draws, "error": f"too large to show ({resource['length']} bytes)"})
            return
        if resource.get("contents") and resource.get("length", 0) <= MAX_BUFFER_BYTES:
            after = self.bytes.get(id)
        else:
            after = self.snapshot_bytes(int(id, 16))
        # Copies into it wait for a submit: it holds what it held until then.
        submitted = self.once_submitted(id, after)
        if submitted is not None:
            before, after = after, submitted
        else:
            before = self.before_bytes.get(id)
            if before is None:
                copy = self.evaluate(f"(unsigned long)vantage_metal_before((unsigned long){int(id, 16)})")
                before = self.snapshot_bytes(copy) if copy else None
        vantage.send({
            "event": "buffer",
            "id": id,
            "after": after.hex() if after is not None else None,
            "before": before.hex() if before is not None else None,
            "submitted": submitted is not None,
            "draws": draws,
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
