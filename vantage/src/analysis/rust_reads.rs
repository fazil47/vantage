//! What each Rust function does with its parameters, read from its code
//! alone, for the debugger: which of the parameters' fields (or which
//! parameters, whole) its body uses, whether it reads them, assigns them,
//! or hands them on to another call (`helper(self.device)`), which counts
//! as a use too.

use std::path::{Path, PathBuf};

use serde::Serialize;
use syn::spanned::Spanned;
use syn::visit::{self, Visit};

/// One function's uses of its parameters, if it has any.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct FunctionReads {
    pub(crate) file: PathBuf,
    /// Where its signature is, first and last line (from 1): the debugger
    /// finds the compiled function by its first line in this span.
    pub(crate) lines: (usize, usize),
    pub(crate) uses: Vec<ParameterUse>,
    /// The parameters that are mutable references (`&mut self`,
    /// `x: &mut T`): what they lead to, the function can change.
    pub(crate) mutable: Vec<String>,
}

/// A parameter, or a field path into one (`["input", "device"]`), that the
/// function's body uses at `line`: reads, or assigns (`assigned`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ParameterUse {
    pub(crate) path: Vec<String>,
    pub(crate) line: usize,
    pub(crate) assigned: bool,
}

/// The functions of the Rust file `file` that use their parameters.
pub(crate) fn function_reads(file: &Path) -> Vec<FunctionReads> {
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let Ok(parsed) = syn::parse_file(&text) else {
        return Vec::new();
    };
    let mut functions = Functions {
        file,
        found: Vec::new(),
    };
    functions.visit_file(&parsed);
    proc_macro2::extra::invalidate_current_thread_spans();
    functions.found
}

/// A function of a Rust file, for setting a breakpoint on it: its name
/// (`Type::method` for a method, as the analysis names items), where its
/// signature is, first and last line (from 1), whether code outside its
/// module can call it, and its parameters and return type as its code
/// writes them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct FunctionDefinition {
    pub(crate) name: String,
    pub(crate) file: PathBuf,
    pub(crate) lines: (usize, usize),
    pub(crate) public: bool,
    pub(crate) inputs: Vec<Parameter>,
    /// None for a function returning `()`.
    pub(crate) output: Option<String>,
}

/// A parameter of a function: its name (`self` for the receiver; the
/// pattern as written for one that destructures) and its type (`&mut self`
/// for the receiver).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Parameter {
    pub(crate) name: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
}

/// Every function of the Rust file `file`, methods and nested ones included.
pub(crate) fn function_definitions(file: &Path) -> Vec<FunctionDefinition> {
    let Ok(text) = std::fs::read_to_string(file) else {
        return Vec::new();
    };
    let Ok(parsed) = syn::parse_file(&text) else {
        return Vec::new();
    };
    let mut definitions = Definitions {
        file,
        text: &text,
        owner: None,
        public_impl: false,
        found: Vec::new(),
    };
    definitions.visit_file(&parsed);
    proc_macro2::extra::invalidate_current_thread_spans();
    definitions.found
}

struct Definitions<'a> {
    file: &'a Path,
    text: &'a str,
    /// The type of the impl block being read, and whether it implements a
    /// trait (whose methods are as public as the trait).
    owner: Option<String>,
    public_impl: bool,
    found: Vec<FunctionDefinition>,
}

impl Definitions<'_> {
    fn add(&mut self, signature: &syn::Signature, visibility: &syn::Visibility, body: &syn::Block) {
        let name = signature.ident.to_string();
        self.found.push(FunctionDefinition {
            name: match &self.owner {
                Some(owner) => format!("{owner}::{name}"),
                None => name,
            },
            file: self.file.to_path_buf(),
            lines: (
                signature.span().start().line,
                body.brace_token.span.open().start().line,
            ),
            public: self.public_impl || !matches!(visibility, syn::Visibility::Inherited),
            inputs: signature
                .inputs
                .iter()
                .map(|input| match input {
                    syn::FnArg::Receiver(receiver) => Parameter {
                        name: "self".to_owned(),
                        kind: source_text(self.text, receiver.span()),
                    },
                    syn::FnArg::Typed(typed) => Parameter {
                        name: source_text(self.text, typed.pat.span()),
                        kind: source_text(self.text, typed.ty.span()),
                    },
                })
                .collect(),
            output: match &signature.output {
                syn::ReturnType::Default => None,
                syn::ReturnType::Type(_, kind) => Some(source_text(self.text, kind.span())),
            },
        });
    }
}

