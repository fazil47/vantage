//! What each Rust function does with its parameters, read from its code
//! alone, for the debugger's data-flow arrows: which of the parameters'
//! fields (or which parameters, whole) its body uses, and which it only
//! hands on to another call (`helper(self.device)`), which are left out,
//! as the function they are handed to uses them, or does not.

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
            if !self.handed_on(argument) {
                self.visit_expr(argument);
            }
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
    fn finds_the_parameter_fields_a_body_uses_not_those_it_hands_on() {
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
                ("out.count".to_owned(), true),
                ("input.label".to_owned(), false),
            ]
        );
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
