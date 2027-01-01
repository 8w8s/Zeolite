use std::collections::{HashMap, HashSet};

use oxc_allocator::Allocator;
use oxc_ast::ast::{
    Argument, BindingPattern, CallExpression, Expression, FunctionType, IdentifierReference,
    ObjectExpression, ObjectPropertyKind, PropertyKey,
};
use oxc_ast::ast_kind::AstKind;
use oxc_ast_visit::Visit;
use oxc_semantic::{Semantic, SemanticBuilder, SymbolId};

type LiteralSpans = HashSet<(usize, usize)>;

fn is_target_origin_key(key: &PropertyKey) -> bool {
    match key {
        PropertyKey::StaticIdentifier(id) => id.name == "targetOrigin",
        PropertyKey::StaticStringLiteral(lit) | PropertyKey::StringLiteral(lit) => {
            lit.value.as_str().is_some_and(|v| v == "targetOrigin")
        }
        _ => false,
    }
}

fn protect_origin_value(e: &Expression, out: &mut LiteralSpans) {
    match e {
        Expression::StringLiteral(lit) => {
            let span = lit.span;
            out.insert((span.start as usize, span.end as usize));
        }
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
            let span = t.span;
            out.insert((span.start as usize, span.end as usize));
        }
        Expression::ParenthesizedExpression(p) => protect_origin_value(&p.expression, out),
        Expression::ObjectExpression(o) => protect_options_origin(o, out),
        _ => {}
    }
}

fn protect_options_origin(o: &ObjectExpression, out: &mut LiteralSpans) {
    for prop in &o.properties {
        if let ObjectPropertyKind::ObjectProperty(p) = prop {
            if is_target_origin_key(&p.key) {
                protect_origin_value(&p.value, out);
            }
        }
    }
}

fn computed_post_message_key(e: &Expression) -> bool {
    match e {
        Expression::StringLiteral(lit) => lit.value.as_str().is_some_and(|v| v == "postMessage"),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => t
            .quasis[0]
            .value
            .cooked
            .as_ref()
            .and_then(|c| c.as_str())
            .is_some_and(|v| v == "postMessage"),
        Expression::ParenthesizedExpression(p) => computed_post_message_key(&p.expression),
        _ => false,
    }
}

fn post_message_callee(e: &Expression) -> bool {
    match e {
        Expression::StaticMemberExpression(m) => m.property.name == "postMessage",
        Expression::ComputedMemberExpression(m) => computed_post_message_key(&m.expression),
        Expression::ParenthesizedExpression(p) => post_message_callee(&p.expression),
        _ => false,
    }
}

fn called_identifier<'a>(e: &'a Expression<'a>) -> Option<&'a IdentifierReference<'a>> {
    match e {
        Expression::Identifier(id) => Some(id),
        Expression::ParenthesizedExpression(p) => called_identifier(&p.expression),
        _ => None,
    }
}

struct OriginCollector<'a, 's> {
    sem: &'s Semantic<'a>,
    params: HashMap<SymbolId, (SymbolId, usize)>,
    param_origins: HashSet<SymbolId>,
    protected: LiteralSpans,
}

impl OriginCollector<'_, '_> {
    fn record_origin_value(&mut self, e: &Expression) {
        match e {
            Expression::Identifier(id) => {
                if let Some(rid) = id.reference_id.get() {
                    if let Some(sid) = self.sem.scoping().get_reference(rid).symbol_id() {
                        self.param_origins.insert(sid);
                    }
                }
            }
            Expression::ParenthesizedExpression(p) => self.record_origin_value(&p.expression),
            Expression::ObjectExpression(o) => {
                for prop in &o.properties {
                    if let ObjectPropertyKind::ObjectProperty(p) = prop {
                        if is_target_origin_key(&p.key) {
                            self.record_origin_value(&p.value);
                        }
                    }
                }
            }
            _ => protect_origin_value(e, &mut self.protected),
        }
    }

