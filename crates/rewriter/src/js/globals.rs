use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, Ordering};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, BindingPattern, CallExpression, Expression, IdentifierReference,
    SimpleAssignmentTarget, UnaryExpression,
};
use oxc_ast::ast_kind::AstKind;
use oxc_ast_visit::{walk, Visit};
use oxc_parser::ParseOptions;
use oxc_semantic::{ReferenceFlags, Semantic, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, Span};

pub const VLOC: &str = "__zl";

pub const ANC: &str = "__zlAnc";

pub const RG: &str = "__zlRG";

const IEVAL: &str = "__zlIEval";
// Keep the previous native path until the realm installs its rewriting wrapper.
const IEVAL_REF: &str = "(typeof __zlIEval === \"function\" ? __zlIEval : eval)";
const RG_OPEN: &str = "__zlRG(";

const DOC_URL: &str = "__zl.href";
const DOC_BASE: &str = "__zl.baseURI";
const DOC_DOMAIN: &str = "__zl.hostname";
const VLOC_ORIGIN: &str = "__zl.origin";
const ZLPL_BRACKET: &str = "[Symbol.for(\"__zlLocation\")]";
const ZLPL_KEY: &str = "Symbol.for(\"__zlLocation\")";
const ZLTOP_BRACKET: &str = "[Symbol.for(\"__zlTop\")]";
const ZLPAR_BRACKET: &str = "[Symbol.for(\"__zlParent\")]";
const ZLEVAL_BRACKET: &str = "[Symbol.for(\"__zlEval\")]";
const ZLP_OPEN: &str = "__zlP((";
const ZLP_CLOSE: &str = "))";
const ANC_LOC_OPEN: &str = "__zlAncLoc(";
const ANC_PM_OPEN: &str = "__zlAncPm(";
const ANC_STR_ORIGIN: &str = "__zlAncStr(\"topOrigin\")";
const ANC_STR_TITLE: &str = "__zlAncStr(\"topTitle\")";

const ANTFRAME_SINK: &str = "self.zl_antiframe";

const WINDOW_CLASS: [&str; 3] = ["window", "self", "globalThis"];

const WINDOW_IDENTS: [&str; 5] = ["window", "self", "globalThis", "top", "parent"];

const RECEIVERS: [&str; 6] = ["window", "self", "globalThis", "document", "top", "parent"];

pub const MAX_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn lenient_options() -> ParseOptions {
    ParseOptions {
        allow_return_outside_function: true,
        ..ParseOptions::default()
    }
}

static PARSED: AtomicU32 = AtomicU32::new(0);
static FAILED: AtomicU32 = AtomicU32::new(0);
static RENAMED: AtomicU32 = AtomicU32::new(0);

pub fn stats_string() -> String {
    format!(
        "{},{},{}",
        PARSED.load(Ordering::Relaxed),
        FAILED.load(Ordering::Relaxed),
        RENAMED.load(Ordering::Relaxed)
    )
}

pub fn rewrite_globals(js: &str) -> String {
    rewrite_with_reason(js, MAX_BYTES).0
}

pub fn rewrite_globals_frame(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, false).0
}

pub fn rewrite_globals_sentinel(js: &str) -> String {
    rewrite_with_reason_frame(js, MAX_BYTES, true, true).0
}

pub fn rewrite_globals_dynamic(js: &str, frame: bool, sentinel: bool) -> String {
    rewrite_with_reason_full(js, MAX_BYTES, frame, sentinel, true, true, false).0
}

pub fn rewrite_globals_ancestor(js: &str) -> String {
    rewrite_with_reason_ancestor(js, MAX_BYTES, true, true).0
}

pub(crate) fn rewrite_with_reason_ancestor(
    js: &str,
    cap: usize,
    dynamic: bool,
    run_eval: bool,
) -> (String, &'static str) {
    rewrite_with_reason_full(js, cap, true, false, dynamic, run_eval, true)
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 128
}

