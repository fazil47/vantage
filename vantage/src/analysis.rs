//! Workspace discovery and documentation model: the Rust crates of a Cargo
//! workspace, and the JavaScript packages in it.

mod cargo;
mod cfg;
mod changes;
mod javascript;
mod model;
mod rust;
mod rust_reads;
mod settings;

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};

use anyhow::Result;
use serde::Serialize;

pub(crate) use self::changes::{ChangeTracker, Changes, committed_text};
pub(crate) use self::model::CodeRegion;
use self::model::{ApiItem, Edge, Module, Test, summary};
pub(crate) use self::rust_reads::{
    FunctionDefinition, Parameter, function_definitions, function_reads,
};

/// A Rust test to run alone (see `Workspace::rust_test`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RustTest {
    pub(crate) crate_name: String,
    pub(crate) binary: bool,
    pub(crate) filter: String,
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct Workspace {
    #[serde(skip)]
    root: PathBuf,
    modules: Vec<Module>,
    edges: Vec<Edge>,
    warnings: Vec<String>,
    /// The Rust crates with a program (`src/main.rs`), whether or not they
    /// have a library too, and the crates of the packages' other programs
    /// (`src/bin`'s, examples).
    programs: BTreeSet<String>,
    /// How cargo builds each of `programs`, by its crate.
    #[serde(skip)]
    targets: HashMap<String, Program>,
}

/// A program as cargo builds it: its target's name, and whether it is an
/// example (`cargo build --example`) or a binary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Program {
    pub(crate) target: String,
    pub(crate) example: bool,
}

impl Workspace {
    /// The workspace at or above `start`, read from disk.
    pub(crate) fn load(start: &Path) -> Result<Self> {
        Self::load_with_documents(start, &HashMap::new())
    }

    /// The workspace at or above `start`, with `documents` (unsaved editor
    /// buffers, by path) read in place of their files.
    pub(crate) fn load_with_documents(
        start: &Path,
        documents: &HashMap<PathBuf, String>,
    ) -> Result<Self> {
        let root = cargo::find_root(start)?;
        let packages = cargo::discover_packages(&root)?;
        let cfg = cfg::CfgSet::for_target(None)?;
        let settings = settings::Settings::load(&root)?;
        let mut analysis = rust::analyze(&packages, &cfg, documents)?;
        // Named apart from the Rust crates, so the two never share module ids.
        let crates = analysis
            .modules
            .iter()
            .map(|module| module.crate_name.clone())
            .collect();
        let javascript = javascript::analyze(&root, &crates);
        analysis.modules.extend(javascript.modules);
        analysis.edges.extend(javascript.edges);
        analysis.warnings.extend(javascript.warnings);
        analysis
            .modules
            .sort_by(|left, right| left.id.cmp(&right.id));
        // Ids are unique by construction; should two still clash, the first stays.
        let mut warnings = Vec::new();
        analysis.modules.dedup_by(|later, kept| {
            let clash = later.id == kept.id;
            if clash {
                warnings.push(format!(
                    "module {} is defined twice; the second is skipped",
                    later.id
                ));
            }
            clash
        });
        analysis.warnings.extend(warnings);
        for module in &mut analysis.modules {
            module.folded = module.id.contains("::") && settings.folds(&module.name);
            module.path = module
                .source_path
                .as_deref()
                .map(|path| relative_path(&root, path));
        }
        let crates = analysis
            .modules
            .iter()
            .map(|module| module.id.as_str())
            .collect::<BTreeSet<_>>();
        let mut targets = HashMap::new();
        for package in &packages {
            if package.main_rs.is_some() {
                let program = Program {
                    target: package.name.clone(),
                    example: false,
                };
                targets.insert(package.crate_root(), program);
            }
            for program in &package.programs {
                // Skipped when another crate has its name (see `rust::analyze`).
                if crates.contains(program.crate_name().as_str())
                    && !targets.contains_key(&program.crate_name())
                {
                    let target = Program {
                        target: program.target.clone(),
                        example: program.example,
                    };
                    targets.insert(program.crate_name(), target);
                }
            }
        }
        let programs = targets.keys().cloned().collect();
        Ok(Self {
            root,
            modules: analysis.modules,
            edges: analysis.edges,
            warnings: analysis.warnings,
            programs,
            targets,
        })
    }