    fn record_argument(&mut self, arg: Option<&Argument>) {
        if let Some(e) = arg.and_then(Argument::as_expression) {
            self.record_origin_value(e);
        }
    }
}

impl<'a> Visit<'a> for OriginCollector<'a, '_> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        match kind {
            AstKind::Function(f) if f.r#type == FunctionType::FunctionDeclaration => {
                let Some(fn_sid) = f.id.as_ref().and_then(|id| id.symbol_id.get()) else {
                    return;
                };
                for (index, param) in f.params.items.iter().enumerate() {
                    if let BindingPattern::BindingIdentifier(id) = &param.pattern {
                        if let Some(param_sid) = id.symbol_id.get() {
                            self.params.insert(param_sid, (fn_sid, index));
                        }
                    }
                }
            }
            AstKind::CallExpression(c) => self.record_direct_call(c),
            _ => {}
        }
    }
}

impl OriginCollector<'_, '_> {
    fn record_direct_call(&mut self, c: &CallExpression) {
        if !post_message_callee(&c.callee) {
            return;
        }
        let first = c.arguments.get(1);
        self.record_argument(first);
        let legacy_or_unknown = first.and_then(Argument::as_expression).is_some_and(|e| {
            matches!(
                e,
                Expression::ArrayExpression(_) | Expression::Identifier(_)
            )
        });
        if legacy_or_unknown {
            self.record_argument(c.arguments.get(2));
        }
    }
}

struct HelperOriginCollector<'a, 's, 'm> {
    sem: &'s Semantic<'a>,
    required: &'m HashMap<SymbolId, Vec<usize>>,
    protected: &'m mut LiteralSpans,
}

impl<'a> Visit<'a> for HelperOriginCollector<'a, '_, '_> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        let AstKind::CallExpression(c) = kind else {
            return;
        };
        let Some(id) = called_identifier(&c.callee) else {
            return;
        };
        let Some(rid) = id.reference_id.get() else {
            return;
        };
        let Some(sid) = self.sem.scoping().get_reference(rid).symbol_id() else {
            return;
        };
        let Some(indices) = self.required.get(&sid) else {
            return;
        };
        for &index in indices {
            if index >= c.arguments.len() {
                continue;
            }
            if c.arguments[..index]
                .iter()
                .any(|a| matches!(a, Argument::SpreadElement(_)))
            {
                continue;
            }
            if let Some(e) = c.arguments[index].as_expression() {
                protect_origin_value(e, self.protected);
            }
        }
    }
}

fn post_message_origin_spans(js: &str) -> Option<LiteralSpans> {
    if !js.contains("postMessage") {
        return Some(HashSet::new());
    }
    let allocator = Allocator::default();
    let program = crate::js::parse_module_or_script(&allocator, js)?;
    let semantic = SemanticBuilder::new().build(&program).semantic;
    let mut collector = OriginCollector {
        sem: &semantic,
        params: HashMap::new(),
        param_origins: HashSet::new(),
        protected: HashSet::new(),
    };
    collector.visit_program(&program);
    let mut required: HashMap<SymbolId, Vec<usize>> = HashMap::new();
    for param_sid in &collector.param_origins {
        if let Some((fn_sid, index)) = collector.params.get(param_sid) {
            required.entry(*fn_sid).or_default().push(*index);
        }
    }
    if !required.is_empty() {
        let mut helper = HelperOriginCollector {
            sem: &semantic,
            required: &required,
            protected: &mut collector.protected,
        };
        helper.visit_program(&program);
    }
    Some(collector.protected)
}

pub fn has_origin_pinning_regex(js: &str) -> bool {
    js.contains("^https?:") || js.contains("^https?\\:")
}

pub fn rewrite_script_unescaped(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, false)
}

pub fn rewrite_script(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    // an origin-pinning body keeps its URL literals verbatim:

    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, false)
}