#[inline]
pub(crate) fn has_ident_word(js: &str, needle: &str) -> bool {
    let bytes = js.as_bytes();
    let nlen = needle.len();
    let mut from = 0usize;
    while let Some(rel) = js[from..].find(needle) {
        let start = from + rel;
        let end = start + nlen;
        let left_ok = start == 0 || !is_ident_byte(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_ident_byte(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

fn has_globals_candidate(js: &str, frame: bool, sentinel: bool) -> bool {
    if has_ident_word(js, "location") {
        return true;
    }
    let has_doc = has_ident_word(js, "document");
    if has_doc
        && (has_ident_word(js, "URL")
            || has_ident_word(js, "documentURI")
            || has_ident_word(js, "baseURI")
            || has_ident_word(js, "domain"))
    {
        return true;
    }
    let has_win = has_ident_word(js, "window")
        || has_ident_word(js, "self")
        || has_ident_word(js, "globalThis");
    if has_win && (has_ident_word(js, "origin") || has_ident_word(js, "domain")) {
        return true;
    }
    let has_ancestor = has_ident_word(js, "top") || has_ident_word(js, "parent");
    if has_ancestor && (!frame || sentinel) {
        return true;
    }
    frame && !sentinel && has_ancestor && has_ident_word(js, "postMessage")
}

struct CandidateCheck {
    frame: bool,
    sentinel: bool,
    run_eval: bool,
    found: bool,
}

impl<'a> Visit<'a> for CandidateCheck {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        if self.found {
            return;
        }
        match kind {
            AstKind::IdentifierReference(id) => {
                let n = id.name.as_str();
                if n == "location"
                    || ((!self.frame || self.sentinel) && (n == "top" || n == "parent"))
                {
                    self.found = true;
                }
            }
            AstKind::StaticMemberExpression(m) => {
                let p = m.property.name.as_str();
                if matches!(
                    p,
                    "location" | "URL" | "documentURI" | "baseURI" | "domain" | "origin"
                ) || ((!self.frame || self.sentinel) && matches!(p, "top" | "parent"))
                    || (self.frame && !self.sentinel && p == "postMessage")
                {
                    self.found = true;
                }
            }
            AstKind::ComputedMemberExpression(m) => {
                if let Some(key) = fold_computed_key(&m.expression) {
                    if matches!(
                        key.as_str(),
                        "location" | "URL" | "documentURI" | "baseURI" | "domain" | "origin"
                    ) || ((!self.frame || self.sentinel)
                        && matches!(key.as_str(), "top" | "parent"))
                        || (self.frame && !self.sentinel && key == "postMessage")
                    {
                        self.found = true;
                    }
                }
            }
            AstKind::CallExpression(c) if self.run_eval => match &c.callee {
                Expression::Identifier(id) if id.name == "eval" => self.found = true,
                Expression::StaticMemberExpression(m) if m.property.name == "eval" => {
                    self.found = true;
                }
                _ => {}
            },
            _ => {}
        }
    }
}

pub fn rewrite_eval_calls(js: &str) -> String {
    if js.len() > MAX_BYTES || !has_ident_word(js, "eval") {
        return js.to_string();
    }
    let allocator = Allocator::default();
    let Some(program) = crate::js::parse_module_or_script(&allocator, js) else {
        return js.to_string();
    };
    let semantic = SemanticBuilder::new().build(&program).semantic;
    let mut edits: Vec<(usize, usize, Cow<'static, str>)> = Vec::new();
    let mut walker = EvalWalker {
        semantic: &semantic,
        edits: &mut edits,
        parents: Vec::new(),
    };
    walker.visit_program(&program);
    if edits.is_empty() {
        return js.to_string();
    }
    edits.sort_by_key(|&(s, e, _)| (s, e));
    let mut out = String::with_capacity(js.len() + edits.len() * (RG.len() + 3));
    let mut pos = 0usize;
    for (start, end, repl) in &edits {
        // overlapping or reversed edits would slice backwards: drop the inner one
        if *start < pos || *end > js.len() || *start > *end {
            continue;
        }
        out.push_str(&js[pos..*start]);
        out.push_str(repl);
        pos = *end;
    }
    out.push_str(&js[pos..]);
    out
}

fn window_eval_receiver(e: &Expression<'_>) -> bool {
    match e {
        Expression::Identifier(id) => matches!(
            id.name.as_str(),
            "window" | "self" | "globalThis" | "top" | "parent" | "frames"
        ),
        Expression::StaticMemberExpression(m) => {
            matches!(
                m.property.name.as_str(),
                "contentWindow" | "contentDocument"
            )
        }
        Expression::ParenthesizedExpression(p) => window_eval_receiver(&p.expression),
        _ => false,
    }
}

fn is_rg_call(c: &CallExpression<'_>) -> bool {
    matches!(
        c.callee.get_inner_expression(),
        Expression::Identifier(f) if f.name == RG
    )
}

fn is_wrapped_rg_argument(arg: &Argument<'_>) -> bool {
    match arg {
        Argument::CallExpression(c) => is_rg_call(c),
        Argument::ParenthesizedExpression(p) => matches!(
            p.expression.get_inner_expression(),
            Expression::CallExpression(c) if is_rg_call(c)
        ),
        _ => false,
    }
}

fn is_ieval_fallback(parent: Option<&AstKind<'_>>, id: &IdentifierReference<'_>) -> bool {
    matches!(
        parent,
        Some(AstKind::ConditionalExpression(c))
            if c.alternate.span() == id.span
                && matches!(
                    c.consequent.get_inner_expression(),
                    Expression::Identifier(v) if v.name == IEVAL
                )
                && matches!(
                    c.test.get_inner_expression(),
                    Expression::BinaryExpression(b)
                        if b.operator.as_str() == "==="
                            && matches!(
                                b.left.get_inner_expression(),
                                Expression::UnaryExpression(u)
                                    if u.operator.as_str() == "typeof"
                                        && matches!(
                                            u.argument.get_inner_expression(),
                                            Expression::Identifier(v) if v.name == IEVAL
                                        )
                            )
                            && matches!(
                                b.right.get_inner_expression(),
                                Expression::StringLiteral(s)
                                    if s.value.as_str().is_some_and(|v| v == "function")
                            )
                )
    )
}

struct EvalWalker<'a, 's> {
    semantic: &'s Semantic<'a>,
    edits: &'s mut Vec<(usize, usize, Cow<'static, str>)>,
    parents: Vec<AstKind<'a>>,
}

impl<'a, 's> EvalWalker<'a, 's> {
    fn is_global_eval(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id.get().is_some_and(|rid| {
            let reference = self.semantic.scoping().get_reference(rid);
            reference.symbol_id().is_none()
                && reference.flags().contains(ReferenceFlags::Read)
                && !reference.flags().contains(ReferenceFlags::Write)
        })
    }
}

impl<'a, 's> Visit<'a> for EvalWalker<'a, 's> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        self.parents.push(kind);
    }

    fn leave_node(&mut self, _kind: AstKind<'a>) {
        self.parents.pop();
    }

    fn visit_expression(&mut self, it: &Expression<'a>) {
        if let Expression::Identifier(id) = it {
            if id.name == "eval" && self.is_global_eval(id) {
                let parent = self.parents.last();
                let ancestor = self
                    .parents
                    .iter()
                    .rev()
                    .find(|kind| !matches!(kind, AstKind::ParenthesizedExpression(_)));
                let direct = matches!(
                    ancestor,
                    Some(AstKind::CallExpression(c))
                        if !c.optional
                            && matches!(
                                c.callee.get_inner_expression(),
                                Expression::Identifier(inner) if inner.span == id.span
                            )
                );
                let deleted = matches!(
                    ancestor,
                    Some(AstKind::UnaryExpression(u))
                        if u.operator.as_str() == "delete"
                            && matches!(
                                u.argument.get_inner_expression(),
                                Expression::Identifier(inner) if inner.span == id.span
                            )
                );
                let fallback = is_ieval_fallback(parent, id);
                if !direct && !deleted && !fallback {
                    let shorthand = matches!(
                        parent,
                        Some(AstKind::ObjectProperty(p))
                            if p.shorthand && p.value.span() == id.span
                    );
                    let statement_start = self.parents.windows(2).any(|w| {
                        matches!(
                            (&w[0], &w[1]),
                            (AstKind::Program(_)
                                | AstKind::BlockStatement(_)
                                | AstKind::FunctionBody(_)
                                | AstKind::SwitchCase(_)
                                | AstKind::StaticBlock(_),
                             AstKind::ExpressionStatement(s))
                                if s.span.start == id.span.start
                        )
                    });
                    let repl = if shorthand {
                        Cow::Owned(format!("eval: {IEVAL_REF}"))
                    } else if statement_start {
                        Cow::Owned(format!(";{IEVAL_REF}"))
                    } else {
                        Cow::Borrowed(IEVAL_REF)
                    };
                    self.edits
                        .push((id.span.start as usize, id.span.end as usize, repl));
                }
            }
        }
        walk::walk_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let bare = match it.callee.get_inner_expression() {
            Expression::Identifier(id) => id.name == "eval" && self.is_global_eval(id),
            Expression::StaticMemberExpression(m) => {
                m.property.name == "eval" && window_eval_receiver(&m.object)
            }
            _ => false,
        };
        if bare && !it.optional && !it.arguments.is_empty() {
            let first = &it.arguments[0];
            if let Argument::SpreadElement(_) = first {
            } else if is_wrapped_rg_argument(first) {
                // Already wrapped: the cache-hit path re-runs this pass
                // or every hit stacks another __zlRG layer.
            } else {
                let span = first.span();
                let (s, e) = (span.start as usize, span.end as usize);
                self.edits.push((s, s, Cow::Borrowed(RG_OPEN)));
                self.edits.push((e, e, Cow::Borrowed(")")));
            }
        }
        walk::walk_call_expression(self, it);
    }
}

pub fn rewrite_with_reason(js: &str, cap: usize) -> (String, &'static str) {
    rewrite_with_reason_frame(js, cap, false, false)
}

pub(crate) fn rewrite_with_reason_frame(
    js: &str,
    cap: usize,
    frame: bool,
    sentinel: bool,
) -> (String, &'static str) {
    rewrite_with_reason_full(js, cap, frame, sentinel, false, false, false)
}

pub(crate) fn rewrite_with_reason_full(
    js: &str,
    cap: usize,
    frame: bool,
    sentinel: bool,
    dynamic: bool,
    run_eval: bool,
    ancestor_strings: bool,
) -> (String, &'static str) {
    // (document.URL) and the bracket form (document["URL"]);

    if js.len() > cap.min(MAX_BYTES) {
        return (js.to_string(), "size-cap");
    }
    let has_static_candidate = has_globals_candidate(js, frame, sentinel);
    let has_dynamic_candidate = dynamic && js.contains('[');
    let has_eval_candidate = run_eval && has_ident_word(js, "eval");
    let has_ancestor_candidate =
        ancestor_strings && frame && !sentinel && has_ident_word(js, "top");
    let has_legacy_candidate = has_static_candidate || has_dynamic_candidate || has_eval_candidate;
    if !(has_legacy_candidate || has_ancestor_candidate) {
        return (js.to_string(), "no-candidate");
    }
    let Some(edits) = collect(
        js,
        frame,
        sentinel,
        dynamic,
        has_eval_candidate,
        ancestor_strings,
        has_legacy_candidate,
    ) else {
        FAILED.fetch_add(1, Ordering::Relaxed);
        return (js.to_string(), "parse-failure");
    };
    if edits.is_empty() {
        return (js.to_string(), "no-reads");
    }
    PARSED.fetch_add(1, Ordering::Relaxed);
    RENAMED.fetch_add(edits.len() as u32, Ordering::Relaxed);
    let mut out = String::with_capacity(js.len() + edits.len() * (VLOC.len() + 5));
    let mut pos = 0usize;
    for (start, end, repl) in &edits {
        // overlapping or reversed edits would slice backwards: drop the inner one
        if *start < pos || *end > js.len() || *start > *end {
            continue;
        }
        out.push_str(&js[pos..*start]);
        out.push_str(repl);
        pos = *end;
    }
    out.push_str(&js[pos..]);
    (out, "rewritten")
}

#[derive(Clone, Copy)]
enum AncestorStringKind {
    Origin,
    Title,
}

struct AncestorStringCollector<'a, 's> {
    sem: &'s Semantic<'a>,
    edits: &'s mut Vec<(usize, usize, Cow<'static, str>)>,
    native_stack: Vec<Span>,
    delete_stack: Vec<Span>,
    member_stack: Vec<Span>,
}