    /// The workspace's root directory, canonicalized.
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// Every module's id, such as `vantage::server::watch`, sorted.
    pub(crate) fn module_ids(&self) -> impl Iterator<Item = &str> {
        self.modules.iter().map(|module| module.id.as_str())
    }

    /// What notes can be about: every module, and every crate or package as a
    /// whole, by its name. A Rust crate's root module has the crate's name.
    pub(crate) fn note_subjects(&self) -> Vec<&str> {
        let crates = self.modules.iter().map(|module| module.crate_name.as_str());
        let mut subjects = self.module_ids().chain(crates).collect::<Vec<_>>();
        subjects.sort_unstable();
        subjects.dedup();
        subjects
    }

    fn module(&self, id: &str) -> Option<&Module> {
        self.modules.iter().find(|module| module.id == id)
    }

    pub(crate) fn source_path(&self, module_id: &str) -> Option<&Path> {
        self.module(module_id)?.source_path.as_deref()
    }

    /// The module `name` refers to: a full id, a unique `::`-separated suffix
    /// of one such as `server::watch` or `crate::server::watch`, or its file's
    /// path. Otherwise the candidates, if any.
    pub(crate) fn resolve(&self, name: &str) -> std::result::Result<&str, Vec<&str>> {
        if let Some(module) = self.module(name) {
            return Ok(&module.id);
        }
        if name.ends_with(".rs") {
            return self
                .module_for_source(&self.root.join(name))
                .ok_or_else(Vec::new);
        }
        let name = name.strip_prefix("crate::").unwrap_or(name);
        let suffix = format!("::{name}");
        let candidates = self
            .module_ids()
            .filter(|id| id.ends_with(&suffix))
            .collect::<Vec<_>>();
        match candidates.as_slice() {
            [only] => Ok(only),
            _ => Err(candidates),
        }
    }

    /// A module's documentation comments, empty if it has none or does not exist.
    pub(crate) fn docs(&self, module_id: &str) -> &str {
        self.module(module_id)
            .map_or("", |module| module.docs.as_str())
    }

    /// The first paragraph of a module's documentation, as one line.
    pub(crate) fn summary(&self, module_id: &str) -> String {
        summary(self.docs(module_id))
    }

    /// The items a module makes visible outside itself.
    pub(crate) fn items(&self, module_id: &str) -> &[ApiItem] {
        self.module(module_id)
            .map_or(&[], |module| module.items.as_slice())
    }

    /// A module's tests, including those in its test-only submodules.
    pub(crate) fn tests(&self, module_id: &str) -> &[Test] {
        self.module(module_id)
            .map_or(&[], |module| module.tests.as_slice())
    }

    /// How to run test `name` of Rust module `module_id` alone: its crate,
    /// whether that crate is a binary (whose tests are in its binary's test
    /// harness), and the name the harness knows it by, such as
    /// `server::watch::tests::debounces`.
    pub(crate) fn rust_test(&self, module_id: &str, name: &str) -> Option<RustTest> {
        let module = self.module(module_id)?;
        // An example's tests are in no harness `cargo test` builds.
        if module.language != model::Language::Rust
            || self
                .program(&module.crate_name)
                .is_some_and(|program| program.example)
        {
            return None;
        }
        let test = module.tests.iter().find(|test| test.name == name)?;
        let inside = module_id
            .strip_prefix(&module.crate_name)
            .and_then(|rest| rest.strip_prefix("::"));
        Some(RustTest {
            crate_name: module.crate_name.clone(),
            binary: self.is_binary(&module.crate_name),
            filter: match inside {
                Some(inside) => format!("{inside}::{}", test.path),
                None => test.path.clone(),
            },
        })
    }