pub fn rewrite_script_forced(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, false)
}

pub fn rewrite_inline(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, false, false, false)
}

pub fn rewrite_script_unescaped_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, true, true)
}

pub fn rewrite_script_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    if has_origin_pinning_regex(js) {
        return js.to_string();
    }
    rewrite_literals(js, enc, true, false, true)
}

pub fn rewrite_script_forced_bases(js: &str, enc: &dyn Fn(&str) -> String) -> String {
    rewrite_literals(js, enc, true, false, true)
}

pub(crate) const MAX_KEYWORD: usize = 11;

fn rewrite_literals(
    js: &str,
    enc: &dyn Fn(&str) -> String,
    allow_template: bool,
    unescape_unicode: bool,
    keep_origin_bases: bool,
) -> String {
    let mut out = String::new();
    let mut last = 0usize;
    let b = js.as_bytes();
    let mut i = 0;
    // Regex/division state: last significant byte and last short

    // expression cannot have just ended.
    let mut last_sig: u8 = b';';
    let mut word = [0u8; MAX_KEYWORD];
    let mut wlen = 0usize;

    let mut w_member = false;

    // regex start (`if (x) /re/.test(y)`), not division.
    let mut paren_hdr: Vec<bool> = Vec::new();
    let mut last_paren_hdr = false;

    // already-broken script stay unrewritten; upgrade if it bites.
    let mut dead = [false; 3];
    let skip_rel_assets = has_rel_module_keys(js);
    let Some(protected_origins) = post_message_origin_spans(js) else {
        return js.to_string();
    };
    while i < b.len() {
        let c = b[i];
        // Comments: skip verbatim (never rewrite inside comments).
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'/' {
            i += 2;
            while i < b.len() {
                let x = b[i];
                if x == b'\n' || x == b'\r' {
                    break;
                }
                if x == 0xE2
                    && i + 2 < b.len()
                    && b[i + 1] == 0x80
                    && (b[i + 2] == 0xA8 || b[i + 2] == 0xA9)
                {
                    break;
                }
                i += 1;
            }
            continue;
        }
        if c == b'/' && i + 1 < b.len() && b[i + 1] == b'*' {
            if let Some(end) = js[i + 2..].find("*/") {
                i += 2 + end + 2;
                continue;
            } else {
                break;
            }
        }

        if c == b'/' && regex_allowed(last_sig, &word[..wlen], w_member, last_paren_hdr) {
            if let Some(close) = find_regex_end(&js[i + 1..]) {
                i += 1 + close + 1;
                last_sig = b'x'; // a regex literal is a value
                wlen = 0;
                w_member = false;
                continue;
            }
        }
        let qi = match c {
            b'\'' => 0,
            b'"' => 1,
            96u8 if allow_template => 2,
            _ => 3,
        };
        if qi < 3 && !dead[qi] {
            let q = c as char;
            // template text is one token; '${' must not restart scanning
            let close = if q == '\u{60}' {
                find_template_end(&js[i + 1..])
            } else {
                find_literal_end(&js[i + 1..], q)
            };
            dead[qi] = close.is_none();
            if let Some(close) = close {
                let inner = &js[i + 1..i + 1 + close];
                let unesc = json_unescape(inner);
                let cand = unesc.clone().or_else(|| {
                    if unescape_unicode {
                        json_unicode_unescape(inner)
                    } else {
                        None
                    }
                });
                let probe = cand.as_deref().unwrap_or(inner);
                let dyn_tmpl = q == '\u{60}' && inner.contains("${");
                let literal_end = i + close + 2;
                let protected_origin = protected_origins.contains(&(i, literal_end));
                if !protected_origin
                    && !dyn_tmpl
                    && looks_like_url(probe)
                    && !(keep_origin_bases && is_origin_only_url(probe))
                {
                    if out.is_empty() {
                        out.reserve(js.len() + 64);
                    }
                    out.push_str(&js[last..i]);
                    out.push(q);
                    match cand {
                        Some(u) => out.push_str(&enc(u.trim())),
                        None => out.push_str(&rewrite_quoted_body(inner, enc)),
                    }
                    out.push(q);
                    last = i + 1 + close + 1;
                } else if !protected_origin
                    && !dyn_tmpl
                    && unesc.is_none()
                    && !skip_rel_assets
                    && looks_like_rel_asset(inner)
                    && !resolved_against_import_meta(&js[i + 1 + close + 1..])
                    && !is_object_key(&js[i + 1 + close + 1..], last_sig)
                {
                    if out.is_empty() {
                        out.reserve(js.len() + 64);
                    }
                    out.push_str(&js[last..i]);
                    out.push(q);
                    out.push_str(&enc(inner.trim()));
                    out.push(q);
                    last = i + 1 + close + 1;
                }
                i += 1 + close + 1;
                last_sig = b'x'; // a string literal is a value
                wlen = 0;
                w_member = false;
                continue;
            }
        }
        // Identifier runs feed the keyword check in regex_allowed.
        if c == b'_' || c == b'$' || c.is_ascii_alphabetic() {
            let start = i;
            i += 1;
            while i < b.len() && (b[i] == b'_' || b[i] == b'$' || b[i].is_ascii_alphanumeric()) {
                i += 1;
            }
            let run = &js[start..i];
            if (run == "from" || run == "import") && last_sig != b'.' {
                if let Some((open_end, spec, q, end)) = peek_specifier(js, i, run == "import") {
                    if !spec.contains('\\') && !is_bare_specifier(&spec) {
                        if out.is_empty() {
                            out.reserve(js.len() + 64);
                        }
                        out.push_str(&js[last..open_end]);
                        out.push_str(&enc(&spec));
                        out.push(q);
                        last = end;
                        i = end;
                        last_sig = b'x'; // a string literal is a value
                        wlen = 0;
                        w_member = false;
                        continue;
                    }
                }
            }
            if run.len() <= MAX_KEYWORD {
                word[..run.len()].copy_from_slice(run.as_bytes());
                wlen = run.len();
                w_member = last_sig == b'.';
            } else {
                wlen = 0; // too long to be a keyword
                w_member = false;
            }
            last_sig = b'x';
            continue;
        }
        let ch_len = crate::encode::utf8_len(c);
        i += ch_len;
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {} // keep last_sig
            b'+' if last_sig == b'+' => last_sig = b'x',
            b'-' if last_sig == b'-' => last_sig = b'x',

            // the scanner back in regex position.
            b'(' => {
                paren_hdr.push(
                    !w_member && matches!(&word[..wlen], b"if" | b"while" | b"for" | b"with"),
                );
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
            b')' => {
                last_paren_hdr = paren_hdr.pop().unwrap_or(false);
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
            _ => {
                last_sig = c;
                wlen = 0;
                w_member = false;
            }
        }
    }
    if last == 0 {
        return js.to_string();
    }
    out.push_str(&js[last..]);
    out
}

fn peek_specifier(
    js: &str,
    from: usize,
    allow_paren: bool,
) -> Option<(usize, String, char, usize)> {
    let b = js.as_bytes();
    let mut p = from;
    while p < b.len() && matches!(b[p], b' ' | b'\t' | b'\n' | b'\r') {
        p += 1;
    }
    if allow_paren && p < b.len() && b[p] == b'(' {
        p += 1;
        while p < b.len() && matches!(b[p], b' ' | b'\t' | b'\n' | b'\r') {
            p += 1;
        }
    }
    if p >= b.len() || (b[p] != b'"' && b[p] != b'\'' && b[p] != b'`') {
        return None;
    }
    let q = b[p] as char;
    let close = find_literal_end(&js[p + 1..], q)?;
    let spec = js[p + 1..p + 1 + close].to_string();
    Some((p + 1, spec, q, p + 1 + close + 1))
}

fn is_bare_specifier(spec: &str) -> bool {
    let s = spec.trim();
    if s.starts_with('/') || s.starts_with('.') {
        return false;
    }
    if let Some(ci) = s.find(':') {
        if crate::encode::is_scheme(&s[..ci]) {
            return false;
        }
    }
    true
}

pub(crate) fn regex_allowed(
    last_sig: u8,
    last_word: &[u8],
    word_member: bool,
    paren_header: bool,
) -> bool {
    const KEYWORDS: [&[u8]; 14] = [
        b"return",
        b"typeof",
        b"instanceof",
        b"in",
        b"of",
        b"new",
        b"delete",
        b"void",
        b"case",
        b"do",
        b"else",
        b"throw",
        b"yield",
        // `await /re/` is a regex start, not division.
        b"await",
    ];

    // trailing keywords count only outside member access
    if !word_member && KEYWORDS.contains(&last_word) {
        return true;
    }

    // regex start.
    if last_sig == b')' && paren_header {
        return true;
    }
    matches!(
        last_sig,
        b'(' | b','
            | b'='
            | b':'
            | b'['
            | b'!'
            | b'&'
            | b'|'
            | b'?'
            | b'{'
            | b'}'
            | b';'
            | b'+'
            | b'-'
            | b'*'
            | b'%'
            | b'^'
            | b'<'
            | b'>'
            | b'~'
    )
}

pub(crate) fn find_regex_end(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    let mut in_class = false;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'[' => {
                in_class = true;
                i += 1;
            }
            b']' => {
                in_class = false;
                i += 1;
            }
            b'\n' | b'\r' => return None,
            b'/' if !in_class => return Some(i),
            _ => i += 1,
        }
    }
    None
}