impl<'a, 's> AncestorStringCollector<'a, 's> {
    fn unshadowed_global(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id
            .get()
            .is_some_and(|rid| self.sem.scoping().get_reference(rid).symbol_id().is_none())
    }

    fn covered(stack: &[Span], span: Span) -> bool {
        stack
            .iter()
            .any(|target| target.start <= span.start && span.end <= target.end)
    }

    fn suppressed(&self, span: Span) -> bool {
        Self::covered(&self.native_stack, span)
            || self.delete_stack.contains(&span)
            || Self::covered(&self.member_stack, span)
    }

    fn top_root(&self, expression: &Expression<'_>) -> bool {
        match expression {
            Expression::Identifier(id) => id.name.as_str() == "top" && self.unshadowed_global(id),
            Expression::StaticMemberExpression(member) => {
                if member.optional || member.property.name.as_str() != "top" {
                    return false;
                }
                match &member.object {
                    Expression::Identifier(id) => {
                        WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id)
                    }
                    _ => false,
                }
            }
            Expression::ComputedMemberExpression(member) => {
                if member.optional
                    || fold_computed_key(&member.expression).as_deref() != Some("top")
                {
                    return false;
                }
                match &member.object {
                    Expression::Identifier(id) => {
                        WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id)
                    }
                    _ => false,
                }
            }
            Expression::ParenthesizedExpression(paren) => self.top_root(&paren.expression),
            _ => false,
        }
    }

    fn location_root(&self, expression: &Expression<'_>) -> bool {
        match expression {
            Expression::StaticMemberExpression(member) => {
                !member.optional
                    && member.property.name.as_str() == "location"
                    && self.top_root(&member.object)
            }
            Expression::ComputedMemberExpression(member) => {
                !member.optional
                    && fold_computed_key(&member.expression).as_deref() == Some("location")
                    && self.top_root(&member.object)
            }
            Expression::ParenthesizedExpression(paren) => self.location_root(&paren.expression),
            _ => false,
        }
    }

    fn document_root(&self, expression: &Expression<'_>) -> bool {
        match expression {
            Expression::StaticMemberExpression(member) => {
                !member.optional
                    && member.property.name.as_str() == "document"
                    && self.top_root(&member.object)
            }
            Expression::ComputedMemberExpression(member) => {
                !member.optional
                    && fold_computed_key(&member.expression).as_deref() == Some("document")
                    && self.top_root(&member.object)
            }
            Expression::ParenthesizedExpression(paren) => self.document_root(&paren.expression),
            _ => false,
        }
    }

    fn collect_member(
        &mut self,
        span: Span,
        object: &Expression<'_>,
        property: &str,
        optional: bool,
    ) {
        if optional || self.suppressed(span) {
            return;
        }
        let kind = match property {
            "origin" if self.location_root(object) => AncestorStringKind::Origin,
            "title" if self.document_root(object) => AncestorStringKind::Title,
            _ => return,
        };
        let replacement = match kind {
            AncestorStringKind::Origin => ANC_STR_ORIGIN,
            AncestorStringKind::Title => ANC_STR_TITLE,
        };
        self.edits.push((
            span.start as usize,
            span.end as usize,
            Cow::Borrowed(replacement),
        ));
    }
}

