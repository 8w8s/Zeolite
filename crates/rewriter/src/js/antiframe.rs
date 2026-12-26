use super::literals::{find_regex_end, regex_allowed, MAX_KEYWORD};

pub fn antiframe(js: &str) -> String {
    antiframe_opts(js, false)
}

pub fn antiframe_frame(js: &str) -> String {
    antiframe_opts(js, true)
}

fn antiframe_opts(js: &str, frame: bool) -> String {
    // Inside a frame, keep self === top / window.top and location reads intact
    // (embedded widgets like ogs.google.com check self === top), while still
    // sinking ancestor location writes so frame-busters cannot hijack the host.
    if frame {
        return antiframe_scan(js, true);
    }
    let mut s = std::borrow::Cow::Borrowed(js);
    if let Some(out) = replace_bound_opt(&s, "window.self", "self", false) {
        s = std::borrow::Cow::Owned(out);
    }
    // protect the location read from the window.top fold below
    if let Some(out) = replace_bound_opt(&s, "window.top.location", "top.location", false) {
        s = std::borrow::Cow::Owned(out);
    }
    if let Some(out) = replace_bound_opt(&s, "window.top", "window", false) {
        s = std::borrow::Cow::Owned(out);
    }
    if let Some(out) = replace_bound_opt(&s, "window.parent", "parent", false) {
        s = std::borrow::Cow::Owned(out);
    }

    // bust comparisons fold to self; the buster never runs
    for (pat, rep) in collect_fold_patterns(&s) {
        if let Some(out) = replace_bound_opt(&s, &pat, &rep, true) {
            s = std::borrow::Cow::Owned(out);
        }
    }
    antiframe_scan(&s, false)
}

pub fn antiframe_computed(js: &str) -> String {
    // replace on every other origin's bodies.
    if !js.contains("top") || !js.contains('[') {
        return js.to_string();
    }
    let mut s = js.to_string();
    for ident in top_key_idents(js) {
        if let Some(out) = replace_bound_opt(&s, &format!("window[{ident}]"), "window", false) {
            s = out;
        }
    }
    s
}

fn top_key_idents(js: &str) -> Vec<String> {
    let b = js.as_bytes();
    let mut cands: Vec<String> = Vec::new();
    let mut i = 0;
    while i + 5 < b.len() {
        // match IDENT='top' shapes; walk back to the ident start
        if i > 0
            && is_ident(b[i - 1])
            && b[i] == b'='
            && matches!(b[i + 1], b'\'' | b'"' | b'`')
            && &b[i + 2..i + 5] == b"top"
            && b[i + 5] == b[i + 1]
        {
            let mut st = i - 1;
            while st > 0 && is_ident(b[st - 1]) {
                st -= 1;
            }
            if is_ident(b[st]) && (st == 0 || b[st - 1] != b'.') {
                let ident = js[st..i].to_string();
                if !cands.contains(&ident) {
                    cands.push(ident);
                }
            }
        }
        i += 1;
    }
    cands.retain(|ident| sole_assignment(b, ident));
    cands
}

fn sole_assignment(b: &[u8], ident: &str) -> bool {
    let id = ident.as_bytes();
    let mut count = 0;
    let mut i = 0;
    while i + id.len() <= b.len() {
        if &b[i..i + id.len()] == id {
            let boundary_before = i == 0 || (!is_ident(b[i - 1]) && b[i - 1] != b'.');
            let after = b.get(i + id.len()).copied();
            let boundary_after = after.is_none_or(|c| !is_ident(c));
            if boundary_before && boundary_after {
                match after {
                    // Plain = (not ==): the one assignment.
                    Some(b'=') if b.get(i + id.len() + 1) != Some(&b'=') => count += 1,
                    // Compound assignment can change the value: ban.
                    Some(c)
                        if matches!(c, b'+' | b'-' | b'*' | b'/' | b'%' | b'&' | b'|' | b'^')
                            && b.get(i + id.len() + 1) == Some(&b'=') =>
                    {
                        return false;
                    }
                    // Destructuring/shorthand reassignment: ban.
                    Some(b'}') => return false,
                    Some(b']') => {
                        let mut k = i + id.len() + 1;
                        while k < b.len() && matches!(b[k], b' ' | b'\t' | b'\n' | b'\r') {
                            k += 1;
                        }
                        if b.get(k) == Some(&b'=') && b.get(k + 1) != Some(&b'=') {
                            return false;
                        }
                    }
                    Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r') => {
                        let mut k = i + id.len();
                        while k < b.len() && matches!(b[k], b' ' | b'\t' | b'\n' | b'\r') {
                            k += 1;
                        }
                        let mut we = k;
                        while we < b.len() && is_ident(b[we]) {
                            we += 1;
                        }
                        if (&b[k..we] == b"of" || &b[k..we] == b"in") && for_head_before(b, i) {
                            return false;
                        }
                    }
                    _ => {}
                }
            }
        }
        i += 1;
    }
    count == 1
}

