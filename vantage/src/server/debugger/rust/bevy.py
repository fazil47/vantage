"""Vantage's bevy plugin: bevy's schedules, as the debugger shows them.

A schedule runs through `Schedule::run`, whose frame the stack shows as the
schedule (named by its label's type, `RenderSchedule`), with its systems in
order and what each declares it reads and writes; the system a schedule
runs is marked as one. A breakpoint on a schedule stops in `Schedule::run`
when its label is that one.

A step of a function (to its return) tells what it did to the world, as
side effects: resources inserted or removed, and components added to or
removed from entities (spawning and despawning them included), from each
component's count of entities before and after; and resources and
components changed in place, from bevy's change ticks: a value whose
changed tick the step rewrote was changed during it (by bevy's measure:
written through a `ResMut` or `&mut`, whether or not its value differs;
one written again with the tick it already had cannot be told apart). A system's `Commands` do
nothing yet: what they queue is applied when its schedule applies its
systems' deferred work, so a step of the schedule shows it.

bevy names a component's type only with its `debug` feature, so the names
of what systems access come from watching registration: bevy chooses a
component's id, then calls `ComponentDescriptor::new::<T>()` (or
`new_non_send::<T>`), so a breakpoint there reads T from the function's
name and the id from its caller. Ids are per `World`, so names are kept per
world, by its `WorldId`.

Written for bevy_ecs 0.19."""

import lldb

# The debugger's adapter, which loads this plugin (`language`, `send`).
vantage = None

# What marks a component type's constructor in a symbol's mangled name, and
# starts its name.
CONSTRUCTORS = ("19ComponentDescriptor3new", "19ComponentDescriptor12new_non_send")
CONSTRUCTOR_NAME = "<bevy_ecs::component::info::ComponentDescriptor>::new"
WORLD = "bevy_ecs::world::World"
REGISTRATOR = "bevy_ecs::component::register::ComponentsRegistrator"
# The function that runs a schedule.
RUN = "<bevy_ecs::schedule::schedule::Schedule>::run"
# How many runs of schedules seen in a row with no new one before the
# plugin stops watching them, if no schedule has a breakpoint.
QUIET_RUNS = 30
# The most systems read in one schedule, and component ids in one set.
MAX_SYSTEMS = 256
MAX_COMPONENTS = 4096
# The most archetypes, and components of one, a world's census reads.
MAX_ARCHETYPES = 4096
# The component a resource's entity has to mark it as one.
IS_RESOURCE = "bevy_ecs::resource::IsResource"


def child(value, *names):
    """`value`'s field at the end of `names`, read past Rust's formatters."""
    for name in names:
        value = value.GetNonSyntheticValue().GetChildMemberWithName(name)
    return value


def elements(vector):
    """A `Vec` as its elements, as Rust's formatters list them."""
    listed = vector.GetSyntheticValue()
    return listed if listed.IsValid() else vector


def pointer(value):
    """The address a pointer wrapper (`NonNull`, `ThinArrayPtr`) holds."""
    value = value.GetNonSyntheticValue()
    for _ in range(8):
        if value.GetType().IsPointerType() or not value.GetNumChildren():
            break
        value = value.GetChildAtIndex(0).GetNonSyntheticValue()
    return value.GetValueAsUnsigned()