impl<'a, 's> Visit<'a> for AncestorStringCollector<'a, 's> {
    fn visit_simple_assignment_target(&mut self, it: &SimpleAssignmentTarget<'a>) {
        self.native_stack.push(it.span());
        walk::walk_simple_assignment_target(self, it);
        self.native_stack.pop();
    }

    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        if it.operator.as_str() == "delete" {
            let span = it.argument.get_inner_expression().span();
            self.native_stack.push(span);
            self.delete_stack.push(span);
            walk::walk_unary_expression(self, it);
            self.delete_stack.pop();
            self.native_stack.pop();
            return;
        }
        walk::walk_unary_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        self.native_stack.push(it.callee.span());
        walk::walk_call_expression(self, it);
        self.native_stack.pop();
    }

    fn visit_new_expression(&mut self, it: &oxc_ast::ast::NewExpression<'a>) {
        self.native_stack.push(it.callee.span());
        walk::walk_new_expression(self, it);
        self.native_stack.pop();
    }

    fn visit_static_member_expression(&mut self, it: &oxc_ast::ast::StaticMemberExpression<'a>) {
        self.collect_member(
            it.span(),
            &it.object,
            it.property.name.as_str(),
            it.optional,
        );
        self.member_stack.push(it.span());
        walk::walk_static_member_expression(self, it);
        self.member_stack.pop();
    }

    fn visit_computed_member_expression(
        &mut self,
        it: &oxc_ast::ast::ComputedMemberExpression<'a>,
    ) {
        if let Some(key) = fold_computed_key(&it.expression) {
            self.collect_member(it.span(), &it.object, &key, it.optional);
        }
        self.member_stack.push(it.span());
        walk::walk_computed_member_expression(self, it);
        self.member_stack.pop();
    }
}

