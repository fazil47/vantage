"""Vantage's wgpu plugin: which of the GPU's resources the program made
through wgpu, and which wgpu made for itself (staging buffers, zeroing
buffers, and the like), on top of the Metal plugin.

The program's own resources are those wgpu makes when the program calls
`Device::create_buffer` or `Device::create_texture`: a breakpoint there
notes where the Metal recorder's log is, and the first resource made after
it is the program's. Every other resource made while the program used wgpu
is wgpu's own, grouped as such for the page to fold away."""

import lldb

# The debugger's adapter, which loads this plugin (`send`).
vantage = None

# The functions through which a program makes a resource.
CREATORS = ("create_buffer", "create_texture")
OWNER = "<wgpu::api::device::Device>::"
# What the page shows wgpu's own resources under.
GROUP = "made by wgpu itself"


class Plugin:
    name = "wgpu"

    def __init__(self, session, config):
        self.session = session
        self.target = session.target
        self.breakpoints = set()
        # Where the log was at each of the program's creating calls since
        # the last stop.
        self.pending = []

    @staticmethod
    def applies(target, config):
        return target.FindFirstType("wgpu::api::device::Device").IsValid()

    def metal(self):
        return next((plugin for plugin in self.session.plugins if plugin.name == "metal"), None)

    def launched(self):
        for creator in CREATORS:
            found = self.target.FindFunctions(creator, lldb.eFunctionNameTypeMethod)
            for index in range(found.GetSize()):
                function = found.GetContextAtIndex(index).GetFunction()
                if not (function.GetName() or "").startswith(OWNER + creator):
                    continue
                breakpoint = self.target.BreakpointCreateBySBAddress(function.GetStartAddress())
                self.breakpoints.add(breakpoint.GetID())

    def owns(self, thread):
        if thread.GetStopReason() != lldb.eStopReasonBreakpoint:
            return False
        if thread.GetStopReasonDataAtIndex(0) not in self.breakpoints:
            return False
        metal = self.metal()
        if metal is not None:
            self.pending.append(metal.log_position())
        return True

    def stop(self, event):
        """Marks the step's new resources: the first after each of the
        program's creating calls is the program's; the rest are wgpu's."""
        metal = self.metal()
        if metal is None:
            return
        made = [call for call in metal.gpu.calls if call.get("op") in ("new buffer", "new texture")]
        mine = set()
        for position in self.pending:
            first = next((call for call in made if call["offset"] >= position and call["id"] not in mine), None)
            if first is not None:
                mine.add(first["id"])
        self.pending = []
        for call in made:
            resource = metal.gpu.resources.get(call["id"])
            if resource is not None and call["id"] not in mine:
                resource["group"] = GROUP
        # A window's drawable is what wgpu calls the surface texture (the
        # frame `Surface::get_current_texture` gives): named as wgpu users
        # know it, with what the system calls it after.
        for resource in metal.gpu.resources.values():
            if resource.get("drawable"):
                resource["label"] = "Surface texture (CAMetalLayer)"