    /// Whether Rust crate `name`'s tests are in its program's test harness:
    /// it is a program with no library.
    pub(crate) fn is_binary(&self, name: &str) -> bool {
        self.has_program(name)
            && !self
                .module(name)
                .and_then(|root| root.source_path.as_deref())
                .is_some_and(|path| path.ends_with("lib.rs"))
    }

    /// Whether Rust crate `name` has a program to run.
    pub(crate) fn has_program(&self, name: &str) -> bool {
        self.programs.contains(name)
    }

    /// How cargo builds Rust crate `name`'s program, if it has one.
    pub(crate) fn program(&self, name: &str) -> Option<&Program> {
        self.targets.get(name)
    }

    /// The breakpoints the module view can set, by their keys (see the
    /// debugger's): each Rust module's visible functions and bevy systems,
    /// and its bevy schedules.
    pub(crate) fn module_view_breakpoints(&self) -> BTreeSet<String> {
        self.modules
            .iter()
            .filter(|module| module.language == model::Language::Rust)
            .flat_map(|module| {
                module.items.iter().filter_map(move |item| {
                    if item.schedule {
                        Some(format!("{}#schedule:{}", module.id, item.name))
                    } else if item.kind == "fn" && (!item.visibility.is_empty() || item.system) {
                        Some(format!("{}#{}", module.id, item.name))
                    } else {
                        None
                    }
                })
            })
            .collect()
    }

    /// Where each Rust module's code is (see `CodeRegion`), to tell which
    /// module a line of the running program belongs to.
    pub(crate) fn code_regions(&self) -> Vec<CodeRegion> {
        self.modules
            .iter()
            .filter(|module| module.language == model::Language::Rust)
            .filter_map(|module| Some((module, module.source_path.as_deref()?)))
            .flat_map(|(module, file)| rust::code_regions(&module.id, file))
            .collect()
    }

    /// The modules `module_id` depends on.
    pub(crate) fn uses(&self, module_id: &str) -> Vec<&str> {
        self.edges
            .iter()
            .filter(|edge| edge.source == module_id)
            .map(|edge| edge.target.as_str())
            .collect()
    }

    /// The modules that depend on `module_id`.
    pub(crate) fn used_by(&self, module_id: &str) -> Vec<&str> {
        self.edges
            .iter()
            .filter(|edge| edge.target == module_id)
            .map(|edge| edge.source.as_str())
            .collect()
    }

    /// The modules declared directly inside `module_id`.
    pub(crate) fn children(&self, module_id: &str) -> Vec<&str> {
        let prefix = format!("{module_id}::");
        self.module_ids()
            .filter(|id| {
                id.strip_prefix(&prefix)
                    .is_some_and(|rest| !rest.contains("::"))
            })
            .collect()
    }