fn collect(
    js: &str,
    frame: bool,
    sentinel: bool,
    dynamic: bool,
    run_eval: bool,
    ancestor_strings: bool,
    legacy_candidate: bool,
) -> Option<Vec<(usize, usize, Cow<'static, str>)>> {
    let allocator = Allocator::default();
    let program = crate::js::parse_module_or_script(&allocator, js)?;
    let ancestor_candidate = ancestor_strings && frame && !sentinel && has_ident_word(js, "top");
    if !dynamic {
        let mut cc = CandidateCheck {
            frame,
            sentinel,
            run_eval,
            found: false,
        };
        cc.visit_program(&program);
        if !cc.found && !ancestor_candidate {
            return Some(Vec::new());
        }
    }
    let built = SemanticBuilder::new().build(&program);
    let semantic = built.semantic;

    let mut edits: Vec<(usize, usize, Cow<'static, str>)> = Vec::new();
    if ancestor_strings && frame && !sentinel {
        let mut collector = AncestorStringCollector {
            sem: &semantic,
            edits: &mut edits,
            native_stack: Vec::new(),
            delete_stack: Vec::new(),
            member_stack: Vec::new(),
        };
        collector.visit_program(&program);
    }
    if !legacy_candidate {
        edits.sort_by_key(|(start, end, _)| (*start, *end));
        return Some(edits);
    }
    let ancestor_cover: Vec<(usize, usize)> =
        edits.iter().map(|(start, end, _)| (*start, *end)).collect();
    let edit_cover = ancestor_cover.clone();

    let mut aliases: HashSet<SymbolId> = HashSet::new();
    let mut ancestor_aliases: HashSet<SymbolId> = HashSet::new();
    let mut ac = AliasCollector {
        sem: &semantic,
        aliases: &mut aliases,
        ancestor_aliases: &mut ancestor_aliases,
    };
    ac.visit_program(&program);
    let mut w = Walker {
        sem: &semantic,
        frame,
        sentinel,
        dynamic,
        aliases,
        ancestor_aliases,
        native_stack: Vec::new(),
        delete_stack: Vec::new(),
        shorthand_stack: Vec::new(),
        ancestor_cover,
        edit_cover,
        edits,
    };
    w.visit_program(&program);
    if run_eval {
        let mut ew = EvalWalker {
            semantic: &semantic,
            edits: &mut w.edits,
            parents: Vec::new(),
        };
        ew.visit_program(&program);
    }
    w.edits.sort_by_key(|(s, e, _)| (*s, *e));
    Some(w.edits)
}

impl Walker<'_, '_> {
    fn receiver_renames(&self, name: &str) -> bool {
        !self.frame || !matches!(name, "top" | "parent")
    }

    fn native_span_contains(&self, s: Span) -> bool {
        self.native_target_covering(s).is_some()
    }

    fn native_exact(&self, s: Span) -> bool {
        self.native_stack.contains(&s)
    }

    fn delete_exact(&self, s: Span) -> bool {
        self.delete_stack.contains(&s)
    }

    fn edit_covered(&mut self, s: Span) -> bool {
        let start = s.start as usize;
        let end = s.end as usize;
        self.edit_cover.retain(|&(_, b)| b >= start);
        self.edit_cover.iter().any(|&(a, b)| a <= start && end <= b)
    }

    fn push_edit(&mut self, s: usize, e: usize, repl: Cow<'static, str>) {
        if self.ancestor_cover.iter().any(|&(a, b)| {
            if s == e {
                s >= a && s <= b
            } else {
                s < b && e > a
            }
        }) {
            return;
        }
        if s < e {
            self.edit_cover.retain(|&(_, b)| b >= s);
            self.edit_cover.push((s, e));
        }
        self.edits.push((s, e, repl));
    }

    fn native_target_covering(&self, s: Span) -> Option<Span> {
        self.native_stack
            .iter()
            .copied()
            .find(|t| t.start <= s.start && s.end <= t.end)
    }

    fn unshadowed_global(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id
            .get()
            .is_some_and(|rid| self.sem.scoping().get_reference(rid).symbol_id().is_none())
    }

    fn is_window_alias(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id.get().is_some_and(|rid| {
            self.sem
                .scoping()
                .get_reference(rid)
                .symbol_id()
                .is_some_and(|sid| self.aliases.contains(&sid))
        })
    }

    fn is_ancestor_alias(&self, id: &IdentifierReference<'_>) -> bool {
        id.reference_id.get().is_some_and(|rid| {
            self.sem
                .scoping()
                .get_reference(rid)
                .symbol_id()
                .is_some_and(|sid| self.ancestor_aliases.contains(&sid))
        })
    }

    fn framing_side(&self, e: &Expression) -> bool {
        match e {
            Expression::Identifier(id) => {
                WINDOW_IDENTS.contains(&id.name.as_str()) && self.unshadowed_global(id)
            }
            Expression::StaticMemberExpression(m) => {
                WINDOW_IDENTS.contains(&m.property.name.as_str())
                    && !m.optional
                    && match &m.object {
                        Expression::Identifier(id) => {
                            (WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id))
                                || self.is_window_alias(id)
                        }
                        _ => false,
                    }
            }
            Expression::ParenthesizedExpression(p) => self.framing_side(&p.expression),
            _ => false,
        }
    }

    fn cross_frame_alias_root(&self, e: &Expression) -> bool {
        match e {
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "top" | "parent")
                    && !m.optional
                    && match &m.object {
                        Expression::Identifier(id) => {
                            (WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id))
                                || self.is_window_alias(id)
                        }
                        _ => false,
                    }
            }
            _ => false,
        }
    }

    fn ancestor_pm_base(&self, e: &Expression) -> bool {
        match e {
            Expression::Identifier(id) => {
                WINDOW_CLASS.contains(&id.name.as_str()) && self.unshadowed_global(id)
            }
            Expression::StaticMemberExpression(_) | Expression::ComputedMemberExpression(_) => {
                self.ancestor_pm_receiver(e)
            }
            Expression::ParenthesizedExpression(p) => self.ancestor_pm_base(&p.expression),
            _ => false,
        }
    }

    fn ancestor_pm_receiver(&self, e: &Expression) -> bool {
        match e {
            Expression::Identifier(id) => {
                matches!(id.name.as_str(), "top" | "parent") && self.unshadowed_global(id)
            }
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "top" | "parent")
                    && !m.optional
                    && self.ancestor_pm_base(&m.object)
            }
            Expression::ComputedMemberExpression(m) => {
                matches!(
                    fold_computed_key(&m.expression).as_deref(),
                    Some("top" | "parent")
                ) && !m.optional
                    && self.ancestor_pm_base(&m.object)
            }
            Expression::ParenthesizedExpression(p) => self.ancestor_pm_receiver(&p.expression),
            _ => false,
        }
    }

    fn wrap_ancestor_pm(&mut self, c: &CallExpression) {
        if !self.frame || self.sentinel || c.optional || self.native_span_contains(c.span) {
            return;
        }
        let object = match &c.callee {
            Expression::StaticMemberExpression(m)
                if m.property.name == "postMessage" && !m.optional =>
            {
                &m.object
            }
            Expression::ComputedMemberExpression(m)
                if matches!(
                    fold_computed_key(&m.expression).as_deref(),
                    Some("postMessage")
                ) && !m.optional =>
            {
                &m.object
            }
            _ => return,
        };
        if !self.ancestor_pm_receiver(object) {
            return;
        }
        let span = object.span();
        if self.edit_covered(span) {
            return;
        }
        self.push_edit(
            span.start as usize,
            span.start as usize,
            Cow::Borrowed(ANC_PM_OPEN),
        );
        self.push_edit(span.end as usize, span.end as usize, Cow::Borrowed(")"));
    }

    fn ancestor_member_root(&self, e: &Expression) -> bool {
        match e {
            Expression::StaticMemberExpression(m) => {
                matches!(m.property.name.as_str(), "top" | "parent") && !m.optional
            }
            Expression::ComputedMemberExpression(m) => {
                !m.optional
                    && matches!(
                        fold_computed_key(&m.expression).as_deref(),
                        Some("top" | "parent")
                    )
            }
            Expression::ParenthesizedExpression(p) => self.ancestor_member_root(&p.expression),
            _ => false,
        }
    }
}

