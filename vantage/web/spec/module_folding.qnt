// Opening and closing modules in the module graph (`folding` and `toggled`
// in `graph.js`, the double-click handlers in `GraphPage.jsx`): a crate
// closed shows only its root; a module opened shows its submodules, each
// closed; a module the settings fold is part of its parent and never has a
// node, though its own submodules show once that parent is open. Only a
// node on screen can be double-clicked, and closing closes what is inside.
// A crate shows at first only if it is a program (or nothing uses it), and
// otherwise once a crate shown and opened uses it (`shownCrates`); a crate
// no longer shown forgets what of it was open (`toggle` in GraphPage.jsx).
//
// The point: every module is shown by a node that is on screen, its own or
// an ancestor's, so focus, breakpoints and the debugger's ring always have
// somewhere to go; and nothing opened is out of sight. Checked with
// `quint run --invariant=invariant`.
module module_folding {
  // Two crates: the program `a` with `a::x`, `a::x::y`, `a::z` (folded by
  // the settings) and `a::z::w`, and `b` with `b::q`, which `a` uses.
  pure val modules = Set("a", "a::x", "a::x::y", "a::z", "a::z::w", "b", "b::q")
  pure val roots = Set("a", "b")
  pure val parent = Map("a::x" -> "a", "a::x::y" -> "a::x", "a::z" -> "a", "a::z::w" -> "a::z", "b::q" -> "b")
  pure val folded = Set("a::z")

  var open: Set[str]

  pure def crateOf(m: str): str = if (m == "b" or m == "b::q") "b" else "a"

  // The crates shown with `opened` open: `a`, and `b` once `a` is open.
  pure def shownCrates(opened: Set[str]): Set[str] =
    if (opened.contains("a")) Set("a", "b") else Set("a")

  // The module whose opening shows `m`: its parent, or past a parent the
  // settings fold, the first ancestor they do not (the tree is two deep).
  pure def opener(m: str): str =
    if (folded.contains(parent.get(m))) parent.get(parent.get(m)) else parent.get(m)

  pure def ancestry(m: str): Set[str] =
    if (roots.contains(m)) Set(m)
    else if (roots.contains(parent.get(m))) Set(m, parent.get(m))
    else Set(m, parent.get(m), parent.get(parent.get(m)))

  // Hidden: folded by the settings, or its opener closed or hidden.
  def hidden(m: str): bool =
    if (roots.contains(m)) false
    else folded.contains(m) or not(open.contains(opener(m))) or (not(roots.contains(opener(m))) and not(open.contains(parent.get(opener(m)))))

  def visible(m: str): bool = shownCrates(open).contains(crateOf(m)) and not(hidden(m))

  // The node showing `m`: the nearest of it and its ancestors on screen.
  def shown(m: str): str =
    if (visible(m)) m
    else if (visible(parent.get(m))) parent.get(m)
    else parent.get(parent.get(m))

  // With modules inside, or a crate's root using another crate.
  pure def opens(m: str): bool = m == "a" or modules.exists(other => not(roots.contains(other)) and not(folded.contains(other)) and opener(other) == m)

  // `toggled`: closing removes it and everything inside it; then what is
  // open in a crate no longer shown is forgotten.
  def toggled(m: str): Set[str] = {
    val after = if (open.contains(m)) open.filter(other => not(ancestry(other).contains(m))) else open.union(Set(m))
    after.filter(other => shownCrates(after).contains(crateOf(other)))
  }

  action init = open' = Set()

  // A node on screen double-clicked: it opens or closes, if it has modules inside.
  action doubleClick = nondet m = modules.oneOf()
    all { visible(m), opens(m), open' = toggled(m) }

  // A crate's box double-clicked while open: it closes.
  action closeBox = nondet c = roots.oneOf()
    all { open.contains(c), open' = toggled(c) }

  action step = any { doubleClick, closeBox }

  // Every module of a crate shown is shown by a node on screen.
  val showsOnScreen = modules.forall(m => not(shownCrates(open).contains(crateOf(m))) or (visible(shown(m)) and ancestry(m).contains(shown(m))))
  val openIsOnScreen = open.forall(m => visible(m))
  val invariant = showsOnScreen and openIsOnScreen
}
