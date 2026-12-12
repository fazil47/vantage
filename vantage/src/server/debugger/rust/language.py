"""Vantage's Rust language plugin for its lldb adapter: what reading a Rust
program through lldb needs that no other language does. Rust's own lldb
formatters (a `Vec`'s elements, a `String`'s text, an enum's variant), bounded
so they never stall on a large or uninitialised value; a guard against types
lldb crashes on; and Rust's names: which module a type's path belongs to, and
a function's own name inside its path.

What a language plugin gives the adapter (as `language`):
  setup(debugger, command)  before the program is loaded
  readable(sbtype)          whether lldb can lay the type out safely
  owner(type_name, modules) the workspace module defining a type, if any
  function_label(name)      a function's own name, without path or generics
  generated(line)           whether a source line is code the compiler wrote
  mutable(type_name)        whether a value of the type lets the code
                            holding it change what it leads to: True, False,
                            or None if the type does not say
  close()
"""

import json
import os
import select
import subprocess
import sys

import lldb


def setup(debugger, command):
    """Rust's formatters, from the toolchain the program is built with, and
    the guard on the program's types."""
    load_rust_formatters(debugger, command["cwd"])
    guard_layouts(command["program"])


def readable(kind):
    return layouts is None or layouts.safe(kind)


def owner(type_name, modules):
    """The workspace module defining the type named, if one does: the
    longest module path the type's outer path starts with (a `Vec` of a
    module's values is not the module's)."""
    outer = type_name.split("<", 1)[0].strip().rstrip("*&").strip()
    segments = outer.split("::")
    for end in range(len(segments) - 1, 0, -1):
        module = "::".join(segments[:end])
        if module in modules:
            return module
    return None


def receiver(frame):
    """The address of what a method was called on (`self`), if the frame is
    a method's."""
    value = frame.FindVariable("self")
    if not value.IsValid():
        return None
    kind = value.GetType()
    if kind.IsPointerType() or kind.IsReferenceType():
        return value.GetValueAsUnsigned()
    address = value.GetLoadAddress()
    return None if address == lldb.LLDB_INVALID_ADDRESS else address


def addressed(child, parent):
    """`child` of `parent` where it is in memory, when Rust's formatters
    gave a copy of it with no address (an enum's fields, such as what an
    `Option` holds): the field of the same type in `parent`'s own variant,
    read past the formatters. None if `child` has its address, or none is
    found."""
    if child.GetLoadAddress() != lldb.LLDB_INVALID_ADDRESS:
        return None
    wanted = child.GetTypeName()
    waiting = [(parent.GetNonSyntheticValue(), 0)]
    while waiting:
        value, depth = waiting.pop(0)
        for index in range(min(value.GetNumChildren(), 16)):
            inner = value.GetChildAtIndex(index)
            if inner.GetName() == "$discr$":
                continue
            if inner.GetTypeName() == wanted and inner.GetLoadAddress() != lldb.LLDB_INVALID_ADDRESS:
                shown = inner.GetSyntheticValue()
                return shown if shown.IsValid() else inner
            if depth < 4:
                waiting.append((inner, depth + 1))
    return None


# Rust's types that own what their pointers lead to.
OWNING = ("alloc::boxed::Box<", "alloc::sync::Arc<", "alloc::rc::Rc<", "alloc::vec::Vec<",
          "alloc::collections::vec_deque::VecDeque<")


def owning(type_name):
    """Whether a value of the type named owns what its pointers lead to."""
    return type_name.startswith(OWNING)


def concrete(value, target):
    """A trait object (`Box<dyn Draw>`, `&dyn Draw`) as the value it is, of
    its concrete type: the type whose drop function its vtable starts with.
    None if it is no trait object, or the type cannot be told."""
    raw = value.GetNonSyntheticValue()
    pointer = raw.GetChildMemberWithName("pointer")
    vtable = raw.GetChildMemberWithName("vtable")
    if not (pointer.IsValid() and vtable.IsValid()) or not (pointer.GetTypeName() or "").startswith("dyn "):
        return None
    address, table = pointer.GetValueAsUnsigned(), vtable.GetValueAsUnsigned()
    if not address or not table:
        return None
    if table not in CONCRETE:
        CONCRETE[table] = concrete_type(target, table)
    kind = CONCRETE[table]
    if kind is None:
        return None
    return target.CreateValueFromAddress(value.GetName() or "", lldb.SBAddress(address, target), kind)