fn is_unshadowed_global_id(sem: &Semantic<'_>, id: &IdentifierReference<'_>) -> bool {
    id.reference_id
        .get()
        .is_some_and(|rid| sem.scoping().get_reference(rid).symbol_id().is_none())
}

fn is_ancestor_expr(sem: &Semantic<'_>, e: &Expression<'_>) -> bool {
    match e {
        Expression::Identifier(id) => {
            matches!(id.name.as_str(), "top" | "parent") && is_unshadowed_global_id(sem, id)
        }
        Expression::StaticMemberExpression(m) => {
            matches!(m.property.name.as_str(), "top" | "parent")
                && !m.optional
                && (matches!(&m.object, Expression::Identifier(id)
                    if WINDOW_CLASS.contains(&id.name.as_str()) && is_unshadowed_global_id(sem, id))
                    || is_ancestor_expr(sem, &m.object))
        }
        Expression::ComputedMemberExpression(m) => {
            matches!(
                fold_computed_key(&m.expression).as_deref(),
                Some("top" | "parent")
            ) && !m.optional
                && (matches!(&m.object, Expression::Identifier(id)
                    if WINDOW_CLASS.contains(&id.name.as_str()) && is_unshadowed_global_id(sem, id))
                    || is_ancestor_expr(sem, &m.object))
        }
        Expression::ParenthesizedExpression(p) => is_ancestor_expr(sem, &p.expression),
        _ => false,
    }
}

struct AliasCollector<'a, 's> {
    sem: &'s Semantic<'a>,
    aliases: &'s mut HashSet<SymbolId>,
    ancestor_aliases: &'s mut HashSet<SymbolId>,
}