    /// The shortest chain of dependencies from `from` to `to`, both included.
    pub(crate) fn dependency_path<'a>(
        &'a self,
        from: &'a str,
        to: &'a str,
    ) -> Option<Vec<&'a str>> {
        // Each reached module's predecessor on a shortest path; `from` has none.
        let mut previous = HashMap::from([(from, None)]);
        let mut queue = VecDeque::from([from]);
        while let Some(current) = queue.pop_front() {
            if current == to {
                let mut path = vec![to];
                while let Some(&Some(step)) = previous.get(path[path.len() - 1]) {
                    path.push(step);
                }
                path.reverse();
                return Some(path);
            }
            for next in self.uses(current) {
                previous.entry(next).or_insert_with(|| {
                    queue.push_back(next);
                    Some(current)
                });
            }
        }
        None
    }

    /// Problems found while analyzing, such as files that failed to parse.
    pub(crate) fn warnings(&self) -> &[String] {
        &self.warnings
    }

    /// The absolute path of `file`, given relative to the root, if it holds
    /// tests of `module_id`.
    pub(crate) fn module_file(&self, module_id: &str, file: &str) -> Option<PathBuf> {
        self.tests(module_id)
            .iter()
            .any(|test| test.file() == Some(file))
            .then(|| self.root.join(file))
    }

    /// The module `path` belongs to: the module whose source it is, or whose
    /// tests it holds, with the test file's path relative to the root.
    pub(crate) fn module_at(&self, path: &Path) -> Option<(&str, Option<&str>)> {
        if let Some(module) = self.module_for_source(path) {
            return Some((module, None));
        }
        let path = path.canonicalize().ok()?;
        self.modules.iter().find_map(|module| {
            let file = module
                .tests
                .iter()
                .filter_map(Test::file)
                .find(|file| self.root.join(file) == path)?;
            Some((module.id.as_str(), Some(file)))
        })
    }

    /// The module whose source file is `path`, if any. Module paths are under
    /// the canonical workspace root, so only `path` needs canonicalizing.
    fn module_for_source(&self, path: &Path) -> Option<&str> {
        let path = path.canonicalize().ok()?;
        self.modules
            .iter()
            .find(|module| module.source_path.as_deref() == Some(path.as_path()))
            .map(|module| module.id.as_str())
    }
}

