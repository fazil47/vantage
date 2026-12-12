"""Vantage's bevy plugin: a bevy `World`'s components, as the program's own
values. bevy keeps components in type-erased storage (tables and sparse
sets of bytes), where lldb sees only bytes; this plugin finds what type each
column holds and shows each entity's components as values of their types,
so the values walk gives them to the modules defining them.

bevy names a component's type only with its `debug` feature, so the names
come from watching registration instead: bevy chooses a component's id,
then calls `ComponentDescriptor::new::<T>()` (or `new_non_send::<T>`), so a
breakpoint there reads T from the function's name and the id from its
caller. Ids are per `World`, so names are kept per world, by its `WorldId`
(a world is often made on the stack and moved, so not by its address).
It also tells which systems use each component (resources included), as
they declare: each schedule the values walk passes keeps every system with
the components it reads and writes, as bitsets of component ids; the
plugin reads them, and a stop says, by component type, which systems read
or write it.

Written for bevy_ecs 0.19's storage layout."""

import lldb

# The debugger's adapter, which loads this plugin (`language`, `send`).
vantage = None

# The most entities whose components are shown per column.
MAX_ENTITIES = 64
# What marks a component type's constructor in a symbol's mangled name, and
# starts its name.
CONSTRUCTORS = ("19ComponentDescriptor3new", "19ComponentDescriptor12new_non_send")
CONSTRUCTOR_NAME = "<bevy_ecs::component::info::ComponentDescriptor>::new"
WORLD = "bevy_ecs::world::World"
REGISTRATOR = "bevy_ecs::component::register::ComponentsRegistrator"
SCHEDULE = "bevy_ecs::schedule::schedule::Schedule"
# The most systems read in one schedule, and component ids in one set.
MAX_SYSTEMS = 256
MAX_COMPONENTS = 4096


def child(value, *names):
    """`value`'s field at the end of `names`, read past Rust's formatters."""
    for name in names:
        value = value.GetNonSyntheticValue().GetChildMemberWithName(name)
    return value


def elements(vector):
    """A `Vec` as its elements, as Rust's formatters list them."""
    listed = vector.GetSyntheticValue()
    return listed if listed.IsValid() else vector


def tuple_field(value):
    """The one field of a tuple struct (`ComponentId(usize)`), however
    lldb names it."""
    for name in ("__0", "0"):
        field = child(value, name)
        if field.IsValid():
            return field
    return value


def number(value):
    """The number inside newtypes wrapping one (`EntityIndex(NonMaxU32(
    NonZero(..(u32))))`), unwrapped down to it; None if there is none."""
    value = value.GetNonSyntheticValue()
    for _ in range(8):
        if not value.IsValid():
            return None
        if not value.GetNumChildren():
            return value.GetValueAsUnsigned()
        value = tuple_field(value)
        if value.GetNumChildren() == 0 and value.GetValue() is None:
            return None
    return None


def system_function(type_name):
    """The function a system runs, from its type's last generic argument:
    `FunctionSystem<fn(..), (), (), app::render>` runs `app::render`."""
    if not type_name.endswith(">"):
        return None
    depth = 0
    for index in range(len(type_name) - 1, -1, -1):
        character = type_name[index]
        if character == ">":
            depth += 1
        elif character == "<":
            depth -= 1
        elif character == "," and depth == 1:
            return type_name[index + 1:-1].strip()
    return None


def generic_argument(function):
    """`T` in `<...ComponentDescriptor>::new::<T>`."""
    start = function.find("::<", function.find("ComponentDescriptor>::"))
    return function[start + 3:-1] if start >= 0 and function.endswith(">") else None