fn for_head_before(b: &[u8], i: usize) -> bool {
    let mut j = i;
    while j > 0 && matches!(b[j - 1], b' ' | b'\t' | b'\n' | b'\r') {
        j -= 1;
    }
    if j > 0 && is_ident(b[j - 1]) {
        let mut st = j;
        while st > 0 && is_ident(b[st - 1]) {
            st -= 1;
        }
        if matches!(&b[st..j], b"const" | b"let" | b"var") {
            j = st;
            while j > 0 && matches!(b[j - 1], b' ' | b'\t' | b'\n' | b'\r') {
                j -= 1;
            }
        }
    }
    if j == 0 || b[j - 1] != b'(' {
        return false;
    }
    j -= 1;
    while j > 0 && matches!(b[j - 1], b' ' | b'\t' | b'\n' | b'\r') {
        j -= 1;
    }
    let end = j;
    let mut st = end;
    while st > 0 && is_ident(b[st - 1]) {
        st -= 1;
    }
    end - st == 3 && &b[st..end] == b"for" && (st == 0 || !is_ident(b[st - 1]))
}

fn collect_fold_patterns(s: &str) -> Vec<(String, String)> {
    const W: [&[u8]; 4] = [b"top", b"parent", b"window", b"self"];
    let b = s.as_bytes();
    let mut found: Vec<(usize, usize, usize, bool)> = Vec::new();
    let mut i = 0;
    while i + 1 < b.len() {
        if (b[i] == b'=' || b[i] == b'!') && b[i + 1] == b'=' {
            let lspace = i > 0 && b[i - 1] == b' ';
            let l = if lspace { i - 1 } else { i };
            let op_end = if i + 2 < b.len() && b[i + 2] == b'=' {
                i + 3
            } else {
                i + 2
            };
            let rspace = op_end < b.len() && b[op_end] == b' ';
            let r = if rspace { op_end + 1 } else { op_end };
            if lspace == rspace {
                if let (Some(ai), Some(bi)) = (
                    W.iter().position(|w| b[..l].ends_with(w)),
                    W.iter().position(|w| b[r..].starts_with(w)),
                ) {
                    if !(ai == 3 && bi == 3) {
                        let op_idx = if b[i] == b'=' {
                            if op_end - i == 2 {
                                0
                            } else {
                                1
                            }
                        } else if op_end - i == 2 {
                            2
                        } else {
                            3
                        };
                        let key = (ai, bi, op_idx, lspace);
                        if !found.contains(&key) {
                            found.push(key);
                        }
                    }
                }
            }
            i = op_end;
            continue;
        }
        i += 1;
    }
    const OPS: [&str; 4] = ["==", "===", "!=", "!=="];
    const WS: [&str; 4] = ["top", "parent", "window", "self"];
    // Keep the same deterministic pattern order as the original nested loops.
    found.sort_unstable();
    found
        .into_iter()
        .map(|(ai, bi, op_idx, spaced)| {
            let op = OPS[op_idx];
            if spaced {
                (
                    format!("{} {op} {}", WS[ai], WS[bi]),
                    format!("self {op} self"),
                )
            } else {
                (format!("{}{op}{}", WS[ai], WS[bi]), format!("self{op}self"))
            }
        })
        .collect()
}