/// `path` relative to `root`, with `/` separators, as the page and the CLI
/// show it; a path outside the root stays as it is.
pub(crate) fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::fs;

    use proptest::prelude::*;
    use serde_json::{Value, json};
    use tempfile::tempdir;

    use super::*;

    /// A workspace of in-memory modules: a crate `c` and its descendants, with
    /// edges between them.
    fn graph() -> impl Strategy<Value = Workspace> {
        let names = prop::sample::select(vec!["a", "b", "c"]);
        let paths = prop::collection::vec(prop::collection::vec(names, 1..=3), 0..8);
        paths
            .prop_map(|paths| {
                let mut ids = BTreeSet::from(["c".to_owned()]);
                for path in paths {
                    // Every ancestor of a module is a module too.
                    for length in 1..=path.len() {
                        ids.insert(format!("c::{}", path[..length].join("::")));
                    }
                }
                ids.into_iter().collect::<Vec<_>>()
            })
            .prop_flat_map(|ids| {
                let count = ids.len();
                let edges = prop::collection::vec((0..count, 0..count), 0..count * 2);
                (Just(ids), edges)
            })
            .prop_map(|(ids, edges)| {
                let edges = edges
                    .into_iter()
                    .filter(|(source, target)| source != target)
                    .map(|(source, target)| Edge {
                        source: ids[source].clone(),
                        target: ids[target].clone(),
                    })
                    .collect::<BTreeSet<_>>();
                Workspace {
                    root: PathBuf::new(),
                    modules: ids
                        .iter()
                        .map(|id| Module {
                            id: id.clone(),
                            crate_name: "c".to_owned(),
                            name: id.rsplit("::").next().unwrap_or(id).to_owned(),
                            docs: String::new(),
                            language: model::Language::Rust,
                            folded: false,
                            items: Vec::new(),
                            tests: Vec::new(),
                            source_path: None,
                            path: None,
                        })
                        .collect(),
                    edges: edges.into_iter().collect(),
                    warnings: Vec::new(),
                    programs: BTreeSet::new(),
                    targets: HashMap::new(),
                }
            })
    }

    /// Asks the Lean oracle (`analysis/oracle/Workspace.lean`) about `workspace`.
    fn oracle(workspace: &Workspace, query: Value) -> Option<Value> {
        let mut query = query;
        query["modules"] = json!(workspace.module_ids().collect::<Vec<_>>());
        query["edges"] = workspace
            .edges
            .iter()
            .map(|edge| json!([edge.source, edge.target]))
            .collect();
        crate::lean_oracle::ask(&query)
    }

    /// The module id of `workspace` that `pick` chooses.
    fn pick(workspace: &Workspace, pick: prop::sample::Index) -> &str {
        &workspace.modules[pick.index(workspace.modules.len())].id
    }

    proptest! {
        /// A dependency path exists exactly when the oracle finds one; it is as
        /// short as the oracle's and follows edges from `from` to `to`.
        #[test]
        fn finds_shortest_dependency_paths(
            workspace in graph(),
            from in any::<prop::sample::Index>(),
            to in any::<prop::sample::Index>(),
        ) {
            let (from, to) = (pick(&workspace, from), pick(&workspace, to));
            let found = workspace.dependency_path(from, to);
            let Some(answer) = oracle(&workspace, json!({ "query": "dependency_path", "from": from, "to": to })) else {
                return Ok(());
            };
            prop_assert_eq!(found.is_some(), !answer["path"].is_null());
            if let Some(path) = found {
                prop_assert_eq!(path.len(), answer["path"].as_array().unwrap().len());
                prop_assert_eq!((path[0], path[path.len() - 1]), (from, to));
                for step in path.windows(2) {
                    prop_assert!(workspace.uses(step[0]).contains(&step[1]), "{:?} is not an edge", step);
                }
            }
        }

        /// Children are the modules exactly one segment below a module.
        #[test]
        fn lists_children_as_the_oracle_does(workspace in graph(), parent in any::<prop::sample::Index>()) {
            let parent = pick(&workspace, parent);
            if let Some(answer) = oracle(&workspace, json!({ "query": "children", "parent": parent })) {
                prop_assert_eq!(json!(workspace.children(parent)), answer["children"].clone());
            }
        }

        /// Names resolve as the oracle says: full ids, unique `::` suffixes,
        /// optionally after `crate::`, and otherwise the candidates.
        #[test]
        fn resolves_names_as_the_oracle_does(
            workspace in graph(),
            module in any::<prop::sample::Index>(),
            drop in 0usize..3,
            crate_prefix in any::<bool>(),
        ) {
            let segments = pick(&workspace, module).split("::").collect::<Vec<_>>();
            let suffix = segments[drop.min(segments.len() - 1)..].join("::");
            let name = if crate_prefix { format!("crate::{suffix}") } else { suffix };
            let resolved = match workspace.resolve(&name) {
                Ok(id) => json!({ "found": id }),
                Err(candidates) => json!({ "candidates": candidates }),
            };
            if let Some(answer) = oracle(&workspace, json!({ "query": "resolve", "name": name })) {
                prop_assert_eq!(resolved, answer, "resolving `{}`", name);
            }
        }
    }

    #[test]
    fn discovers_file_and_inline_modules_with_their_docs() {
        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("Cargo.toml"),
            "[package]\nname = \"sample-app\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src")).unwrap();
        fs::write(
            temp.path().join("src/lib.rs"),
            "//! Crate docs.\nmod engine;\nmod inline { use crate::engine; }\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/engine.rs"),
            "//! Engine docs.\npub struct Engine;\n",
        )
        .unwrap();

        let workspace = Workspace::load(temp.path()).unwrap();
        let root = workspace.module("sample_app").unwrap();
        let engine = workspace.module("sample_app::engine").unwrap();
        let inline = workspace.module("sample_app::inline").unwrap();

        assert_eq!(root.docs, "Crate docs.");
        assert_eq!(engine.docs, "Engine docs.");
        assert!(
            engine
                .source_path
                .as_ref()
                .unwrap()
                .ends_with("src/engine.rs")
        );
        assert!(inline.source_path.is_none());
        assert_eq!(engine.path.as_deref(), Some("src/engine.rs"));
        assert!(inline.path.is_none());
    }

    #[test]
    fn finds_programs_in_src_bin_examples_and_the_manifest() {
        let temp = tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let path = temp.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        };
        write(
            "Cargo.toml",
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n\n[[bin]]\nname = \"named-tool\"\npath = \"tools/named.rs\"\n",
        );
        write("src/lib.rs", "pub mod engine;\n");
        write("src/engine.rs", "pub fn run() {}\n");
        write("src/main.rs", "fn main() { sample::engine::run(); }\n");
        write("src/bin/tool.rs", "fn main() {}\n#[test]\nfn checks() {}\n");
        write(
            "src/bin/multi/main.rs",
            "mod part;\nfn main() { part::go(); }\n",
        );
        write(
            "src/bin/multi/part.rs",
            "pub fn go() { sample::engine::run(); }\n",
        );
        write("examples/demo.rs", "fn main() {}\n#[test]\nfn shown() {}\n");
        write("tools/named.rs", "fn main() {}\n");
        let workspace = Workspace::load(temp.path()).unwrap();

        let ids = workspace.module_ids().collect::<Vec<_>>();
        for id in [
            "sample",
            "sample::engine",
            "tool",
            "multi",
            "multi::part",
            "demo",
            "named_tool",
        ] {
            assert!(ids.contains(&id), "{id} in {ids:?}");
        }
        assert!(
            workspace
                .edges
                .iter()
                .any(|edge| edge.source == "multi::part" && edge.target == "sample::engine")
        );
        assert_eq!(
            workspace
                .programs
                .iter()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["demo", "multi", "named_tool", "sample", "tool"]
        );
        let demo = workspace.program("demo").unwrap();
        assert_eq!((demo.target.as_str(), demo.example), ("demo", true));
        assert_eq!(
            workspace.program("named_tool").unwrap().target,
            "named-tool"
        );
        assert!(!workspace.program("tool").unwrap().example);
        assert!(workspace.rust_test("tool", "checks").unwrap().binary);
        assert!(workspace.rust_test("demo", "shown").is_none());
        assert!(!workspace.is_binary("sample"));
    }

    #[test]
    fn says_how_to_run_a_test_and_whose_code_a_line_is() {
        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("Cargo.toml"),
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src")).unwrap();
        fs::write(
            temp.path().join("src/lib.rs"),
            "mod engine;\n#[test]\nfn top() {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/engine.rs"),
            "pub fn run() {}\nmod inner {\n    fn x() {}\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn runs() {}\n}\n",
        )
        .unwrap();
        let workspace = Workspace::load(temp.path()).unwrap();
        let test = workspace.rust_test("sample::engine", "runs").unwrap();
        assert_eq!(test.filter, "engine::tests::runs");
        assert!(!test.binary);
        assert_eq!(workspace.rust_test("sample", "top").unwrap().filter, "top");
        assert!(workspace.rust_test("sample::engine", "nothing").is_none());

        let engine = workspace.root().join("src/engine.rs");
        let regions = workspace
            .code_regions()
            .into_iter()
            .filter(|region| region.file == engine)
            .map(|region| (region.module, region.lines))
            .collect::<Vec<_>>();
        assert_eq!(
            regions,
            [
                ("sample::engine".to_owned(), None),
                ("sample::engine::inner".to_owned(), Some((2, 4))),
                ("sample::engine::tests".to_owned(), Some((5, 9))),
            ]
        );
    }

    #[test]
    fn links_modules_referred_to_by_paths_in_active_code() {
        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("Cargo.toml"),
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src")).unwrap();
        fs::write(
            temp.path().join("src/lib.rs"),
            "mod engine;\nmod frame;\nmod unused;\n\
             fn start() -> Option<frame::Frame> { engine::run(); None }\n\
             #[cfg(any())]\nfn disabled() { unused::f(); }\n\
             enum Kind { On, #[cfg(test)] Off(unused::T) }\n\
             struct Holder { #[cfg(test)] off: unused::T }\n\
             impl Holder { #[cfg(test)] fn off() { unused::f(); } }\n\
             fn body() { #[cfg(test)] let _ = unused::f(); #[cfg(test)] unused::f(); #[cfg(test)] { unused::f(); } }\n\
             trait Check { #[cfg(test)] fn check() { unused::f(); } }\n\
             fn argument(#[cfg(test)] _x: unused::T) {}\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/engine.rs"),
            "pub fn run() { let _ = String::from(\"x\"); }\n",
        )
        .unwrap();
        fs::write(temp.path().join("src/frame.rs"), "pub struct Frame;\n").unwrap();
        fs::write(temp.path().join("src/unused.rs"), "pub fn f() {}\n").unwrap();

        let workspace = Workspace::load(temp.path()).unwrap();
        let edges = workspace
            .edges
            .iter()
            .map(|edge| (edge.source.as_str(), edge.target.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            edges,
            vec![("sample", "sample::engine"), ("sample", "sample::frame")]
        );
    }

    #[test]
    fn answers_questions_about_the_module_graph() {
        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("Cargo.toml"),
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src/server")).unwrap();
        // Declaring a module is not a dependency; using it is.
        fs::write(
            temp.path().join("src/lib.rs"),
            "mod cli;\nmod server;\nfn start() { cli::run(); }\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/cli.rs"),
            "use crate::server::watch;\npub fn run() {}\n",
        )
        .unwrap();
        fs::write(temp.path().join("src/server.rs"), "mod watch;\n").unwrap();
        fs::write(temp.path().join("src/server/watch.rs"), "//! Watches.\n").unwrap();

        let workspace = Workspace::load(temp.path()).unwrap();
        assert_eq!(workspace.resolve("watch"), Ok("sample::server::watch"));
        assert_eq!(
            workspace.resolve("server::watch"),
            Ok("sample::server::watch")
        );
        assert_eq!(
            workspace.resolve("crate::server::watch"),
            Ok("sample::server::watch")
        );
        assert_eq!(
            workspace.resolve("src/server/watch.rs"),
            Ok("sample::server::watch")
        );
        assert_eq!(workspace.resolve("missing"), Err(vec![]));
        assert_eq!(workspace.docs("sample::server::watch"), "Watches.");
        assert_eq!(
            workspace.children("sample"),
            ["sample::cli", "sample::server"]
        );
        assert_eq!(workspace.used_by("sample::server::watch"), ["sample::cli"]);
        assert_eq!(
            workspace.dependency_path("sample", "sample::server::watch"),
            Some(vec!["sample", "sample::cli", "sample::server::watch"])
        );
        assert_eq!(
            workspace.dependency_path("sample::server::watch", "sample"),
            None
        );
    }

    #[test]
    fn marks_configured_terminal_module_names_as_folded() {
        let temp = tempdir().unwrap();
        fs::write(
            temp.path().join("Cargo.toml"),
            "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("src/render_api")).unwrap();
        fs::create_dir_all(temp.path().join(".vantage")).unwrap();
        fs::write(
            temp.path().join(".vantage/config.toml"),
            "[module_graph]\nfold = [\"interface\", \"internal\"]\n",
        )
        .unwrap();
        fs::write(
            temp.path().join("src/lib.rs"),
            "mod internal;\nmod render_api;\n",
        )
        .unwrap();
        fs::write(temp.path().join("src/internal.rs"), "").unwrap();
        fs::write(
            temp.path().join("src/render_api.rs"),
            "mod interface;\nmod internal_tools;\n",
        )
        .unwrap();
        fs::write(temp.path().join("src/render_api/interface.rs"), "").unwrap();
        fs::write(temp.path().join("src/render_api/internal_tools.rs"), "").unwrap();

        let workspace = Workspace::load(temp.path()).unwrap();
        assert!(workspace.module("sample::internal").unwrap().folded);
        assert!(
            workspace
                .module("sample::render_api::interface")
                .unwrap()
                .folded
        );
        assert!(!workspace.module("sample::render_api").unwrap().folded);
        assert!(
            !workspace
                .module("sample::render_api::internal_tools")
                .unwrap()
                .folded
        );
    }
}