class Plugin:
    name = "bevy"

    def __init__(self, session, config):
        self.session = session
        self.target = session.target
        self.breakpoints = set()
        # Every world seen, by id: where it is and the path it was seen at,
        # read at every stop, as worlds live all run.
        self.worlds = {}
        # Component type names by world id, then component id.
        self.names = {}
        self.types = {}
        # The systems using each component, by world and component id: each
        # system's function, and whether it writes it.
        self.used = {}

    @staticmethod
    def applies(target, config):
        return target.FindFirstType(WORLD).IsValid()

    @staticmethod
    def mutable(type_name):
        """bevy's lending types: a system's `ResMut<T>` can change the
        resource, its `Res<T>` cannot."""
        name = type_name.split("<", 1)[0].rsplit("::", 1)[-1]
        if name in ("ResMut", "NonSendMut", "Mut"):
            return True
        if name in ("Res", "NonSend", "Ref"):
            return False
        return None

    @staticmethod
    def role(type_name):
        """A system's `Commands` are what it outputs: what it queues is
        done after it."""
        return "output" if type_name.split("<", 1)[0] == "bevy_ecs::system::commands::Commands" else None

    @staticmethod
    def container(type_name):
        """A `World` holds its entities' components, resources included."""
        return "bevy_ecs" if type_name == WORLD else None

    def launched(self):
        # The mangled names are searched, which needs no demangling; only
        # the few that match are demangled, to leave out closures and
        # functions that merely mention a constructor in their own name.
        for module in self.target.module_iter():
            for index in range(module.GetNumSymbols()):
                symbol = module.GetSymbolAtIndex(index)
                mangled = symbol.GetMangledName()
                if not mangled or not any(marker in mangled for marker in CONSTRUCTORS):
                    continue
                if not (symbol.GetName() or "").startswith(CONSTRUCTOR_NAME):
                    continue
                breakpoint = self.target.BreakpointCreateBySBAddress(symbol.GetStartAddress())
                self.breakpoints.add(breakpoint.GetID())

    def owns(self, thread):
        if thread.GetStopReason() != lldb.eStopReasonBreakpoint:
            return False
        if thread.GetStopReasonDataAtIndex(0) not in self.breakpoints:
            return False
        type_name = generic_argument(thread.GetFrameAtIndex(0).GetFunctionName() or "")
        # The registration calling it, with the fresh `id`; and further up,
        # the world registering it.
        number = world = None
        for index in range(1, min(thread.GetNumFrames(), 24)):
            frame = thread.GetFrameAtIndex(index)
            if number is None:
                ident = frame.FindVariable("id")
                if ident.IsValid():
                    number = tuple_field(ident).GetValueAsUnsigned()
            this = frame.FindVariable("self")
            pointee = (this.GetType().GetPointeeType().GetName() or "") if this.IsValid() else ""
            if pointee == WORLD:
                world = tuple_field(child(this.Dereference(), "id")).GetValueAsUnsigned()
                break
            if pointee == REGISTRATOR and world is None:
                # Registered as a system is readied, with no world on the
                # stack: the registrator's components are its world's.
                world = self.world_of_components(child(this.Dereference(), "components").GetValueAsUnsigned())
                if world is not None:
                    break
        if type_name and number is not None and world is not None:
            self.names.setdefault(world, {})[number] = type_name
        return True

    def world_of_components(self, address):
        """The id of the world whose `components` are at `address`."""
        kind = self.target.FindFirstType(WORLD)
        offset = next((kind.GetFieldAtIndex(index).GetOffsetInBytes() for index in range(kind.GetNumberOfFields())
                       if kind.GetFieldAtIndex(index).GetName() == "components"), None)
        if not address or offset is None:
            return None
        world = self.target.CreateValueFromAddress("world", lldb.SBAddress(address - offset, self.target), kind)
        return tuple_field(child(world, "id")).GetValueAsUnsigned()

    def roots(self):
        kind = self.target.FindFirstType(WORLD)
        found = []
        for world, (address, path) in list(self.worlds.items()):
            value = self.target.CreateValueFromAddress("world", lldb.SBAddress(address, self.target), kind)
            # Still that world there, or it moved or is gone.
            if tuple_field(child(value, "id")).GetValueAsUnsigned() == world:
                found.append((path, value))
            else:
                del self.worlds[world]
        return found

    def type_of(self, name):
        if name not in self.types:
            kind = self.target.FindFirstType(name)
            safe = kind.IsValid() and (vantage.language.readable(kind))
            self.types[name] = kind if safe else None
        return self.types[name]

    def column(self, data, count, type_name, entities, path, found):
        """The values of one column: `count` of `type_name` from `data`."""
        kind = self.type_of(type_name)
        if kind is None or not data:
            return
        size = kind.GetByteSize()
        short = type_name.split("<", 1)[0].split("::")[-1]
        for row in range(min(count, MAX_ENTITIES)):
            label = entities[row] if row < len(entities) else f"#{row}"
            address = lldb.SBAddress(data + row * size, self.target)
            # `world[3v0].Camera`: the entity, then its component.
            found.append((f"{path}[{label}].{short}", self.target.CreateValueFromAddress(short, address, kind)))

    def entity_labels(self, vector):
        """An entity list's labels, as bevy writes entities: `3v1`, index
        then generation; a list of bare indices (a sparse set's) as `3`."""
        labels = []
        for row in range(min(vector.GetNumChildren(), MAX_ENTITIES)):
            entity = vector.GetChildAtIndex(row)
            index = child(entity, "index")
            generation = child(entity, "generation")
            if not index.IsValid():
                # A bare `EntityIndex`.
                index, generation = entity, None
            # `EntityIndex(NonMaxU32(NonZero(..(u32))))`: a NonMaxU32 keeps
            # its value with every bit flipped, so u32::MAX is never stored.
            raw = number(index)
            if raw is None:
                labels.append(f"#{row}")
                continue
            label = str(raw ^ 0xFFFFFFFF)
            if generation is not None and number(generation) is not None:
                label += f"v{number(generation)}"
            labels.append(label)
        return labels

    def walked(self, event):
        """Which systems use each component, by its type's name, as the
        schedules the values walk passed say."""
        used = {}
        for (world, number), systems in self.used.items():
            name = self.names.get(world, {}).get(number)
            if name:
                used.setdefault(name, [])
                for system in systems:
                    if system not in used[name]:
                        used[name].append(system)
        event["usedBy"] = used

    def read_schedule(self, value):
        """The systems of a schedule and what each uses, into `used`."""
        systems = elements(child(value, "executable", "systems"))
        for index in range(min(systems.GetNumChildren(), MAX_SYSTEMS)):
            entry = systems.GetChildAtIndex(index)
            boxed = child(entry, "system")
            system = vantage.language.concrete(boxed, self.target) or boxed
            name = system_function(vantage.language.concrete_name(boxed, self.target) or "")
            world = self.world_id(system)
            if not name or world is None:
                continue
            access = child(entry, "access", "combined_access")
            reads = self.bits(child(access, "read_and_writes"))
            writes = self.bits(child(access, "writes"))
            for number in reads | writes:
                systems_of = self.used.setdefault((world, number), [])
                found = {"system": name, "writes": number in writes}
                if found not in systems_of:
                    systems_of.append(found)

    def world_id(self, system):
        """The id of the world a system was readied with (in its state)."""
        waiting = [(system.GetNonSyntheticValue(), 0)]
        while waiting:
            value, depth = waiting.pop(0)
            if value.GetName() == "world_id":
                return tuple_field(value).GetValueAsUnsigned()
            # `state`, an `Option`, then its variant's fields.
            if depth < 8:
                for index in range(min(value.GetNumChildren(), 16)):
                    waiting.append((value.GetChildAtIndex(index), depth + 1))
        return None

    def bits(self, ids):
        """The component ids a `ComponentIdSet` (a `FixedBitSet`) holds."""
        bitset = tuple_field(ids).GetNonSyntheticValue()
        length = min(child(bitset, "length").GetValueAsUnsigned(), MAX_COMPONENTS)
        data = child(bitset, "data").GetNonSyntheticValue()
        while data.GetNumChildren() and not data.GetType().IsPointerType():
            data = data.GetChildAtIndex(0)
        address = data.GetValueAsUnsigned()
        if not address or not length:
            return set()
        error = lldb.SBError()
        raw = self.session.process.ReadMemory(address, (length + 7) // 8, error)
        if not error.Success():
            return set()
        return {index for index in range(length) if raw[index // 8] >> (index % 8) & 1}

    def expand(self, value, path):
        if (value.GetTypeName() or "") == SCHEDULE:
            self.read_schedule(value)
            return None
        if (value.GetTypeName() or "") != WORLD:
            return None
        world = tuple_field(child(value, "id")).GetValueAsUnsigned()
        if value.GetLoadAddress() != lldb.LLDB_INVALID_ADDRESS:
            # The latest place seen: a world made on the stack moves.
            self.worlds[world] = (value.GetLoadAddress(), self.worlds.get(world, (None, path))[1])
        names = self.names.get(world, {})
        if not names:
            return None
        found = []
        column_type = self.target.FindFirstType("bevy_ecs::storage::table::column::Column")
        column_size = column_type.GetByteSize()
        # Tables: columns of components, a row per entity.
        tables = elements(child(value, "storages", "tables", "tables"))
        for table_index in range(tables.GetNumChildren()):
            table = tables.GetChildAtIndex(table_index)
            entities = self.entity_labels(elements(child(table, "entities")))
            columns = child(table, "columns")
            dense = child(columns, "dense", "data_ptr").GetValueAsUnsigned()
            count = child(columns, "dense", "length").GetValueAsUnsigned()
            ids = child(columns, "indices", "data_ptr")
            id_size = ids.GetType().GetPointeeType().GetByteSize() or 8
            for index in range(count):
                error = lldb.SBError()
                number = self.session.process.ReadUnsignedFromMemory(ids.GetValueAsUnsigned() + index * id_size, 8, error)
                if not error.Success() or number not in names:
                    continue
                column = self.target.CreateValueFromAddress("column", lldb.SBAddress(dense + index * column_size, self.target), column_type)
                data = child(column, "data", "data", "pointer").GetValueAsUnsigned()
                self.column(data, len(entities), names[number], entities, path, found)
        # Sparse sets: a column per component, with its own entities.
        sets = child(value, "storages", "sparse_sets", "sets")
        dense = elements(child(sets, "dense"))
        indices = elements(child(sets, "indices"))
        for index in range(dense.GetNumChildren()):
            number_value = indices.GetChildAtIndex(index)
            number = tuple_field(number_value).GetValueAsUnsigned()
            if number not in names:
                continue
            store = dense.GetChildAtIndex(index)
            data = child(store, "dense", "data", "data", "pointer").GetValueAsUnsigned()
            entities = elements(child(store, "entities"))
            labels = self.entity_labels(entities)
            self.column(data, entities.GetNumChildren(), names[number], labels, path, found)
        return found
