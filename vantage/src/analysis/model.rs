//! The analysis's data: modules, the dependency edges between them, and what
//! each module exposes and tests. The walks in `rust` and `javascript` build
//! them; `Workspace` answers questions about them.

use std::path::PathBuf;

use serde::Serialize;

/// What one language's analysis finds: its modules, the dependencies between
/// them, and problems such as files that failed to parse.
pub(super) struct Analysis {
    pub(super) modules: Vec<Module>,
    pub(super) edges: Vec<Edge>,
    pub(super) warnings: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Language {
    Rust,
    JavaScript,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct Module {
    pub(super) id: String,
    /// The Rust crate, or the JavaScript package.
    pub(super) crate_name: String,
    pub(super) name: String,
    pub(super) language: Language,
    pub(super) docs: String,
    pub(super) folded: bool,
    pub(super) items: Vec<ApiItem>,
    pub(super) tests: Vec<Test>,
    /// Its own file, absent for an inline module.
    #[serde(skip)]
    pub(super) source_path: Option<PathBuf>,
    /// Its own file relative to the workspace root, with `/` separators, for
    /// the page. Set once the root is known.
    pub(super) path: Option<String>,
}

/// An item a module makes visible outside itself, such as `pub(crate) fn load`.
/// It displays as its declaration, like `pub(crate) fn Workspace::load`.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct ApiItem {
    pub(super) visibility: String,
    pub(super) kind: &'static str,
    /// A method is named `Type::method`; a re-export by its path.
    pub(super) name: String,
    /// Where its name is, in the module's file.
    pub(super) line: usize,
    pub(super) summary: String,
    /// A struct labelling a bevy schedule (deriving `ScheduleLabel`), which
    /// can have a breakpoint as its schedule runs.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) schedule: bool,
    /// A function its module registers as a bevy system (passes to an
    /// `add_systems`), listed whether or not it is visible outside (a
    /// private one with no visibility).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) system: bool,
}

impl ApiItem {
    pub(crate) fn line(&self) -> usize {
        self.line
    }

    /// The first paragraph of its docs.
    pub(crate) fn summary(&self) -> &str {
        &self.summary
    }
}

impl std::fmt::Display for ApiItem {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if !self.visibility.is_empty() {
            write!(formatter, "{} ", self.visibility)?;
        }
        write!(formatter, "{} {}", self.kind, self.name)?;
        if self.schedule {
            formatter.write_str(" (bevy schedule)")?;
        }
        if self.system {
            formatter.write_str(" (bevy system)")?;
        }
        Ok(())
    }
}

/// A test of a module: in Rust a test function in the module or its test-only
/// submodules, such as `#[cfg(test)] mod tests`, including those a `proptest!`
/// block declares; in JavaScript an `it` or `test` call in a test file.
#[derive(Debug, Clone, Serialize)]
pub(crate) struct Test {
    pub(super) name: String,
    /// Its path in its module's code, through the test modules it is in,
    /// such as `tests::saves`: what Rust's test harness names it after the
    /// module's own path. The name, in JavaScript.
    pub(super) path: String,
    /// The test's own file, relative to the workspace root, when it is not
    /// the module's (JavaScript test files).
    pub(super) file: Option<String>,
    /// Where it starts, in its own file or else the module's.
    pub(super) line: usize,
    /// Whether it checks a property on generated inputs.
    pub(super) property: bool,
    /// The Quint model a model-based test replays (quint-connect's
    /// `#[quint_run]` and `#[quint_test]`), as its `spec` names it: relative
    /// to the test's package.
    pub(super) model: Option<String>,
    pub(super) summary: String,
}

impl Test {
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    pub(crate) fn line(&self) -> usize {
        self.line
    }

    pub(crate) fn file(&self) -> Option<&str> {
        self.file.as_deref()
    }

    pub(crate) fn is_property(&self) -> bool {
        self.property
    }

    pub(crate) fn model(&self) -> Option<&str> {
        self.model.as_deref()
    }

    /// The first paragraph of its docs.
    pub(crate) fn summary(&self) -> &str {
        &self.summary
    }
}

/// Code that belongs to `module`: all of `file`, or only `lines` (first and
/// last, from 1) for an inline module. A line belongs to the region that is
/// smallest among those containing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CodeRegion {
    pub(crate) module: String,
    pub(crate) file: PathBuf,
    pub(crate) lines: Option<(usize, usize)>,
}

/// `source` depends on `target`: it uses it in a `use` or a path in its code.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub(super) struct Edge {
    pub(super) source: String,
    pub(super) target: String,
}

/// The first paragraph of `docs` as one line.
pub(super) fn summary(docs: &str) -> String {
    docs.lines()
        .map(str::trim)
        .skip_while(|line| line.is_empty())
        .take_while(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}