def concrete_name(value, target):
    """A trait object's concrete type's name as the symbols write it, in
    full (lldb's own type names leave out some generic arguments, such as
    a function item's): from its vtable's drop function. None if it is no
    trait object."""
    raw = value.GetNonSyntheticValue()
    vtable = raw.GetChildMemberWithName("vtable")
    if not vtable.IsValid() or not vtable.GetValueAsUnsigned():
        return None
    error = lldb.SBError()
    drop = target.GetProcess().ReadPointerFromMemory(vtable.GetValueAsUnsigned(), error)
    name = target.ResolveLoadAddress(drop).GetFunction().GetName() or "" if error.Success() else ""
    start = name.find("<", name.find("drop_"))
    return name[start + 1:-1] if start >= 0 and name.endswith(">") else None


def trait_object_type(value, target):
    """A trait object's concrete type's name, from its vtable: its drop
    function's (see `concrete_name`), or for a type with none (a unit
    struct, say) its methods', `<app::Label as core::fmt::Debug>::fmt`.
    None if it is no trait object, or no entry says."""
    named = concrete_name(value, target)
    if named:
        return named
    vtable = value.GetNonSyntheticValue().GetChildMemberWithName("vtable")
    table = vtable.GetValueAsUnsigned() if vtable.IsValid() else 0
    if not table:
        return None
    process = target.GetProcess()
    # After the drop function, size and alignment, the methods.
    for entry in range(3, 3 + VTABLE_METHODS):
        error = lldb.SBError()
        pointer = process.ReadPointerFromMemory(table + entry * 8, error)
        if not error.Success() or not pointer:
            continue
        name = target.ResolveLoadAddress(pointer).GetFunction().GetName() or ""
        if name.startswith("<") and " as " in name:
            return name[1:name.index(" as ")]
    return None


# How many of a vtable's method entries are tried for its type's name.
VTABLE_METHODS = 8

# Each vtable's concrete type, once looked up: finding a type takes long.
CONCRETE = {}


def concrete_type(target, table):
    """The type a vtable is for, or None."""
    error = lldb.SBError()
    drop = target.GetProcess().ReadPointerFromMemory(table, error)
    if not error.Success():
        return None
    function = target.ResolveLoadAddress(drop).GetFunction()
    # What the drop function takes a pointer to; else the type its name
    # says (`void (*)()` in lldb's names is `fn()` in the symbol's).
    arguments = function.GetType().GetFunctionArgumentTypes()
    if arguments.GetSize():
        kind = arguments.GetTypeAtIndex(0).GetPointeeType()
        if kind.IsValid() and kind.GetByteSize():
            return kind
    name = function.GetName() or ""
    # `core::ptr::drop_glue::<app::Pass>`, or `drop_in_place<app::Pass>`.
    start = name.find("<", name.find("drop_"))
    if start < 0 or not name.endswith(">"):
        return None
    kind = target.FindFirstType(name[start + 1:-1])
    return kind if kind.IsValid() else None


def generated(line):
    """Code an attribute such as `#[derive(Hash)]` makes."""
    return line.lstrip().startswith("#[")


# Rust's std types that lend what they lead to, mutably or not. lldb names
# every reference and pointer `T *`, so whether a `&` is `&mut` cannot be
# told from its type; the server says which parameters are.
MUTABLE = ("core::cell::RefMut<", "std::sync::mutex::MutexGuard<", "std::sync::poison::mutex::MutexGuard<",
           "std::sync::rwlock::RwLockWriteGuard<", "std::sync::poison::rwlock::RwLockWriteGuard<")
SHARED = ("core::cell::Ref<", "std::sync::rwlock::RwLockReadGuard<", "std::sync::poison::rwlock::RwLockReadGuard<",
          "alloc::sync::Arc<", "alloc::rc::Rc<")


def mutable(type_name):
    if type_name.startswith(MUTABLE):
        return True
    if type_name.startswith(SHARED):
        return False
    return None


def close():
    if layouts is not None:
        layouts.close()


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


def function_label(name):
    """A function's own name, without its path or generic arguments:
    `<engine::Engine>::render::<app::build_ui>` reads `render`."""
    name = name or ""
    # Trailing generic arguments, `::<...>`, however nested.
    while name.endswith(">"):
        depth = 0
        for index in range(len(name) - 1, -1, -1):
            depth += {">": 1, "<": -1}.get(name[index], 0)
            if depth == 0:
                break
        if name[max(0, index - 2):index] != "::":
            break
        name = name[:index - 2]
    # The last segment outside any `<...>`.
    depth = 0
    for index in range(len(name) - 1, 0, -1):
        depth += {">": 1, "<": -1}.get(name[index], 0)
        if depth == 0 and name[index - 1:index + 1] == "::":
            return name[index + 1:]
    return name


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