/// The code `span` covers in `text`, its runs of white space made one space.
fn source_text(text: &str, span: proc_macro2::Span) -> String {
    let (start, end) = (span.start(), span.end());
    let offset = |line: usize, column: usize| {
        text.split_inclusive('\n')
            .take(line - 1)
            .map(str::len)
            .sum::<usize>()
            + text
                .split_inclusive('\n')
                .nth(line - 1)
                .map_or(0, |row| row.chars().take(column).map(char::len_utf8).sum())
    };
    text.get(offset(start.line, start.column)..offset(end.line, end.column))
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

impl<'ast> Visit<'ast> for Definitions<'_> {
    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        let owner = self.owner.take();
        self.add(&item.sig, &item.vis, &item.block);
        visit::visit_item_fn(self, item);
        self.owner = owner;
    }

    fn visit_item_impl(&mut self, item: &'ast syn::ItemImpl) {
        let owner = match &*item.self_ty {
            syn::Type::Path(path) => path
                .path
                .segments
                .last()
                .map(|segment| segment.ident.to_string()),
            _ => None,
        };
        let saved = (
            self.owner.replace(owner.unwrap_or_default()),
            self.public_impl,
        );
        self.public_impl = item.trait_.is_some();
        visit::visit_item_impl(self, item);
        (self.owner, self.public_impl) = saved;
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        self.add(&item.sig, &item.vis, &item.block);
        let saved = (self.owner.take(), self.public_impl);
        self.public_impl = false;
        self.visit_block(&item.block);
        (self.owner, self.public_impl) = saved;
    }

    fn visit_item_trait(&mut self, item: &'ast syn::ItemTrait) {
        let saved = (self.owner.replace(item.ident.to_string()), self.public_impl);
        self.public_impl = !matches!(item.vis, syn::Visibility::Inherited);
        for inner in &item.items {
            if let syn::TraitItem::Fn(function) = inner
                && let Some(body) = &function.default
            {
                self.add(&function.sig, &syn::Visibility::Inherited, body);
            }
        }
        (self.owner, self.public_impl) = saved;
    }
}

/// Every function in a file, methods and nested functions included.
struct Functions<'a> {
    file: &'a Path,
    found: Vec<FunctionReads>,
}

impl Functions<'_> {
    fn function(&mut self, signature: &syn::Signature, start: usize, body: &syn::Block) {
        let parameters = signature
            .inputs
            .iter()
            .filter_map(|input| match input {
                syn::FnArg::Receiver(_) => Some("self".to_owned()),
                syn::FnArg::Typed(typed) => match &*typed.pat {
                    syn::Pat::Ident(ident) => Some(ident.ident.to_string()),
                    _ => None,
                },
            })
            .collect::<Vec<_>>();
        if !parameters.is_empty() {
            let mut uses = Uses {
                parameters: &parameters,
                found: Vec::new(),
            };
            uses.visit_block(body);
            if !uses.found.is_empty() {
                let mutable = signature
                    .inputs
                    .iter()
                    .filter_map(|input| match input {
                        syn::FnArg::Receiver(receiver) => (receiver.reference.is_some()
                            && receiver.mutability.is_some())
                        .then(|| "self".to_owned()),
                        syn::FnArg::Typed(typed) => match (&*typed.pat, &*typed.ty) {
                            (syn::Pat::Ident(ident), syn::Type::Reference(reference))
                                if reference.mutability.is_some() =>
                            {
                                Some(ident.ident.to_string())
                            }
                            _ => None,
                        },
                    })
                    .collect();
                self.found.push(FunctionReads {
                    file: self.file.to_path_buf(),
                    lines: (start, body.brace_token.span.open().start().line),
                    uses: uses.found,
                    mutable,
                });
            }
        }
        // Functions inside its body are functions of their own.
        self.visit_block(body);
    }
}

impl<'ast> Visit<'ast> for Functions<'_> {
    fn visit_item_fn(&mut self, item: &'ast syn::ItemFn) {
        self.function(&item.sig, item.sig.span().start().line, &item.block);
    }

    fn visit_impl_item_fn(&mut self, item: &'ast syn::ImplItemFn) {
        self.function(&item.sig, item.sig.span().start().line, &item.block);
    }

    fn visit_trait_item_fn(&mut self, item: &'ast syn::TraitItemFn) {
        if let Some(body) = &item.default {
            self.function(&item.sig, item.sig.span().start().line, body);
        }
    }
}