fn looks_like_url(s: &str) -> bool {
    let t = s.trim();
    let tb = t.as_bytes();
    if !matches!(tb.first(), Some(b'h' | b'H' | b'w' | b'W' | b'/')) {
        return false;
    }
    if t.contains(' ') {
        return false;
    }
    // userinfo URLs are often config strings, not requests
    let authority = t
        .split_once("://")
        .map(|(_, rest)| rest)
        .or_else(|| t.strip_prefix("//"));
    if authority.is_some_and(|a| {
        a.split(['/', '?', '#'])
            .next()
            .is_some_and(|host| host.contains('@'))
    }) {
        return false;
    }
    // a bare "//div/span" is an XPath, not a protocol-relative host
    if let Some(a) = authority.filter(|_| t.starts_with("//")) {
        let host = a.split(['/', '?', '#']).next().unwrap_or("");
        let bare = host.split(':').next().unwrap_or("");
        if !host.contains(':') && !bare.contains('.') && !bare.eq_ignore_ascii_case("localhost") {
            return false;
        }
    }
    let starts_ci = |p: &[u8]| tb.len() >= p.len() && tb[..p.len()].eq_ignore_ascii_case(p);
    if starts_ci(b"http://www.w3.org/") || starts_ci(b"https://www.w3.org/") {
        return false;
    }

    if let Some(a) = authority {
        let host = a.split(['/', '?', '#']).next().unwrap_or("");
        let host = host.split(':').next().unwrap_or("");
        if host.eq_ignore_ascii_case("example.com")
            || host.eq_ignore_ascii_case("example.net")
            || host.eq_ignore_ascii_case("example.org")
            || host.eq_ignore_ascii_case("invalid")
            || (host.len() > 8 && host[host.len() - 8..].eq_ignore_ascii_case(".invalid"))
            || host.eq_ignore_ascii_case("challenges.cloudflare.com")
        {
            return false;
        }
    }
    // bare scheme fragments are concatenation prefixes, not URLs
    if t.eq_ignore_ascii_case("http://")
        || t.eq_ignore_ascii_case("https://")
        || t.eq_ignore_ascii_case("ws://")
        || t.eq_ignore_ascii_case("wss://")
    {
        return false;
    }
    // trailing-dot host without path/query/hash is a subdomain concatenation prefix
    // (e.g. "https://apis.".concat(rootDomain), "https://assets.create.".concat(domain))
    if authority.is_some_and(|a| !a.contains(['/', '?', '#']) && a.ends_with('.')) {
        return false;
    }
    if starts_ci(b"http://")
        || starts_ci(b"https://")
        || starts_ci(b"ws://")
        || starts_ci(b"wss://")
    {
        return true;
    }

    // empty strings.
    t.starts_with("//") && t.len() > 3 && tb[2].is_ascii_alphanumeric()
}