impl<'a, 's> Visit<'a> for AliasCollector<'a, 's> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        match kind {
            AstKind::VariableDeclarator(d) => {
                if let BindingPattern::BindingIdentifier(bi) = &d.id {
                    let is_win_alias = match &d.init {
                        Some(Expression::Identifier(init)) => {
                            WINDOW_CLASS.contains(&init.name.as_str())
                                && is_unshadowed_global_id(self.sem, init)
                        }
                        Some(Expression::ThisExpression(_)) => {
                            WINDOW_CLASS.contains(&bi.name.as_str())
                        }
                        _ => false,
                    };
                    if is_win_alias {
                        if let Some(sid) = bi.symbol_id.get() {
                            self.aliases.insert(sid);
                        }
                    } else if d
                        .init
                        .as_ref()
                        .is_some_and(|init| is_ancestor_expr(self.sem, init))
                    {
                        if let Some(sid) = bi.symbol_id.get() {
                            self.ancestor_aliases.insert(sid);
                        }
                    }
                }
            }
            AstKind::AssignmentExpression(a) if a.operator.as_str() == "=" => {
                if let oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
                    if is_ancestor_expr(self.sem, &a.right) {
                        if let Some(sid) = id
                            .reference_id
                            .get()
                            .and_then(|rid| self.sem.scoping().get_reference(rid).symbol_id())
                        {
                            self.ancestor_aliases.insert(sid);
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

struct Walker<'a, 's> {
    sem: &'s Semantic<'a>,
    frame: bool,
    sentinel: bool,
    dynamic: bool,

    aliases: HashSet<SymbolId>,
    ancestor_aliases: HashSet<SymbolId>,
    native_stack: Vec<Span>,
    delete_stack: Vec<Span>,
    shorthand_stack: Vec<Span>,
    ancestor_cover: Vec<(usize, usize)>,
    edit_cover: Vec<(usize, usize)>,
    edits: Vec<(usize, usize, Cow<'static, str>)>,
}

impl<'a, 's> Visit<'a> for Walker<'a, 's> {
    fn visit_simple_assignment_target(&mut self, it: &SimpleAssignmentTarget<'a>) {
        self.native_stack.push(it.span());
        walk::walk_simple_assignment_target(self, it);
        self.native_stack.pop();
    }

    fn visit_unary_expression(&mut self, it: &UnaryExpression<'a>) {
        if it.operator.as_str() == "delete" {
            let sp = it.argument.get_inner_expression().span();
            self.native_stack.push(sp);
            self.delete_stack.push(sp);
            walk::walk_unary_expression(self, it);
            self.delete_stack.pop();
            self.native_stack.pop();
            return;
        }
        walk::walk_unary_expression(self, it);
    }

    fn visit_object_property(&mut self, it: &oxc_ast::ast::ObjectProperty<'a>) {
        if it.shorthand {
            if let Expression::Identifier(id) = &it.value {
                self.shorthand_stack.push(id.span);
                walk::walk_object_property(self, it);
                self.shorthand_stack.pop();
                return;
            }
        }
        walk::walk_object_property(self, it);
    }

    fn enter_node(&mut self, kind: AstKind<'a>) {
        match kind {
            AstKind::CallExpression(c) => self.wrap_ancestor_pm(c),
            AstKind::IdentifierReference(id) => {
                let anc = self.sentinel && matches!(id.name.as_str(), "top" | "parent");

                let pg =
                    !self.frame && !self.sentinel && matches!(id.name.as_str(), "top" | "parent");
                if (anc || pg || (id.name.as_str() == "location"))
                    && !self.shorthand_stack.contains(&id.span)
                    && !(if anc || pg {
                        self.native_span_contains(id.span)
                    } else {
                        self.native_exact(id.span)
                    })
                    && !self.edit_covered(id.span)
                {
                    let Some(rid) = id.reference_id.get() else {
                        return;
                    };
                    let reference = self.sem.scoping().get_reference(rid);
                    let flags = reference.flags();
                    if reference.symbol_id().is_none()
                        && flags.contains(ReferenceFlags::Read)
                        && !flags.contains(ReferenceFlags::Write)
                    {
                        let repl: &'static str = if anc {
                            ANC
                        } else if pg {
                            "self"
                        } else {
                            VLOC
                        };
                        self.push_edit(
                            id.span.start as usize,
                            id.span.end as usize,
                            Cow::Borrowed(repl),
                        );
                    }
                }
            }

            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "location"
                    && !m.optional
                    && self.cross_frame_alias_root(&m.object)
                    && self.native_span_contains(m.span) =>
            {
                if let Some(t) = self.native_target_covering(m.span) {
                    self.push_edit(
                        t.start as usize,
                        t.end as usize,
                        Cow::Borrowed(ANTFRAME_SINK),
                    );
                }
            }
            AstKind::StaticMemberExpression(m) if m.property.name.as_str() == "location" => {
                if let Expression::Identifier(obj) = &m.object {
                    if RECEIVERS.contains(&obj.name.as_str())
                        && self.receiver_renames(&obj.name)
                        && self.unshadowed_global(obj)
                        && !self.native_exact(m.span)
                    {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(VLOC),
                        );
                    } else if self.frame
                        && !self.sentinel
                        && ((matches!(obj.name.as_str(), "top" | "parent")
                            && self.unshadowed_global(obj))
                            || self.is_ancestor_alias(obj))
                        && !m.optional
                        && !self.native_span_contains(m.span)
                    {
                        self.push_edit(
                            obj.span.start as usize,
                            obj.span.start as usize,
                            Cow::Borrowed(ANC_LOC_OPEN),
                        );
                        self.push_edit(
                            obj.span.end as usize,
                            m.span.end as usize,
                            Cow::Borrowed(")"),
                        );
                    } else if (!RECEIVERS.contains(&obj.name.as_str()) || self.is_window_alias(obj))
                        && !m.optional
                        && !self.native_exact(m.span)
                    {
                        self.push_edit(
                            obj.span.end as usize,
                            m.span.end as usize,
                            Cow::Borrowed(ZLPL_BRACKET),
                        );
                    }
                } else if self.frame
                    && !self.sentinel
                    && !m.optional
                    && self.ancestor_member_root(&m.object)
                    && !self.native_span_contains(m.span)
                {
                    let os = m.object.span();
                    self.push_edit(
                        os.start as usize,
                        os.start as usize,
                        Cow::Borrowed(ANC_LOC_OPEN),
                    );
                    self.push_edit(os.end as usize, m.span.end as usize, Cow::Borrowed(")"));
                } else if !m.optional && !self.native_exact(m.span) {
                    let oe = m.object.span();
                    self.push_edit(
                        oe.end as usize,
                        m.span.end as usize,
                        Cow::Borrowed(ZLPL_BRACKET),
                    );
                }
            }

            // buster breakout: both sides must be window identities
            AstKind::BinaryExpression(b)
                if !self.frame
                    && matches!(b.operator.as_str(), "==" | "===" | "!=" | "!==")
                    && self.framing_side(&b.left)
                    && self.framing_side(&b.right) =>
            {
                let l = b.left.span();
                let r = b.right.span();
                self.push_edit(l.start as usize, l.end as usize, Cow::Borrowed("self"));
                self.push_edit(r.start as usize, r.end as usize, Cow::Borrowed("self"));
            }
            AstKind::StaticMemberExpression(m)
                if self.sentinel
                    && matches!(m.property.name.as_str(), "top" | "parent")
                    && !self.native_exact(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                        && self.unshadowed_global(obj)
                        && !self.native_span_contains(m.span)
                    {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(ANC),
                        );
                    }
                }
            }

            AstKind::StaticMemberExpression(m)
                if !self.frame
                    && !self.sentinel
                    && matches!(m.property.name.as_str(), "top" | "parent")
                    && !m.optional
                    && !self.native_span_contains(m.span)
                    && !self.edit_covered(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if WINDOW_CLASS.contains(&obj.name.as_str()) && self.unshadowed_global(obj) {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed("self"),
                        );
                    }
                }
            }
            AstKind::StaticMemberExpression(m)
                if matches!(m.property.name.as_str(), "URL" | "documentURI")
                    && !self.native_exact(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document" && self.unshadowed_global(obj) {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(DOC_URL),
                        );
                    }
                }
            }
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "baseURI" && !self.native_exact(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document" && self.unshadowed_global(obj) {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(DOC_BASE),
                        );
                    }
                }
            }
            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "domain" && !self.native_exact(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if obj.name.as_str() == "document" && self.unshadowed_global(obj) {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(DOC_DOMAIN),
                        );
                    }
                }
            }

            AstKind::StaticMemberExpression(m)
                if m.property.name.as_str() == "origin" && !self.native_exact(m.span) =>
            {
                if let Expression::Identifier(obj) = &m.object {
                    if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                        && (self.unshadowed_global(obj) || self.is_window_alias(obj))
                    {
                        self.push_edit(
                            m.span.start as usize,
                            m.span.end as usize,
                            Cow::Borrowed(VLOC_ORIGIN),
                        );
                    }
                }
            }
            AstKind::StaticMemberExpression(m)
                if self.dynamic
                    && matches!(m.property.name.as_str(), "eval" | "top" | "parent")
                    && !m.optional
                    && !self.native_exact(m.span)
                    && !self.edit_covered(m.span) =>
            {
                let oe = m.object.span();
                let repl = match m.property.name.as_str() {
                    "eval" => ZLEVAL_BRACKET,
                    "top" => ZLTOP_BRACKET,
                    _ => ZLPAR_BRACKET,
                };
                self.push_edit(oe.end as usize, m.span.end as usize, Cow::Borrowed(repl));
            }
            AstKind::ComputedMemberExpression(m) => {
                if let Some(key) = fold_computed_key(&m.expression) {
                    match key.as_str() {
                        "location" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if RECEIVERS.contains(&obj.name.as_str())
                                    && self.receiver_renames(&obj.name)
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(VLOC),
                                    );
                                } else if self.frame
                                    && !self.sentinel
                                    && ((matches!(obj.name.as_str(), "top" | "parent")
                                        && self.unshadowed_global(obj))
                                        || self.is_ancestor_alias(obj))
                                    && !m.optional
                                    && !self.native_span_contains(m.span)
                                {
                                    self.push_edit(
                                        obj.span.start as usize,
                                        obj.span.start as usize,
                                        Cow::Borrowed(ANC_LOC_OPEN),
                                    );
                                    self.push_edit(
                                        obj.span.end as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(")"),
                                    );
                                } else if !RECEIVERS.contains(&obj.name.as_str())
                                    && !m.optional
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.expression.span().start as usize,
                                        m.expression.span().end as usize,
                                        Cow::Borrowed(ZLPL_KEY),
                                    );
                                }
                            } else if self.frame
                                && !self.sentinel
                                && !m.optional
                                && self.ancestor_member_root(&m.object)
                                && !self.native_span_contains(m.span)
                            {
                                let os = m.object.span();
                                self.push_edit(
                                    os.start as usize,
                                    os.start as usize,
                                    Cow::Borrowed(ANC_LOC_OPEN),
                                );
                                self.push_edit(
                                    os.end as usize,
                                    m.span.end as usize,
                                    Cow::Borrowed(")"),
                                );
                            } else if !m.optional && !self.native_exact(m.span) {
                                self.push_edit(
                                    m.expression.span().start as usize,
                                    m.expression.span().end as usize,
                                    Cow::Borrowed(ZLPL_KEY),
                                );
                            }
                        }
                        "URL" | "documentURI" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if obj.name.as_str() == "document"
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(DOC_URL),
                                    );
                                }
                            }
                        }
                        "baseURI" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if obj.name.as_str() == "document"
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(DOC_BASE),
                                    );
                                }
                            }
                        }
                        "origin" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(VLOC_ORIGIN),
                                    );
                                }
                            }
                        }
                        "domain" => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(
                                    obj.name.as_str(),
                                    "window" | "self" | "globalThis" | "document"
                                ) && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(DOC_DOMAIN),
                                    );
                                }
                            }
                        }
                        "top" | "parent" if self.sentinel => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                    && !self.native_span_contains(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed(ANC),
                                    );
                                }
                            }
                        }
                        "top" | "parent" if !self.frame && !self.sentinel => {
                            if let Expression::Identifier(obj) = &m.object {
                                if matches!(obj.name.as_str(), "window" | "self" | "globalThis")
                                    && self.unshadowed_global(obj)
                                    && !self.native_exact(m.span)
                                    && !self.native_span_contains(m.span)
                                    && !self.edit_covered(m.span)
                                {
                                    self.push_edit(
                                        m.span.start as usize,
                                        m.span.end as usize,
                                        Cow::Borrowed("self"),
                                    );
                                }
                            }
                        }
                        _ => {}
                    }
                } else if self.dynamic
                    && !self.delete_exact(m.span)
                    && !self.edit_covered(m.span)
                    && !matches!(
                        &m.expression,
                        Expression::NumericLiteral(_)
                            | Expression::BooleanLiteral(_)
                            | Expression::NullLiteral(_)
                            | Expression::BigIntLiteral(_)
                    )
                    && !matches!(
                        &m.expression,
                        Expression::CallExpression(c)
                            if matches!(&c.callee, Expression::Identifier(f) if f.name == "__zlP")
                    )
                {
                    let es = m.expression.span();
                    let close: Option<Cow<'static, str>> = match &m.object {
                        Expression::Identifier(id) => Some(Cow::Owned(format!("),{})", id.name))),
                        Expression::ThisExpression(_) => Some(Cow::Borrowed("),this)")),
                        Expression::StaticMemberExpression(sm)
                            if matches!(
                                sm.property.name.as_str(),
                                "window"
                                    | "self"
                                    | "globalThis"
                                    | "top"
                                    | "parent"
                                    | "contentWindow"
                                    | "defaultView"
                                    | "opener"
                                    | "frames"
                            ) =>
                        {
                            Some(Cow::Borrowed(ZLP_CLOSE))
                        }
                        Expression::CallExpression(_) => Some(Cow::Borrowed(ZLP_CLOSE)),
                        _ => None,
                    };
                    if let Some(close) = close {
                        self.push_edit(
                            es.start as usize,
                            es.start as usize,
                            Cow::Borrowed(ZLP_OPEN),
                        );
                        self.push_edit(es.end as usize, es.end as usize, close);
                    }
                }
            }
            _ => {}
        }
    }
}

fn fold_computed_key(e: &Expression) -> Option<String> {
    match e {
        Expression::StringLiteral(lit) => lit.value.as_str().map(str::to_string),
        Expression::ParenthesizedExpression(p) => fold_computed_key(&p.expression),
        Expression::BinaryExpression(b) if b.operator.as_str() == "+" => {
            let l = fold_computed_key(&b.left)?;
            let r = fold_computed_key(&b.right)?;
            Some(l + &r)
        }
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str().map(str::to_string)),
        _ => None,
    }
}

#[cfg(test)]
#[path = "globals_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "ancestor_strings_tests.rs"]
mod ancestor_strings_tests;