/// A function body's uses of the function's parameters.
struct Uses<'a> {
    parameters: &'a [String],
    found: Vec<ParameterUse>,
}

impl Uses<'_> {
    /// `expression` as a parameter or a field path into one, if it is.
    fn path(&self, expression: &syn::Expr) -> Option<Vec<String>> {
        match expression {
            syn::Expr::Path(path) if path.qself.is_none() => {
                let name = path.path.get_ident()?.to_string();
                self.parameters.contains(&name).then(|| vec![name])
            }
            syn::Expr::Field(field) => {
                let mut path = self.path(&field.base)?;
                path.push(match &field.member {
                    syn::Member::Named(name) => name.to_string(),
                    syn::Member::Unnamed(index) => index.index.to_string(),
                });
                Some(path)
            }
            syn::Expr::Paren(inner) => self.path(&inner.expr),
            _ => None,
        }
    }

    /// Whether `expression` only hands a parameter (or a field of one) on:
    /// it is one, or a reference to one, as a call's argument.
    fn handed_on(&self, expression: &syn::Expr) -> bool {
        match expression {
            syn::Expr::Reference(reference) => self.handed_on(&reference.expr),
            other => self.path(other).is_some(),
        }
    }

    fn arguments<'ast>(&mut self, arguments: impl Iterator<Item = &'ast syn::Expr>) {
        for argument in arguments {
            // Handed on whole (`&input.ui`): used as it is.
            if self.handed_on(argument) {
                let mut inner = argument;
                while let syn::Expr::Reference(reference) = inner {
                    inner = &reference.expr;
                }
                if let Some(path) = self.path(inner) {
                    self.record(path, inner, false);
                    continue;
                }
            }
            self.visit_expr(argument);
        }
    }

    fn record(&mut self, path: Vec<String>, expression: &syn::Expr, assigned: bool) {
        let line = expression.span().start().line;
        if !self
            .found
            .iter()
            .any(|used| used.path == path && used.assigned == assigned)
        {
            self.found.push(ParameterUse {
                path,
                line,
                assigned,
            });
        }
    }

    /// The expressions of a macro call, read as a comma-separated list
    /// (`format!("{}", self.name)`), if they are one.
    fn macro_arguments(&mut self, tokens: &proc_macro2::TokenStream) {
        use syn::parse::Parser;
        let list = syn::punctuated::Punctuated::<syn::Expr, syn::Token![,]>::parse_terminated;
        if let Ok(expressions) = list.parse2(tokens.clone()) {
            for expression in &expressions {
                self.visit_expr(expression);
            }
        }
    }
}