fn is_origin_only_url(s: &str) -> bool {
    let t = s.trim();
    let rest = match t.split_once("://") {
        Some((scheme, r))
            if !scheme.is_empty()
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') =>
        {
            r
        }
        _ => match t.strip_prefix("//") {
            Some(r) => r,
            None => return false,
        },
    };
    if rest.is_empty() {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.chars().any(|c| c.is_whitespace() || c == '@') {
        return false;
    }
    let tail = &rest[authority.len()..];
    tail.is_empty() || tail == "/"
}

// `f("./x.js", import.meta.url)` or `f("./x.js", "https://...")`: the page
// resolves the literal itself against an explicit base URL (also after a
// cache-hit re-rewrite where import.meta.url was already expanded to a string),
// so routing it again double-wraps it.
fn resolved_against_import_meta(rest: &str) -> bool {
    let r = rest.trim_start();
    let Some(r) = r.strip_prefix(',') else {
        return false;
    };
    let arg = r.trim_start();
    if arg.starts_with("import.meta.url") {
        return true;
    }
    let Some(q) = arg.as_bytes().first().copied() else {
        return false;
    };
    matches!(q, b'"' | b'\'' | b'`')
        && (arg[1..].starts_with("http://") || arg[1..].starts_with("https://"))
}

// `{"./mod_bg.js": imports}`: object property key (e.g. WebAssembly import
// maps like Discord's libdiscore_wasm_bg.js), not a URL to fetch. Requiring
// `{` or `,` before the key keeps ternary branches and switch cases routable.
fn is_object_key(rest: &str, prev_sig: u8) -> bool {
    (prev_sig == b'{' || prev_sig == b',') && rest.trim_start().starts_with(':')
}

fn has_rel_module_keys(js: &str) -> bool {
    for ext in [".js\":", ".js':", ".mjs\":", ".mjs':"] {
        let mut start = 0;
        while let Some(pos) = js[start..].find(ext) {
            let abs = start + pos;
            let after = js[abs + ext.len()..].trim_start();
            if after.starts_with("function") || after.starts_with('(') {
                let q = ext.as_bytes()[ext.len() - 2];
                if let Some(open) = js.as_bytes()[..abs].iter().rposition(|&c| c == q) {
                    let key = &js[open + 1..abs];
                    if key.starts_with("./") || key.starts_with("../") {
                        return true;
                    }
                }
            }
            start = abs + ext.len();
        }
    }
    has_rel_push_module_keys(js)
}

// Detect push-based chunk registries like (self.$lk$??=[]).push("./chunk.js", ...).
fn has_rel_push_module_keys(js: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = js[start..].find(".push(") {
        let arg_start = start + pos + 6;
        let rest = js[arg_start..].trim_start();
        if let Some(q) = rest
            .as_bytes()
            .first()
            .copied()
            .filter(|&b| b == b'"' || b == b'\'')
        {
            if let Some(end) = rest[1..].find(q as char) {
                let key = &rest[1..1 + end];
                let after_q = rest[2 + end..].trim_start();
                if (key.starts_with("./") || key.starts_with("../"))
                    && (key.ends_with(".js") || key.ends_with(".mjs"))
                    && !key.chars().any(|c| c.is_ascii_whitespace())
                {
                    if let Some(after_comma) = after_q.strip_prefix(',') {
                        let next = after_comma.trim_start();
                        if next.starts_with('[')
                            || next.starts_with('(')
                            || next.starts_with("function")
                        {
                            return true;
                        }
                    }
                }
            }
        }
        start = arg_start;
    }
    false
}

fn looks_like_rel_asset(s: &str) -> bool {
    // untouched instead of being trimmed into a route.
    if s.chars().any(|c| c.is_ascii_whitespace()) || s.contains('\\') {
        return false;
    }
    if !(s.starts_with("./") || s.starts_with("../")) {
        return false;
    }
    let lower = s.to_ascii_lowercase();
    [".js", ".mjs", ".css", ".wasm"]
        .iter()
        .any(|e| lower.ends_with(e))
}

fn json_unescape(inner: &str) -> Option<String> {
    if !inner.contains("\\/") {
        return None;
    }
    let u = inner.replace("\\/", "/");
    if u.contains('\\') {
        return None;
    }
    Some(u)
}

fn json_unicode_unescape(inner: &str) -> Option<String> {
    if !inner.contains('\\') {
        return None;
    }
    let b = inner.as_bytes();
    let mut out = String::with_capacity(inner.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' {
            if i + 1 < b.len() && b[i + 1] == b'/' {
                out.push('/');
                i += 2;
                continue;
            }
            if i + 1 < b.len() && b[i + 1] == b'u' {
                if let Some(hex) = inner.get(i + 2..i + 6) {
                    if let Some(ch) = u16::from_str_radix(hex, 16)
                        .ok()
                        .and_then(|v| char::from_u32(v as u32))
                    {
                        if (' '..='~').contains(&ch)
                            && ch != '"'
                            && ch != '\''
                            && ch != '\\'
                            && ch != '`'
                        {
                            out.push(ch);
                            i += 6;
                            continue;
                        }
                    }
                }
            }
            return None; // unknown or unsafe escape: keep the verbatim bail
        }
        let ch = inner[i..].chars().next()?;
        out.push(ch);
        i += ch.len_utf8();
    }
    Some(out)
}