#[cfg(test)]
fn may_fold(s: &str) -> bool {
    !collect_fold_patterns(s).is_empty()
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn quote_idx(b: u8) -> usize {
    match b {
        b'\'' => 0,
        b'"' => 1,
        b'`' => 2,
        _ => 3,
    }
}

fn replace_bound_opt(s: &str, pat: &str, rep: &str, fold: bool) -> Option<String> {
    if !s.contains(pat) {
        return None;
    }
    let bytes = s.as_bytes();
    let pb = pat.as_bytes();
    let first = pb[0];
    let mut out = String::new();
    let mut last = 0usize;
    let mut i = 0usize;
    let mut dead = [false; 3];
    let mut lex = LexState::new();
    while i < bytes.len() {
        if let Some(end) = comment_end(bytes, i) {
            i = end;
            continue;
        }

        // same safety rule as literals.rs.
        if let Some(end) = regex_span(s, i, &mut lex) {
            i = end;
            continue;
        }

        // inside them would corrupt page strings. an unterminated

        // to stop scanning the rest of the body.
        let qi = quote_idx(bytes[i]);
        if qi < 3 && !dead[qi] {
            if let Some(end) = find_str_end(s, i) {
                i = end;
                lex.value();
                continue;
            }
            dead[qi] = true;
        }
        if bytes[i] == first
            && bytes[i..].starts_with(pb)

            // SyntaxError (pdf.js).
            && (i == 0 || (!is_ident(bytes[i - 1]) && bytes[i - 1] != b'.' && bytes[i - 1] != b'#'))
            && (i + pb.len() >= bytes.len() || !is_ident(bytes[i + pb.len()]))
            && (!fold
                || i + pb.len() >= bytes.len()
                || (bytes[i + pb.len()] != b'.' && bytes[i + pb.len()] != b'['))
        {
            if out.is_empty() {
                out.reserve(s.len());
            }
            out.push_str(&s[last..i]);
            out.push_str(rep);
            i += pb.len();
            last = i;
            lex.value();
            continue;
        }
        if is_ident(bytes[i]) {
            let start = i;
            while i < bytes.len() && is_ident(bytes[i]) {
                i += 1;
            }
            lex.ident(&bytes[start..i]);
            continue;
        }
        let c = bytes[i];
        i += crate::encode::utf8_len(c);
        lex.byte(c);
    }
    if last == 0 {
        return None;
    }
    out.push_str(&s[last..]);
    Some(out)
}

struct LexState {
    last_sig: u8,
    word: [u8; MAX_KEYWORD],
    wlen: usize,
    w_member: bool,
    // paren-stack of header keywords, mirrors literals.rs
    paren_hdr: Vec<bool>,
    last_paren_hdr: bool,
}

impl LexState {
    fn new() -> Self {
        LexState {
            last_sig: b';',
            word: [0; MAX_KEYWORD],
            wlen: 0,
            w_member: false,
            paren_hdr: Vec::new(),
            last_paren_hdr: false,
        }
    }

    fn value(&mut self) {
        self.last_sig = b'x';
        self.wlen = 0;
        self.w_member = false;
    }

    fn ident(&mut self, run: &[u8]) {
        if run.len() <= MAX_KEYWORD {
            self.word[..run.len()].copy_from_slice(run);
            self.wlen = run.len();
            // last_sig not yet updated: '.' means member access
            self.w_member = self.last_sig == b'.';
        } else {
            self.wlen = 0;
            self.w_member = false;
        }
        self.last_sig = b'x';
    }

    fn byte(&mut self, c: u8) {
        match c {
            b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c => {}
            // (literals.rs): postfix ++/-- ends an expression,
            b'+' if self.last_sig == b'+' => self.last_sig = b'x',
            b'-' if self.last_sig == b'-' => self.last_sig = b'x',
            b'(' => {
                self.paren_hdr.push(
                    !self.w_member
                        && matches!(&self.word[..self.wlen], b"if" | b"while" | b"for" | b"with"),
                );
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
            b')' => {
                self.last_paren_hdr = self.paren_hdr.pop().unwrap_or(false);
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
            _ => {
                self.last_sig = c;
                self.wlen = 0;
                self.w_member = false;
            }
        }
    }
}

fn regex_span(s: &str, i: usize, lex: &mut LexState) -> Option<usize> {
    let bytes = s.as_bytes();
    if bytes[i] != b'/'
        || !regex_allowed(
            lex.last_sig,
            &lex.word[..lex.wlen],
            lex.w_member,
            lex.last_paren_hdr,
        )
    {
        return None;
    }
    let close = find_regex_end(&s[i + 1..])?;
    lex.value();
    Some(i + 1 + close + 1)
}

fn comment_end(bytes: &[u8], i: usize) -> Option<usize> {
    if bytes.get(i) != Some(&b'/') {
        return None;
    }
    match bytes.get(i + 1) {
        Some(b'/') => Some(
            bytes[i..]
                .iter()
                .position(|&c| c == b'\n')
                .map_or(bytes.len(), |p| i + p),
        ),
        Some(b'*') => {
            let mut k = i + 2;
            while k + 1 < bytes.len() {
                if bytes[k] == b'*' && bytes[k + 1] == b'/' {
                    return Some(k + 2);
                }
                k += 1;
            }
            Some(bytes.len())
        }
        _ => None,
    }
}

fn find_str_end(s: &str, start: usize) -> Option<usize> {
    let b = s.as_bytes();
    let q = b[start];
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            c if c == q => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

fn antiframe_scan(s: &str, writes_only: bool) -> String {
    // inside a longer chain.
    const TOKS: [&[u8]; 12] = [
        b"window.top.location",
        b"window.parent.location",
        b"self.top.location",
        b"self.parent.location",
        b"top.window.location",
        b"top.self.location",
        b"top.parent.location",
        b"parent.window.location",
        b"parent.self.location",
        b"parent.parent.location",
        b"top.location",
        b"parent.location",
    ];
    // same absent-pattern gate as replace_bound_opt - the sink

    // occurs in the body.
    if !TOKS
        .iter()
        .any(|t| s.contains(std::str::from_utf8(t).unwrap_or("")))
    {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = String::new();
    let mut last = 0usize;
    let mut i = 0usize;
    let mut dead = [false; 3];
    let mut lex = LexState::new();
    while i < bytes.len() {
        if let Some(end) = comment_end(bytes, i) {
            i = end;
            continue;
        }

        if let Some(end) = regex_span(s, i, &mut lex) {
            i = end;
            continue;
        }
        let qi = quote_idx(bytes[i]);
        if qi < 3 && !dead[qi] {
            if let Some(end) = find_str_end(s, i) {
                i = end;
                lex.value();
                continue;
            }
            dead[qi] = true;
        }
        let mut tlen = 0usize;
        if matches!(bytes[i], b'w' | b's' | b't' | b'p') {
            for tok in TOKS {
                if bytes[i] == tok[0]
                    && bytes[i..].starts_with(tok)

                    // SyntaxError (pdf.js).
                    && (i == 0 || (!is_ident(bytes[i - 1]) && bytes[i - 1] != b'.' && bytes[i - 1] != b'#'))
                    && (i + tok.len() >= bytes.len() || !is_ident(bytes[i + tok.len()]))
                {
                    tlen = tok.len();
                    break;
                }
            }
        }
        if tlen == 0 {
            if is_ident(bytes[i]) {
                let start = i;
                while i < bytes.len() && is_ident(bytes[i]) {
                    i += 1;
                }
                lex.ident(&bytes[start..i]);
                continue;
            }
            let c = bytes[i];
            i += crate::encode::utf8_len(c);
            lex.byte(c);
            continue;
        }
        if out.is_empty() {
            out.reserve(s.len() + 32);
        }
        out.push_str(&s[last..i]);
        scan_sink(s, bytes, &mut i, &mut out, tlen, writes_only);
        last = i;
        // the emitted sink is a value reference
        lex.value();
    }
    if last == 0 {
        return s.to_string();
    }
    out.push_str(&s[last..]);
    out
}

fn sink_call_follows(bytes: &[u8], mut k: usize) -> bool {
    while k < bytes.len() && matches!(bytes[k], b' ' | b'\t' | b'\n' | b'\r') {
        k += 1;
    }
    k < bytes.len() && bytes[k] == b'('
}

fn scan_sink(
    s: &str,
    bytes: &[u8],
    i: &mut usize,
    out: &mut String,
    tlen: usize,
    writes_only: bool,
) {
    let after = *i + tlen;
    let mut j = after;
    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r') {
        j += 1;
    }
    let is_write =
        j < bytes.len() && bytes[j] == b'=' && (j + 1 >= bytes.len() || bytes[j + 1] != b'=');
    if is_write {
        out.push_str("self.zl_antiframe");
        *i += tlen;
        return;
    }
    if bytes[j..].starts_with(b".href") {
        let mut k = j + 5;
        while k < bytes.len() && matches!(bytes[k], b' ' | b'\t' | b'\n' | b'\r') {
            k += 1;
        }
        if k < bytes.len() && bytes[k] == b'=' && (k + 1 >= bytes.len() || bytes[k + 1] != b'=') {
            out.push_str("self.zl_antiframe");
            *i += tlen + 5;
            return;
        }
    }
    for (meth, wlen) in [(".replace", 8usize), (".reload", 7), (".assign", 7)] {
        if bytes[j..].starts_with(meth.as_bytes()) {
            if sink_call_follows(bytes, j + wlen) {
                out.push_str("self.zl_antiframe?.");
                out.push_str(&meth[1..]);
                out.push_str("?.");
                *i += tlen + wlen;
            } else {
                out.push_str(if writes_only {
                    &s[*i..*i + tlen]
                } else {
                    "self.location"
                });
                *i += tlen;
            }
            return;
        }
    }
    out.push_str(if writes_only {
        &s[*i..*i + tlen]
    } else {
        "self.location"
    });
    *i += tlen;
}

#[cfg(test)]
mod tests {
    #[test]
    fn comparison_fold_gate_matches_every_spelling() {
        for src in [
            "if (top != self) x()",
            "if(top!=self)x()",
            "a = parent === window",
            "a = window !== top",
            "a = self == parent",
        ] {
            assert!(super::may_fold(src), "{src}");
            assert!(antiframe(src).contains("self"), "{src}");
        }
        assert!(antiframe("if (top != self) x()").contains("self != self"));
        assert!(antiframe("if(top!=self)x()").contains("self!=self"));

        for src in ["a == b", "x !== y; top = 1", "topology == selfish"] {
            assert!(!super::may_fold(src) || antiframe(src) == src, "{src}");
        }
        assert_eq!(antiframe("a == b"), "a == b");
    }

    use super::{antiframe, antiframe_computed};
    use std::time::Instant;

    #[test]
    fn private_names_are_not_folded() {
        // folding it to '#self' is a SyntaxError (pdf.js).
        let out = antiframe("class A{#parent=1;check(){return this.#parent==window;}}");
        assert!(out.contains("#parent"), "got: {out}");
        assert!(!out.contains("#self"), "got: {out}");
    }

    #[test]
    fn folds_framed_guards() {
        let out = antiframe(
            "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');",
        );
        assert_eq!(
            out,
            "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');"
        );
    }

    #[test]
    fn apostrophe_in_comment_does_not_stop_folding() {
        let out = antiframe("// don't touch\nif (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
        assert!(!out.contains("top.location"), "got: {out}");
    }

    #[test]
    fn block_comment_quote_is_skipped() {
        let out = antiframe("/* it's */ top.location.href = u;");
        assert!(out.contains("self.zl_antiframe"), "got: {out}");
    }

    #[test]
    fn sinks_chained_cross_frame_forms() {
        for src in [
            "self.top.location = u;",
            "top.window.location.href = u;",
            "top.self.location = u;",
            "parent.parent.location = u;",
        ] {
            let out = antiframe(src);
            assert!(out.contains("self.zl_antiframe"), "{src} -> {out}");
        }
    }

    #[test]
    fn sinks_navigation_writes() {
        let out =
            antiframe("top.location.href = u; top.location.replace(x); top.location.reload();");
        assert_eq!(
            out,
            "self.zl_antiframe = u; self.zl_antiframe?.replace?.(x); self.zl_antiframe?.reload?.();"
        );
        let out2 = antiframe("top.location.assign(y)");
        assert_eq!(out2, "self.zl_antiframe?.assign?.(y)");
        let out3 = antiframe("top.location = u");
        assert_eq!(out3, "self.zl_antiframe = u");
    }

    #[test]
    fn reads_map_to_own_location() {
        let out = antiframe("var here = top.location.href;");
        assert_eq!(out, "var here = self.location.href;");
    }

    #[test]
    fn window_prefixed_forms() {
        let out = antiframe(
            "if (window.top != window.self) { window.top.location = document.location; }",
        );
        assert_eq!(
            out,
            "if (self != self) { self.zl_antiframe = document.location; }"
        );
    }

    #[test]
    fn ident_boundaries_respected() {
        // `window.topology` must never match the `window.top` pattern.
        let out = antiframe("var window.topology; var laptop = 1;");
        assert_eq!(out, "var window.topology; var laptop = 1;");
        let out2 = antiframe("var q = top.locationary;");
        assert_eq!(out2, "var q = top.locationary;");
    }

    #[test]
    fn comparison_operators_fold() {
        let out = antiframe("if(top!=self){top.location=location}");
        assert_eq!(out, "if(self!=self){self.zl_antiframe=location}");
        let out2 = antiframe("if (self !== top) { self.zl_antiframe = document.location; }");
        assert_eq!(
            out2,
            "if (self !== self) { self.zl_antiframe = document.location; }"
        );
    }

    #[test]
    fn top_vs_window_and_parent_guards_fold() {
        let out = antiframe("if (top != window) { self.zl_antiframe = 'x'; }");
        assert_eq!(out, "if (self != self) { self.zl_antiframe = 'x'; }");
        let out = antiframe("if (parent !== self) { bust(); }");
        assert_eq!(out, "if (self !== self) { bust(); }");
        let out = antiframe("if (window!==top){bust()}");
        assert_eq!(out, "if (self!==self){bust()}");
        let out = antiframe("if (parent == window) { init(); }");
        assert_eq!(out, "if (self == self) { init(); }");
        // parent.location sinks and reads like top.location.
        let out = antiframe("parent.location.href = u;");
        assert_eq!(out, "self.zl_antiframe = u;");
        let out = antiframe("var p = parent.location;");
        assert_eq!(out, "var p = self.location;");
    }

    #[test]
    fn bare_method_references_stay_parseable() {
        let out = antiframe("var r = top.location.reload;");
        assert_eq!(out, "var r = self.location.reload;");
        let out2 = antiframe("if (top.location.replace) x();");
        assert_eq!(out2, "if (self.location.replace) x();");
        let out3 = antiframe("var a = top.location.assign , b = 1;");
        assert_eq!(out3, "var a = self.location.assign , b = 1;");
    }

    #[test]
    fn member_chain_comparisons_do_not_fold() {
        let out = antiframe("var t = top === window.innerHeight;");
        assert_eq!(out, "var t = top === window.innerHeight;");
        let out2 = antiframe("if (parent !== self.document.body) x();");
        assert_eq!(out2, "if (parent !== self.document.body) x();");
        let out3 = antiframe("var d = window == window['x'];");
        assert_eq!(out3, "var d = window == window['x'];");
    }

    #[test]
    fn regex_quote_does_not_hide_the_guard() {
        let out = antiframe("var re = /'/; if (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
        assert!(!out.contains("top.location"), "got: {out}");
    }

    #[test]
    fn division_is_not_a_regex() {
        let out = antiframe("var q = a / b; if (top != self) top.location = location;");
        assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
    }

    #[test]

    fn string_literals_are_never_folded() {
        let out = antiframe("var s = 'top != self'; var t = \"top.location = x\";");
        assert_eq!(out, "var s = 'top != self'; var t = \"top.location = x\";");
    }

    #[test]
    fn window_top_folds_to_window_outside_location() {
        let out = antiframe(
            "r=(null===(t=window.top)||void 0===t?void 0:t.location.search)||window.location.search;",
        );
        assert!(out.contains("(t=window)"), "got: {out}");
        assert!(!out.contains("window.top"), "got: {out}");
        let out2 = antiframe("var l = window.top.document.documentElement.lang;");
        assert_eq!(out2, "var l = window.document.documentElement.lang;");
    }

    #[test]
    fn window_top_location_sink_and_read_unchanged() {
        let out = antiframe("window.top.location = u;");
        assert_eq!(out, "self.zl_antiframe = u;");
        let out2 = antiframe("window.top.location.href = u;");
        assert_eq!(out2, "self.zl_antiframe = u;");
        let out3 = antiframe("var h = window.top.location.hostname;");
        assert_eq!(out3, "var h = self.location.hostname;");
    }

    #[test]
    fn large_body_without_patterns_is_fast_and_unchanged() {
        let chunk = "var x=(a,b)=>a.replace(/\\//g,'/')+b?\"https://cdn.example.com/x\":'y';";
        let mut body = String::with_capacity(2 * 1024 * 1024);
        while body.len() < 2 * 1024 * 1024 {
            body.push_str(chunk);
        }
        assert!(!body.contains("window.top"));
        let t = Instant::now();
        let out = antiframe(&body);
        let elapsed = t.elapsed();
        assert_eq!(out, body, "absent patterns must be an identity replace");
        assert!(
            elapsed.as_secs() < 10,
            "antiframe on a 2 MB pattern-free body took {elapsed:?} (regression)"
        );
    }

    #[test]
    fn computed_top_key_folds_to_window() {
        let src = "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}";
        let out = antiframe_computed(src);
        assert!(out.contains("window.self===window"), "folded read: {out}");
        assert!(!out.contains("window[Ez]"), "folded read: {out}");
        let folded = antiframe(&out);
        assert!(folded.contains("self===self"), "comparison folds: {folded}");
    }

    #[test]
    fn computed_top_key_quote_forms() {
        for q in ["'", "\""] {
            let src = format!("var Ez={q}top{q};window.self===window[Ez]");
            let out = antiframe_computed(&src);
            assert!(out.contains("window.self===window"), "quote {q}: {out}");
        }
    }

    #[test]
    fn computed_top_key_two_assignments_fail_open() {
        let src = "Ez=`top`;Ez=`parent`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    #[test]
    fn computed_top_key_compound_assignment_fails_open() {
        let src = "Ez=`top`;Ez+=`x`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    #[test]
    fn computed_top_key_member_assignment_fails_open() {
        let src = "x.Ez=`top`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    #[test]
    fn computed_top_key_destructuring_fails_open() {
        let src = "var {Ez}=x;Ez=`top`;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
    }

    #[test]
    fn computed_top_key_for_head_fails_open() {
        for src in [
            "Ez=`top`;for (Ez in obj) {} window.self===window[Ez]",
            "Ez='top';for (Ez of arr) {} window[Ez]",
            "Ez=`top`;for (const Ez of arr) {} window[Ez]",
        ] {
            assert_eq!(antiframe_computed(src), src, "{src}");
        }
    }

    #[test]
    fn computed_top_key_array_pattern_fails_open() {
        let src = "Ez=`top`;[Ez]=x;window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
        let ok = "Ez=`top`;window.self===window[Ez]";
        assert!(
            antiframe_computed(ok).contains("window.self===window"),
            "{ok}"
        );
    }

    #[test]
    fn computed_top_key_absent_is_identity() {
        let src = "window.self===window[Ez]";
        assert_eq!(antiframe_computed(src), src);
        let plain = "var a=1,b='stop',c='topo';";
        assert_eq!(antiframe_computed(plain), plain);
    }

    #[test]
    fn frame_mode_preserves_self_eq_top_widget_guards() {
        let src = "if(self===top&&window.location.pathname.match(/widget/))document.body.remove()";
        assert_eq!(super::antiframe_frame(src), src);
        assert_eq!(
            super::antiframe_frame("window.top!==window"),
            "window.top!==window"
        );
        assert_eq!(
            super::antiframe_frame("var h = top.location.href;"),
            "var h = top.location.href;"
        );
        assert_eq!(
            super::antiframe_frame(
                "if (top.location != self.location) { top.location = self.location.href; }"
            ),
            "if (top.location != self.location) { self.zl_antiframe = self.location.href; }"
        );
        assert_eq!(
            super::antiframe_frame("window.top.location.href = u;"),
            "self.zl_antiframe = u;"
        );
    }
}