impl<'ast> Visit<'ast> for Uses<'_> {
    fn visit_expr(&mut self, expression: &'ast syn::Expr) {
        // The longest path into a parameter is the use, not its prefixes.
        if let Some(path) = self.path(expression) {
            self.record(path, expression, false);
            return;
        }
        visit::visit_expr(self, expression);
    }

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        self.visit_expr(&call.func);
        self.arguments(call.args.iter());
    }

    fn visit_expr_method_call(&mut self, call: &'ast syn::ExprMethodCall) {
        // Called on, it is used: `self.queue.write_buffer(..)`.
        self.visit_expr(&call.receiver);
        self.arguments(call.args.iter());
    }

    fn visit_expr_assign(&mut self, assign: &'ast syn::ExprAssign) {
        match self.path(&assign.left) {
            Some(path) => self.record(path, &assign.left, true),
            None => self.visit_expr(&assign.left),
        }
        self.visit_expr(&assign.right);
    }

    fn visit_local(&mut self, local: &'ast syn::Local) {
        // Taken apart, `let Input { device, queue } = input;` uses each field
        // it takes.
        if let Some(init) = &local.init
            && let Some(path) = self.path(&init.expr)
        {
            let fields = match &local.pat {
                syn::Pat::Struct(pattern) => pattern
                    .fields
                    .iter()
                    .map(|field| match &field.member {
                        syn::Member::Named(name) => name.to_string(),
                        syn::Member::Unnamed(index) => index.index.to_string(),
                    })
                    .collect(),
                syn::Pat::TupleStruct(pattern) => (0..pattern.elems.len())
                    .map(|index| index.to_string())
                    .collect(),
                _ => Vec::new(),
            };
            if !fields.is_empty() {
                for field in fields {
                    let mut taken = path.clone();
                    taken.push(field);
                    self.record(taken, &init.expr, false);
                }
                if let Some((_, otherwise)) = &init.diverge {
                    self.visit_expr(otherwise);
                }
                return;
            }
        }
        visit::visit_local(self, local);
    }

    fn visit_expr_macro(&mut self, call: &'ast syn::ExprMacro) {
        self.macro_arguments(&call.mac.tokens);
    }

    fn visit_stmt_macro(&mut self, call: &'ast syn::StmtMacro) {
        self.macro_arguments(&call.mac.tokens);
    }

    // Functions inside the body are functions of their own.
    fn visit_item_fn(&mut self, _: &'ast syn::ItemFn) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn uses(code: &str) -> Vec<(String, bool)> {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("lib.rs");
        std::fs::write(&file, code).unwrap();
        function_reads(&file)
            .into_iter()
            .flat_map(|function| function.uses)
            .map(|used| (used.path.join("."), used.assigned))
            .collect()
    }

    #[test]
    fn finds_the_parameter_fields_a_body_uses_those_it_hands_on_too() {
        let found = uses(
            "fn render(input: Input, mut out: Out, parts: Parts) {
                let device = &input.device;
                let Parts { a, b: renamed } = parts;
                input.queue.submit(helper(input.target, &input.ui));
                out.count = 1;
                println!(\"{}\", input.label);
            }",
        );
        assert_eq!(
            found,
            [
                ("input.device".to_owned(), false),
                ("parts.a".to_owned(), false),
                ("parts.b".to_owned(), false),
                ("input.queue".to_owned(), false),
                ("input.target".to_owned(), false),
                ("input.ui".to_owned(), false),
                ("out.count".to_owned(), true),
                ("input.label".to_owned(), false),
            ]
        );
    }

    #[test]
    fn lists_every_function_with_its_type_and_whether_it_is_public() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("lib.rs");
        std::fs::write(
            &file,
            "fn setup() {}\npub struct Graph;\nimpl Graph {\n    pub fn render(&self) {}\n    fn step(&self) {}\n}\nimpl Default for Graph {\n    fn default() -> Self { Graph }\n}\n",
        )
        .unwrap();
        let found = function_definitions(&file)
            .into_iter()
            .map(|function| (function.name, function.lines.0, function.public))
            .collect::<Vec<_>>();
        assert_eq!(
            found,
            [
                ("setup".to_owned(), 1, false),
                ("Graph::render".to_owned(), 4, true),
                ("Graph::step".to_owned(), 5, false),
                ("Graph::default".to_owned(), 8, true),
            ]
        );
    }

    #[test]
    fn gives_each_functions_parameters_and_return_type_as_written() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("lib.rs");
        std::fs::write(
            &file,
            "struct Graph;\nimpl Graph {\n    fn render(&mut self, ui: Res<'_, Ui>,\n        (a, b): (u32,\n u32)) -> Option<&str> { None }\n}\nfn draw() {}\n",
        )
        .unwrap();
        let found = function_definitions(&file);
        let inputs = found[0]
            .inputs
            .iter()
            .map(|input| (input.name.as_str(), input.kind.as_str()))
            .collect::<Vec<_>>();
        assert_eq!(
            inputs,
            [
                ("self", "&mut self"),
                ("ui", "Res<'_, Ui>"),
                ("(a, b)", "(u32, u32)")
            ]
        );
        assert_eq!(found[0].output.as_deref(), Some("Option<&str>"));
        assert_eq!(found[1].output, None);
    }

    #[test]
    fn finds_a_methods_uses_of_self_and_where_its_signature_is() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("lib.rs");
        std::fs::write(
            &file,
            "struct Graph;\nimpl Graph {\n    pub fn render(\n        &mut self,\n    ) {\n        self.schedule.run();\n    }\n}\n",
        )
        .unwrap();
        let found = function_reads(&file);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].lines, (3, 5));
        assert_eq!(found[0].uses[0].path, ["self", "schedule"]);
        assert_eq!(found[0].mutable, ["self"]);
    }
}