fn rewrite_quoted_body(inner: &str, enc: &dyn Fn(&str) -> String) -> String {
    if inner.contains('\\') {
        return inner.to_string();
    }
    enc(inner.trim())
}

fn find_literal_end(s: &str, q: char) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2, // escape: skip next byte
            c if c == q as u8 => return Some(i),
            b'$' if q == '`' && i + 1 < b.len() && b[i + 1] == b'{' => return None,
            _ => i += 1,
        }
    }
    None
}

fn find_template_end(s: &str) -> Option<usize> {
    template_end(s, 0)
}

const MAX_TEMPLATE_DEPTH: usize = 32;

fn template_end(s: &str, depth: usize) -> Option<usize> {
    if depth > MAX_TEMPLATE_DEPTH {
        return None;
    }
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'`' => return Some(i),
            b'$' if i + 1 < b.len() && b[i + 1] == b'{' => {
                i = find_substitution_end(s, i + 2, depth)?;
            }
            _ => i += 1,
        }
    }
    None
}

fn find_substitution_end(s: &str, start: usize, nest: usize) -> Option<usize> {
    let b = s.as_bytes();
    let mut i = start;
    let mut depth = 1usize;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth -= 1;
                i += 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            b'\'' | b'"' => {
                let q = b[i];
                i += 1;
                while i < b.len() {
                    if b[i] == b'\\' {
                        i += 2;
                    } else if b[i] == q {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
            }
            b'`' => {
                i += template_end(&s[i + 1..], nest + 1)? + 2;
            }
            _ => i += 1,
        }
    }
    None
}
#[cfg(test)]
#[path = "literals_tests.rs"]
mod tests;
