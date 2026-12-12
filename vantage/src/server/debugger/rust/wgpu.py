"""Vantage's wgpu plugin: which of the GPU's resources the program made
through wgpu, and which wgpu made for itself (staging buffers, zeroing
buffers, and the like), on top of the Metal plugin.

The program's own resources are those wgpu makes when the program calls
`Device::create_buffer` or `Device::create_texture`: a breakpoint there
notes where the Metal recorder's log is, and the first resource made after
it is the program's. Every other resource made while the program used wgpu
is wgpu's own, grouped as such for the page to fold away.

It also tells which of the program's values each resource is: a
`wgpu::Buffer` or `wgpu::Texture` starts with the `Arc` it shares with its
clones, the same wherever the value is moved. When a creating call returns
(or `Surface::get_current_texture`, for the window's texture), the plugin
reads that `Arc` from the value returned, and pairs it with the resource the
call made, so the values walk can show each resource in the instance holding
it."""

import lldb

# The debugger's adapter, which loads this plugin (`send`).
vantage = None

# The functions through which a program makes a resource, by whose method
# they are, and which Metal call made what they return.
CREATORS = (
    ("<wgpu::api::device::Device>::", "create_buffer", "new buffer"),
    ("<wgpu::api::device::Device>::", "create_texture", "new texture"),
    ("<wgpu::api::surface::Surface>::", "get_current_texture", "drawable"),
)
# The types whose values are resources, and the one inside what
# `get_current_texture` returns.
RESOURCES = ("wgpu::api::buffer::Buffer", "wgpu::api::texture::Texture")
TEXTURE = "wgpu::api::texture::Texture"
# How many resources' values are remembered: the window's texture is a new
# value every frame.
MAX_HANDLES = 4096
# What the page shows wgpu's own resources under.
GROUP = "made by wgpu itself"


class Plugin:
    name = "wgpu"

    def __init__(self, session, config):
        self.session = session
        self.target = session.target
        # Each creating call's breakpoint, to the Metal call that makes what
        # it returns.
        self.breakpoints = {}
        # The calls on their way back: a one-shot breakpoint where each
        # returns, to where the log was when it was called, the Metal call,
        # and where its value is returned to.
        self.returning = {}
        # Each of the program's calls since the last stop: where the log was,
        # the Metal call, and the value's `Arc` (None if it was not read).
        self.pending = []
        # Each resource's value, by its `Arc`, to the recorder's id.
        self.handles = {}

    @staticmethod
    def applies(target, config):
        return target.FindFirstType("wgpu::api::device::Device").IsValid()

    def metal(self):
        return next((plugin for plugin in self.session.plugins if plugin.name == "metal"), None)

    def launched(self):
        for owner, creator, made in CREATORS:
            found = self.target.FindFunctions(creator, lldb.eFunctionNameTypeMethod)
            for index in range(found.GetSize()):
                function = found.GetContextAtIndex(index).GetFunction()
                if not (function.GetName() or "").startswith(owner + creator):
                    continue
                breakpoint = self.target.BreakpointCreateBySBAddress(function.GetStartAddress())
                self.breakpoints[breakpoint.GetID()] = made

    def owns(self, thread):
        if thread.GetStopReason() != lldb.eStopReasonBreakpoint:
            return False
        number = thread.GetStopReasonDataAtIndex(0)
        if number in self.returning:
            self.returned(thread, number)
            return True
        if number not in self.breakpoints:
            return False
        metal = self.metal()
        if metal is None:
            return True
        made = self.breakpoints[number]
        frame = thread.GetFrameAtIndex(0)
        # What it returns is written where the caller says (a struct this
        # large is returned through memory), before its prologue runs.
        register = frame.FindRegister("x8") if frame.FindRegister("x8").IsValid() else frame.FindRegister("rdi")
        back = self.target.BreakpointCreateByAddress(thread.GetFrameAtIndex(1).GetPC())
        back.SetThreadID(thread.GetThreadID())
        back.SetOneShot(True)
        self.returning[back.GetID()] = (metal.log_position(), made, register.GetValueAsUnsigned())
        return True

    def returned(self, thread, number):
        """A creating call is back: its value's `Arc`, from what it returned."""
        position, made, address = self.returning.pop(number)
        self.target.BreakpointDelete(number)
        handle = None
        if address:
            if made == "drawable":
                # `CurrentSurfaceTexture`: the texture is inside the variant.
                handle = self.texture_inside(address)
            else:
                error = lldb.SBError()
                handle = self.session.process.ReadPointerFromMemory(address, error)
                handle = handle if error.Success() else None
        self.pending.append((position, made, handle))

    def texture_inside(self, address):
        """The `Arc` of the texture in a `CurrentSurfaceTexture` at
        `address`, if one is (the surface gave a frame)."""
        kind = self.target.FindFirstType("wgpu::api::surface_texture::CurrentSurfaceTexture")
        if not kind.IsValid():
            return None
        waiting = [(self.target.CreateValueFromAddress("frame", lldb.SBAddress(address, self.target), kind).GetNonSyntheticValue(), 0)]
        while waiting:
            value, depth = waiting.pop(0)
            if (value.GetTypeName() or "") == TEXTURE:
                error = lldb.SBError()
                handle = self.session.process.ReadPointerFromMemory(value.GetLoadAddress(), error)
                return handle if error.Success() else None
            if depth < 5:
                for index in range(min(value.GetNumChildren(), 16)):
                    waiting.append((value.GetChildAtIndex(index), depth + 1))
        return None

    def resources(self, value):
        """The recorder's ids of the resources `value` is, if it is one."""
        if (value.GetTypeName() or "") not in RESOURCES:
            return None
        error = lldb.SBError()
        handle = self.session.process.ReadPointerFromMemory(value.GetLoadAddress(), error)
        found = self.handles.get(handle) if error.Success() else None
        return [found] if found else None

    def stop(self, event):
        """Marks the step's new resources: the first after each of the
        program's creating calls is the program's; the rest are wgpu's."""
        metal = self.metal()
        if metal is None:
            return
        made = [call for call in metal.gpu.calls if call.get("op") in ("new buffer", "new texture", "drawable")]
        mine = set()
        for position, op, handle in self.pending:
            first = next((call for call in made if call["op"] == op and call["offset"] >= position and call["id"] not in mine), None)
            if first is not None:
                mine.add(first["id"])
                if handle:
                    self.handles.pop(handle, None)
                    self.handles[handle] = first["id"]
        while len(self.handles) > MAX_HANDLES:
            del self.handles[next(iter(self.handles))]
        self.pending = []
        for call in made:
            resource = metal.gpu.resources.get(call["id"])
            if resource is not None and call["id"] not in mine and call["op"] != "drawable":
                resource["group"] = GROUP
        # A window's drawable is what wgpu calls the surface texture (the
        # frame `Surface::get_current_texture` gives): named as wgpu users
        # know it, with what the system calls it after.
        for resource in metal.gpu.resources.values():
            if resource.get("drawable"):
                resource["label"] = "Surface texture (CAMetalLayer)"