def tuple_field(value):
    """The one field of a tuple struct (`ComponentId(usize)`), however
    lldb names it."""
    for name in ("__0", "0"):
        field = child(value, name)
        if field.IsValid():
            return field
    return value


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
        # Component type names by world id, then component id.
        self.names = {}
        # `Schedule::run`'s breakpoint, the schedules (by their labels'
        # types) the page set breakpoints on, each schedule seen with its
        # systems, and how many runs in a row showed no new one.
        self.run = None
        self.wanted = set()
        self.schedules = {}
        self.quiet = 0
        # Where each world a schedule ran on was then, by its id (a world
        # can move: one made, then moved into a struct), and what each
        # world a step can change held as it began (see `census`).
        self.worlds = {}
        self.before = None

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
        # Past its prologue, where `self` (the schedule) can be read.
        found = self.target.FindFunctions("run", lldb.eFunctionNameTypeMethod)
        for index in range(found.GetSize()):
            function = found.GetContextAtIndex(index).GetFunction()
            if (function.GetName() or "") == RUN:
                start = function.GetStartAddress()
                start.OffsetAddress(function.GetPrologueByteSize())
                self.run = self.target.BreakpointCreateBySBAddress(start)

    def want(self, command):
        """The schedules the page set breakpoints on (their labels' types)."""
        self.wanted = set(command.get("schedule_breakpoints", []))
        if self.run is not None and self.wanted:
            self.run.SetEnabled(True)

    def owns(self, thread):
        if thread.GetStopReason() != lldb.eStopReasonBreakpoint:
            return False
        if self.run is not None and thread.GetStopReasonDataAtIndex(0) == self.run.GetID():
            return self.schedule_run(thread.GetFrameAtIndex(0))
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

    def schedule_run(self, frame):
        """A schedule about to run: learnt, with its systems, the first time
        it is seen built; a stop (`schedule`) if it has a breakpoint, else the
        program runs on. Once no new schedule has run for a while, and none
        has a breakpoint, `Schedule::run` is no longer watched."""
        label = self.label(frame)
        if label is None:
            return True
        world = frame.FindVariable("world")
        if world.IsValid() and world.GetValueAsUnsigned():
            identity = tuple_field(child(world.Dereference(), "id")).GetValueAsUnsigned()
            self.worlds[identity] = world.GetValueAsUnsigned()
        # New, or not built when first seen (bevy builds a schedule on its
        # first run): read, as is one with a breakpoint, at every run.
        new = not self.schedules.get(label)
        if new or label in self.wanted:
            self.learn(label, frame)
        self.quiet = 0 if new else self.quiet + 1
        if self.quiet > QUIET_RUNS and not self.wanted:
            self.run.SetEnabled(False)
        return "schedule" if label in self.wanted else True

    def label(self, frame):
        """The type of the label of the schedule `frame` runs (its `self`)."""
        schedule = frame.FindVariable("self")
        if not schedule.IsValid():
            return None
        label = child(schedule.Dereference(), "label")
        return vantage.language.trait_object_type(tuple_field(label), self.target)

    def learn(self, label, frame):
        """Reads the schedule `frame` runs: its systems, and tells the page."""
        systems = self.systems(frame.FindVariable("self").Dereference())
        # Not yet built on its first run: what was known stays; told only
        # when it changes.
        if (systems or label not in self.schedules) and systems != self.schedules.get(label):
            self.schedules[label] = systems
            vantage.send({"event": "schedule", "label": label, "systems": systems})

    def frame(self, frame):
        """A frame running a schedule, as the stack shows it: the schedule,
        in the module defining its label, with its systems."""
        if not (frame.GetFunctionName() or "").startswith(RUN):
            return None
        label = self.label(frame)
        if label is None:
            return None
        if label not in self.schedules:
            self.learn(label, frame)
        return {"function": label, "module": label.rsplit("::", 1)[0],
                "schedule": {"label": label, "systems": self.schedules.get(label, [])}}

    def systems(self, schedule):
        """A schedule's systems in the order it runs them, each with the
        function it runs and the components (resources included) it
        declares it reads and writes, by their types' names."""
        found = []
        systems = elements(child(schedule, "executable", "systems"))
        for index in range(min(systems.GetNumChildren(), MAX_SYSTEMS)):
            entry = systems.GetChildAtIndex(index)
            boxed = child(entry, "system")
            name = system_function(vantage.language.concrete_name(boxed, self.target) or "")
            if not name:
                continue
            system = vantage.language.concrete(boxed, self.target) or boxed
            names = self.names.get(self.world_id(system), {})
            access = child(entry, "access", "combined_access")
            writes = self.bits(child(access, "writes"))
            reads = self.bits(child(access, "read_and_writes")) - writes
            found.append({
                "function": name,
                "reads": sorted(names[number] for number in reads if number in names),
                "writes": sorted(names[number] for number in writes if number in names),
            })
        return found

    def worlds_on_stack(self, thread, index):
        """The addresses of the worlds the frames from `index` of `thread`
        out are given: a schedule's `world`, a system's `&mut World`,
        whatever their names, and a world a struct they are given holds in
        a field (a renderer's own, in `self`)."""
        found = []
        for depth in range(index, thread.GetNumFrames()):
            parameters = thread.GetFrameAtIndex(depth).GetVariables(True, False, False, True)
            for at in range(parameters.GetSize()):
                parameter = parameters.GetValueAtIndex(at)
                kind = parameter.GetType()
                if not (kind.IsPointerType() or kind.IsReferenceType()) or not parameter.GetValueAsUnsigned():
                    continue
                pointee = kind.GetPointeeType()
                if pointee.GetName() == WORLD:
                    found.append(parameter.GetValueAsUnsigned())
                    continue
                for field in range(pointee.GetNumberOfFields()):
                    if pointee.GetFieldAtIndex(field).GetType().GetName() == WORLD:
                        found.append(parameter.GetValueAsUnsigned() + pointee.GetFieldAtIndex(field).GetOffsetInBytes())
        return found

    def census(self, address):
        """What the world at `address` holds: each component's number of
        entities, by component id, and which components are resources."""
        world = self.target.CreateValueFromAddress("world", lldb.SBAddress(address, self.target), self.target.FindFirstType(WORLD))
        archetypes = elements(child(world, "archetypes", "archetypes"))
        counts, resources = {}, set()
        names = self.names.get(tuple_field(child(world, "id")).GetValueAsUnsigned(), {})
        marker = next((number for number, name in names.items() if name == IS_RESOURCE), None)
        error = lldb.SBError()
        for index in range(min(archetypes.GetNumChildren(), MAX_ARCHETYPES)):
            archetype = archetypes.GetChildAtIndex(index)
            entities = child(archetype, "entities", "len").GetValueAsUnsigned()
            indices = child(archetype, "components", "indices")
            length = min(child(indices, "length").GetValueAsUnsigned(), MAX_COMPONENTS)
            start = child(indices, "data_ptr").GetValueAsUnsigned()
            raw = (self.session.process.ReadMemory(start, length * 8, error) if start and length else None) or b""
            ids = [int.from_bytes(raw[at:at + 8], "little") for at in range(0, len(raw), 8)]
            for number in ids:
                counts[number] = counts.get(number, 0) + entities
            if marker in ids:
                resources.update(number for number in ids if number != marker)
        return {"world": tuple_field(child(world, "id")).GetValueAsUnsigned(), "counts": counts, "resources": resources,
                "ticks": self.ticks(world)}

    def words(self, address, count, size):
        """`count` little-endian unsigned numbers of `size` bytes at `address`."""
        if not address or not count or not size:
            return []
        error = lldb.SBError()
        raw = self.session.process.ReadMemory(address, count * size, error) or b""
        return [int.from_bytes(raw[at:at + size], "little") for at in range(0, len(raw), size)]

    def entities(self, vector):
        """A `Vec` of entities (or of their indices) as numbers, raw."""
        size = vector.GetType().GetTemplateArgumentType(0).GetByteSize()
        return self.words(pointer(child(vector, "buf")), child(vector, "len").GetValueAsUnsigned(), size)

    def ticks(self, world):
        """When each value of each component (resources included) was last
        changed, by (component id, entity): from each table's columns, its
        rows its entities, and each sparse set's."""
        found = {}

        def column(number, value, entities):
            changed = self.words(pointer(child(value, "changed_ticks")), len(entities), 4)
            for entity, tick in zip(entities, changed):
                found[(number, entity)] = tick

        tables = elements(child(world, "storages", "tables", "tables"))
        for index in range(min(tables.GetNumChildren(), MAX_ARCHETYPES)):
            table = tables.GetChildAtIndex(index)
            entities = self.entities(child(table, "entities"))
            columns = child(table, "columns")
            ids = self.words(child(columns, "indices", "data_ptr").GetValueAsUnsigned(),
                             min(child(columns, "indices", "length").GetValueAsUnsigned(), MAX_COMPONENTS), 8)
            first = child(columns, "dense", "data_ptr")
            kind = first.GetType().GetPointeeType()
            for at, number in enumerate(ids):
                value = self.target.CreateValueFromAddress(
                    "column", lldb.SBAddress(first.GetValueAsUnsigned() + at * kind.GetByteSize(), self.target), kind)
                column(number, value, entities)
        sets = child(world, "storages", "sparse_sets", "sets")
        ids = elements(child(sets, "indices"))
        dense = elements(child(sets, "dense"))
        for at in range(min(dense.GetNumChildren(), ids.GetNumChildren(), MAX_COMPONENTS)):
            store = dense.GetChildAtIndex(at)
            column(tuple_field(ids.GetChildAtIndex(at)).GetValueAsUnsigned(), child(store, "dense"), self.entities(child(store, "entities")))
        return found

    def stepping(self, thread, index):
        """What each world the step can change holds as it begins: those
        given to the frames from the stepped one out, and those schedules
        ran on (a world held in a struct, as a renderer holds its own).
        Only worlds whose components were seen registered count, and a
        schedule's only where it still is: a world can move (made, then
        moved into a struct), leaving garbage where it was."""
        self.before = {}
        for address in self.worlds_on_stack(thread, index):
            census = self.census(address)
            if census["world"] in self.names:
                self.before[address] = census
                self.worlds[census["world"]] = address
        for identity, address in self.worlds.items():
            if address not in self.before:
                census = self.census(address)
                if census["world"] == identity:
                    self.before[address] = census

    def stop(self, event):
        """After a step, what it did to the worlds it could change (see the
        module's doc); each effect names its world when several changed."""
        if event.get("event") != "stepped" or self.before is None:
            return
        before, self.before = self.before, None
        changed = {}
        for address, was in before.items():
            now = self.census(address)
            # Gone, or another world there now: nothing to compare.
            if now["world"] != was["world"]:
                continue
            effects = self.effects(was, now)
            if effects:
                changed[now["world"]] = effects
        effects = []
        for world, found in sorted(changed.items()):
            for effect in found:
                if len(changed) > 1:
                    effect["detail"] += f", in world {world}"
                effects.append(effect)
        event["world"] = {"effects": effects}

    def effects(self, before, after):
        """What changed from census `before` to `after` of one world: what
        was added and removed, then what was changed in place (a value
        there before and after, its changed tick rewritten)."""
        names = self.names.get(after["world"], {})
        effects = []
        for number in sorted(set(before["counts"]) | set(after["counts"])):
            was, now = before["counts"].get(number, 0), after["counts"].get(number, 0)
            name = names.get(number)
            if was == now or name == IS_RESOURCE:
                continue
            resource = number in before["resources"] | after["resources"]
            if resource and min(was, now) == 0:
                detail = "resource inserted" if now else "resource removed"
            else:
                count = abs(now - was)
                detail = f"{'added to' if now > was else 'removed from'} {count} {'entity' if count == 1 else 'entities'}"
            effects.append({"type": name or f"component {number}", "detail": detail, "status": "created" if now > was else "removed"})
        rewritten = {}
        for key, tick in after["ticks"].items():
            if key in before["ticks"] and before["ticks"][key] != tick:
                rewritten[key[0]] = rewritten.get(key[0], 0) + 1
        resources = before["resources"] | after["resources"]
        if rewritten:
            for number, count in sorted(rewritten.items()):
                name = names.get(number)
                if name == IS_RESOURCE:
                    continue
                detail = "resource changed" if number in resources else f"changed on {count} {'entity' if count == 1 else 'entities'}"
                effects.append({"type": name or f"component {number}", "detail": detail, "status": "changed"})
        return effects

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
