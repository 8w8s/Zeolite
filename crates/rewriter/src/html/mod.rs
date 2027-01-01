pub mod css;
pub mod importmap;
mod scan;
pub mod url_attrs;
use scan::*;

use crate::config::RewriteConfig;
use crate::encode::resolve;

const DROP_RAW_CAP: usize = 256 * 1024;

const RAW_PASS_CAP: usize = 2 * 1024 * 1024;

const TAG_HOLD_CAP: usize = 256 * 1024;
const PREFETCH_MAX: usize = 512;

fn json_str_into(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

const RAW_PASS_CARRY: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum St {
    Text,
    Tag,
    Raw,
    Comment,
    Doctype,
}

const BLOCKABLE: &[&str] = &[
    "script", "img", "iframe", "frame", "link", "source", "video", "audio", "embed", "track",
    "object",
];

pub struct Rewriter {
    location_events: std::cell::RefCell<Vec<&'static str>>,
    cfg: RewriteConfig,
    base: String,
    doc_base: String,
    st: St,
    buf: String,
    buf_pos: usize,
    cur_tag: String,
    cur_script_js: bool,
    cur_script_importmap: bool,
    drop_raw: bool,
    foreign_depth: usize,
    injected: bool,
    base_seen: bool,
    depth: u8,
    raw_pass: bool,
    raw_pass_escaped: bool,
    raw_pass_double: bool,
    raw_pass_closing: bool,
    raw_hint: Option<(usize, bool, bool)>,
    trace: std::cell::RefCell<Option<crate::trace::TraceAgg>>,
    origin_pinning_skip: bool,
    literal_unescape: bool,
    eval_rewrite: bool,
    literal_split: bool,
    antiframe_computed: bool,
    prefetch_collect: bool,
    prefetch: std::cell::RefCell<Vec<String>>,
    prefetch_seen: std::cell::RefCell<std::collections::HashSet<String>>,
}

impl Rewriter {
    pub fn new(cfg: RewriteConfig) -> Self {
        Self {
            location_events: std::cell::RefCell::new(Vec::new()),
            cfg,
            base: String::new(),
            doc_base: String::new(),
            st: St::Text,
            buf: String::new(),
            buf_pos: 0,
            cur_tag: String::new(),
            cur_script_js: false,
            cur_script_importmap: false,
            drop_raw: false,
            foreign_depth: 0,
            injected: false,
            base_seen: false,
            depth: 0,
            raw_pass: false,
            raw_pass_escaped: false,
            raw_pass_double: false,
            raw_pass_closing: false,
            raw_hint: None,
            trace: std::cell::RefCell::new(None),
            origin_pinning_skip: true,
            literal_unescape: false,
            eval_rewrite: false,
            literal_split: true,
            antiframe_computed: false,
            prefetch_collect: false,
            prefetch: std::cell::RefCell::new(Vec::new()),
            prefetch_seen: std::cell::RefCell::new(std::collections::HashSet::new()),
        }
    }

    pub fn set_location_policy(&mut self, mode: &str, max_bytes: usize) {
        if !matches!(mode, "legacy" | "hybrid" | "off") {
            return;
        }
        self.cfg.rewrite_globals = mode != "off";
        self.cfg.location_event_attributes = mode == "legacy";
        self.cfg.location_max_bytes = max_bytes.clamp(1, crate::js::globals::MAX_BYTES);
    }

    pub fn set_frame_globals(&mut self, on: bool) {
        self.cfg.frame_globals = on;
    }

    pub fn set_ancestor_strings(&mut self, on: bool) {
        self.cfg.ancestor_strings = on;
    }

    pub fn set_origin_pinning_skip(&mut self, on: bool) {
        self.origin_pinning_skip = on;
    }

    pub fn set_literal_unescape(&mut self, on: bool) {
        self.literal_unescape = on;
    }

    pub fn set_literal_rewrite(&mut self, on: bool) {
        self.cfg.rewrite_js_literals = on;
    }

    pub fn set_eval_rewrite(&mut self, on: bool) {
        self.eval_rewrite = on;
    }

    pub fn set_literal_split(&mut self, on: bool) {
        self.literal_split = on;
    }

    pub fn set_antiframe_computed(&mut self, on: bool) {
        self.antiframe_computed = on;
    }

    pub fn set_prefetch_collect(&mut self, on: bool) {
        self.prefetch_collect = on;
        if !on {
            self.prefetch.borrow_mut().clear();
            self.prefetch_seen.borrow_mut().clear();
        }
    }

    pub fn take_prefetch_urls(&self) -> String {
        let items = std::mem::take(&mut *self.prefetch.borrow_mut());
        self.prefetch_seen.borrow_mut().clear();
        let mut out = String::with_capacity(2 + items.iter().map(String::len).sum::<usize>());
        out.push('[');
        for (i, it) in items.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(it);
        }
        out.push(']');
        out
    }

    fn collect_prefetch(
        &self,
        tag: &str,
        attr: &str,
        link_rel: &str,
        link_as: &str,
        orig: &str,
        emitted: &str,
    ) {
        let dest = if tag == "script" && matches!(attr, "src" | "href") {
            "script"
        } else if tag == "link" && attr == "href" {
            let rel = link_rel.to_ascii_lowercase();
            let has = |t: &str| rel.split_whitespace().any(|w| w == t);
            if has("stylesheet") {
                "style"
            } else if has("modulepreload") {
                "modulepreload"
            } else if has("preload") {
                match link_as.trim().to_ascii_lowercase().as_str() {
                    "script" => "script",
                    "style" => "style",
                    "image" => "image",
                    "font" => "font",
                    "audio" => "audio",
                    "video" => "video",
                    "track" => "track",
                    "worker" | "sharedworker" => "worker",
                    "fetch" | "" => "",
                    _ => return,
                }
            } else if has("icon")
                || has("shortcut")
                || has("apple-touch-icon")
                || has("apple-touch-icon-precomposed")
            {
                "image"
            } else {
                return;
            }
        } else {
            return;
        };
        if self.cfg.origin.is_empty() {
            return;
        }
        let bare = emitted.split('#').next().unwrap_or(emitted);
        let abs = resolve(bare, &self.cfg.origin);
        if !abs.starts_with(&self.cfg.origin) {
            return;
        }
        match self.cfg.unwrap_engine_route(&abs) {
            Some(inner) if inner != abs => {}
            _ => return,
        }
        let abs_dest = resolve(orig, &self.base);
        if !abs_dest.starts_with("http://") && !abs_dest.starts_with("https://") {
            return;
        }
        if self.cfg.is_blocked(&abs_dest) {
            return;
        }
        let key = format!("{}\u{1}{}", abs, dest);
        if self.prefetch_seen.borrow().contains(&key) {
            return;
        }
        let mut buf = self.prefetch.borrow_mut();
        if buf.len() >= PREFETCH_MAX {
            return;
        }
        self.prefetch_seen.borrow_mut().insert(key);
        let mut pair = String::with_capacity(abs.len() + dest.len() + 8);
        pair.push('[');
        json_str_into(&abs, &mut pair);
        pair.push(',');
        json_str_into(dest, &mut pair);
        pair.push(']');
        buf.push(pair);
    }

    pub fn set_trace(&mut self, on: bool) {
        *self.trace.borrow_mut() = if on {
            Some(crate::trace::TraceAgg::default())
        } else {
            None
        };
    }

    pub fn take_trace(&self) -> String {
        match self.trace.borrow_mut().as_mut() {
            Some(t) => t.take_json(),
            None => "[]".to_string(),
        }
    }

    fn tracing(&self) -> bool {
        self.trace.borrow().is_some()
    }

    fn trace_rec(&self, pass: &'static str, decision: &'static str) {
        if let Some(t) = self.trace.borrow_mut().as_mut() {
            t.record(pass, decision);
        }
    }

    pub fn effective_base(&self) -> Option<String> {
        if self.base_seen {
            Some(self.base.clone())
        } else {
            None
        }
    }

    pub fn take_location_events(&self) -> String {
        self.location_events
            .borrow_mut()
            .drain(..)
            .collect::<Vec<_>>()
            .join(",")
    }

    fn location_body(&self, js: &str) -> String {
        let (out, reason) = if self.cfg.rewrite_globals {
            if self.cfg.frame_globals && self.cfg.ancestor_strings {
                crate::js::globals::rewrite_with_reason_full(
                    js,
                    self.cfg.location_max_bytes,
                    true,
                    false,
                    self.eval_rewrite,
                    self.eval_rewrite,
                    true,
                )
            } else {
                crate::js::globals::rewrite_with_reason_full(
                    js,
                    self.cfg.location_max_bytes,
                    self.cfg.frame_globals,
                    false,
                    self.eval_rewrite,
                    self.eval_rewrite,
                    false,
                )
            }
        } else if self.eval_rewrite && crate::js::globals::has_ident_word(js, "eval") {
            (crate::js::globals::rewrite_eval_calls(js), "disabled")
        } else {
            (js.to_owned(), "disabled")
        };
        let mut events = self.location_events.borrow_mut();
        if events.len() < 32 {
            events.push(reason);
        }
        out
    }

    pub fn set_base(&mut self, base: &str) {
        self.base = base.to_string();

        // re-set must not move the module base.
        if self.doc_base.is_empty() {
            self.doc_base = base.to_string();
        }
    }

    pub fn set_blocked_hosts(&mut self, hosts: Vec<String>) {
        self.cfg.block_hosts = hosts;
    }

    pub fn set_lazy_images(&mut self) {
        self.cfg.lazy_images = true;
    }

    fn trim_drop_raw(&mut self) {
        if !self.drop_raw || self.buf.len() <= DROP_RAW_CAP || self.cur_tag.is_empty() {
            return;
        }
        let marker: Vec<u8> = format!("</{}", self.cur_tag)
            .bytes()
            .map(|b| b.to_ascii_lowercase())
            .collect();
        let bytes = self.buf.as_bytes();
        let mut keep = 0;
        for k in 1..=marker.len().min(bytes.len()) {
            if bytes[bytes.len() - k..].eq_ignore_ascii_case(&marker[..k]) {
                keep = k;
            }
        }
        let mut cut = bytes.len() - keep;
        while cut > 0 && !self.buf.is_char_boundary(cut) {
            cut -= 1;
        }
        self.buf.drain(..cut);
    }

    fn raw_pass_scan(&mut self, out: &mut String) -> bool {
        let script = self.cur_tag == "script";
        let needle: Vec<u8> = format!("</{}", self.cur_tag)
            .bytes()
            .map(|b| b.to_ascii_lowercase())
            .collect();
        let keep = RAW_PASS_CARRY.max(needle.len() + 1);
        let b = self.buf.as_bytes();
        if self.raw_pass_closing {
            let Some(k) = b.iter().position(|&c| c == b'>') else {
                return false;
            };
            let end = k + 1;
            out.push_str(&self.buf[..end]);
            self.buf.drain(..end);
            return true;
        }
        let limit = b.len().saturating_sub(keep);
        let mut i = 0usize;
        let mut close_at: Option<usize> = None;
        while i < limit {
            if script {
                if !self.raw_pass_escaped && i + 4 <= limit && starts_ci(&b[i..], b"<!--") {
                    self.raw_pass_escaped = true;
                    i += 4;
                    continue;
                }
                if self.raw_pass_escaped
                    && !self.raw_pass_double
                    && i + 7 <= limit
                    && starts_ci(&b[i..], b"<script")
                    && b.get(i + 7).is_some_and(|c| {
                        matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
                    })
                {
                    self.raw_pass_double = true;
                    i += 7;
                    continue;
                }
                if self.raw_pass_escaped && i + 3 <= limit && starts_ci(&b[i..], b"-->") {
                    self.raw_pass_double = false;
                    self.raw_pass_escaped = false;
                    i += 3;
                    continue;
                }
                if starts_ci(&b[i..], b"</script")
                    && b.get(i + 8).is_some_and(|c| {
                        matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
                    })
                {
                    if self.raw_pass_double {
                        if i + 8 <= limit {
                            self.raw_pass_double = false;
                            i += 8;
                        } else {
                            i += 1;
                        }
                        continue;
                    }
                    close_at = Some(i);
                    break;
                }
            } else if b.len() - i >= needle.len()
                && b[i..i + needle.len()].eq_ignore_ascii_case(&needle)
                && b.get(i + needle.len())
                    .is_some_and(|c| matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>'))
            {
                close_at = Some(i);
                break;
            }
            i += 1;
        }
        let Some(ci) = close_at else {
            let mut emit = limit;
            while emit > 0 && !self.buf.is_char_boundary(emit) {
                emit -= 1;
            }
            out.push_str(&self.buf[..emit]);
            self.buf.drain(..emit);
            return false;
        };

        match b[ci..].iter().position(|&c| c == b'>') {
            Some(k) => {
                let end = ci + k + 1;
                out.push_str(&self.buf[..end]);
                self.buf.drain(..end);
                true
            }
            None => {
                out.push_str(&self.buf[..ci]);
                self.buf.drain(..ci);
                self.raw_pass_closing = true;
                false
            }
        }
    }

    pub fn add_injection(&mut self, path: &str) {
        self.cfg.injections.push(path.to_string());
    }

    fn enc(&self, url: &str) -> String {
        self.enc_route(url, false, false)
    }

    /// JS string-literal routing: like enc(), but a keyed
    /// route for a directory-shaped destination (path ending in "/")
    /// branch on the tail of such base strings (reCAPTCHA's
    /// enterprise loader appends "api2/" unless its api base ends
    /// with "enterprise/"), and a fully opaque token breaks every
    /// tail check. The split form still routes: recoverPath
    /// (app/src/codec.ts) decodes token(parent) + "/seg/..." back
    /// to parent + "/seg/...". Keyed codec only: recoverPath refuses
    /// decoding.
    /// pick the literal-pass arm. In whole-token mode
    /// (literal_split=false, siteconfig js-literal-split "off") the
    /// *_bases variants keep origin-only URL literals verbatim, so a
    /// collapsing onto the engine origin (x.com jetfuel base). Split
    /// mode keeps the behavior unchanged.
    #[inline]
    fn compact_buf(&mut self) {
        if self.buf_pos > 0 {
            if self.buf_pos >= self.buf.len() {
                self.buf.clear();
            } else {
                self.buf.drain(..self.buf_pos);
            }
            self.buf_pos = 0;
        }
    }

    fn antiframe_apply<'a>(&self, js: &'a str) -> std::borrow::Cow<'a, str> {
        let input = if self.antiframe_computed {
            crate::js::antiframe::antiframe_computed_cow(js)
        } else {
            std::borrow::Cow::Borrowed(js)
        };
        match input {
            std::borrow::Cow::Borrowed(s) => crate::js::antiframe_cow(s, self.cfg.frame_globals),
            std::borrow::Cow::Owned(s) => {
                match crate::js::antiframe_cow(&s, self.cfg.frame_globals) {
                    std::borrow::Cow::Borrowed(_) => std::borrow::Cow::Owned(s),
                    std::borrow::Cow::Owned(out) => std::borrow::Cow::Owned(out),
                }
            }
        }
    }

    fn literal_pass(&self, js: &str) -> String {
        let enc = |u: &str| self.enc_literal(u);
        if self.literal_unescape {
            if self.literal_split {
                crate::js::rewrite_script_unescaped(js, &enc)
            } else {
                crate::js::rewrite_script_unescaped_bases(js, &enc)
            }
        } else if self.origin_pinning_skip {
            if self.literal_split {
                crate::js::rewrite_script(js, &enc)
            } else {
                crate::js::rewrite_script_bases(js, &enc)
            }
        } else if self.literal_split {
            crate::js::rewrite_script_forced(js, &enc)
        } else {
            crate::js::rewrite_script_forced_bases(js, &enc)
        }
    }

    fn enc_literal(&self, url: &str) -> String {
        self.enc_route(url, true, false)
    }

    fn enc_script(&self, url: &str) -> String {
        self.enc_route(url, false, true)
    }

    fn userinfo_in_authority(abs: &str) -> bool {
        let Some((_, rest)) = abs.split_once("://") else {
            return false;
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        rest[..end].contains("@")
    }

    fn origin_only_literal(url: &str) -> bool {
        let t = url.trim();
        let rest = if let Some(ci) = t.find(':') {
            let sch = &t[..ci];
            if !crate::encode::is_scheme(sch)
                || !(sch.eq_ignore_ascii_case("http") || sch.eq_ignore_ascii_case("https"))
            {
                return false;
            }
            match t[ci + 1..].strip_prefix("//") {
                Some(r) => r,
                None => return false,
            }
        } else {
            match t.strip_prefix("//") {
                Some(r) => r,
                None => return false,
            }
        };
        !rest.contains(['/', '?', '#'])
    }

    fn enc_route(&self, url: &str, literal: bool, script: bool) -> String {
        // attrs, srcset, ping, style, JS literals and scripts funnel here
        let pass: &'static str = if script {
            "script-src"
        } else if literal {
            "js-literal"
        } else {
            "html-url"
        };
        // Already engine-local (nested rewriting): keep as-is. An empty

        if !self.cfg.origin.is_empty() && url.starts_with(&self.cfg.origin) {
            // '/', '?' or '#'.
            let rest = &url[self.cfg.origin.len()..];
            if rest.is_empty()
                || rest.starts_with('/')
                || rest.starts_with('?')
                || rest.starts_with('#')
            {
                self.trace_rec(pass, "engine-local");
                return url.to_string();
            }
        }

        // rewrites normally.
        if let Some(innermost) = self.cfg.unwrap_engine_route(url) {
            if innermost != url
                && (innermost.starts_with("http://") || innermost.starts_with("https://"))
            {
                self.trace_rec(pass, "already-routed");
                let (bare, frag) = match innermost.split_once('#') {
                    Some((b, f)) => (b.to_string(), format!("#{}", f)),
                    None => (innermost, String::new()),
                };
                let mut out = self.enc_final(&bare, literal, script);
                out.push_str(&frag);
                return out;
            }
        }
        let mut abs = resolve(url, &self.base);
        // literals concat raw; keep an origin-only literal slash-free
        if literal && abs.ends_with('/') && Self::origin_only_literal(url) {
            abs.pop();
        }
        if abs.is_empty() || abs.starts_with('#') {
            self.trace_rec(pass, "fragment-only");
            return abs;
        }

        // fails those parsers (Invalid Sentry Dsn). JS literals

        if literal && Self::userinfo_in_authority(&abs) {
            self.trace_rec(pass, "userinfo-literal");
            return abs;
        }

        if let Some(ci) = abs.find(':') {
            let sch = &abs[..ci];
            if crate::encode::is_scheme(sch)
                && !sch.eq_ignore_ascii_case("http")
                && !sch.eq_ignore_ascii_case("https")
            {
                self.trace_rec(pass, "opaque-scheme");
                return abs;
            }
        }
        // fragments stay client-side (SVG sprite symbol selection)
        let (bare, frag) = match abs.split_once('#') {
            Some((b, f)) => (b.to_string(), format!("#{}", f)),
            None => (abs, String::new()),
        };
        let mut out = self.enc_final(&bare, literal, script);
        out.push_str(&frag);
        out
    }

    fn enc_final(&self, bare: &str, literal: bool, script: bool) -> String {
        if script {
            if let Some(split) = self.enc_script_final(bare) {
                self.trace_rec("script-src", "script-split-routed");
                return split;
            }
        }
        if literal
            && self.literal_split
            && matches!(self.cfg.codec, crate::encode::Codec::Keyed { .. })
        {
            if let Some(split) = self.enc_literal_final(bare) {
                self.trace_rec("js-literal", "literal-split-routed");
                return split;
            }

            if let Some((parent, seg)) = Self::split_dir_dest(bare) {
                let mut o = self.cfg.encode_url(parent);
                o.push('/');
                o.push_str(seg);
                o.push('/');
                self.trace_rec("js-literal", "literal-split-routed");
                return o;
            }
        }
        self.trace_rec(
            if script {
                "script-src"
            } else if literal {
                "js-literal"
            } else {
                "html-url"
            },
            "routed",
        );
        self.cfg.encode_url(bare)
    }

    fn enc_script_final(&self, bare: &str) -> Option<String> {
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let scheme_end = bare.find("://")? + 3;
        let host_end = bare[scheme_end..]
            .find(['/', '?'])
            .map(|i| i + scheme_end)?;
        let origin = &bare[..host_end];
        let rest = &bare[host_end..];
        if !rest.starts_with('/') {
            return None;
        }
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        let path_len = rest.find('?').unwrap_or(rest.len());
        if token.len() + path_len > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        Some(format!("{}{}{}{}", self.cfg.origin, prefix, token, rest))
    }

    fn enc_literal_final(&self, bare: &str) -> Option<String> {
        let scheme_end = bare.find("://")? + 3;
        let host_end = bare[scheme_end..]
            .find(['/', '?'])
            .map(|i| i + scheme_end)?;
        let rest = &bare[host_end..];
        if !rest.starts_with('/') || rest == "/" {
            return None;
        }
        self.enc_script_final(bare)
    }

    fn enc_split_route(&self, url: &str) -> Option<String> {
        let mut abs = crate::encode::resolve(url, &self.base);
        if let Some(innermost) = self.cfg.unwrap_engine_route(&abs) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                abs = innermost;
            }
        }
        if !abs.starts_with("http://") && !abs.starts_with("https://") {
            return None;
        }
        if abs.contains('#') || abs.contains('?') {
            return None;
        }
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let origin = &abs[..host_end];
        let rest = &abs[host_end..];
        if rest.len() > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        Some(format!("{}{}{}{}", self.cfg.origin, prefix, token, rest))
    }

    fn split_dir_dest(bare: &str) -> Option<(&str, &str)> {
        let one = bare.strip_suffix('/')?;
        let scheme_end = one.find("://")? + 3;
        let path_start = one[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let seg_slash = one.rfind('/')?;
        if seg_slash < path_start {
            return None;
        }
        Some((&one[..seg_slash], &one[seg_slash + 1..]))
    }

    fn enc_turbopack_base(&self, site_base: &str) -> Option<String> {
        if !site_base.starts_with('/') || site_base.contains(['?', '#']) {
            return None;
        }
        let (prefix, key) = match &self.cfg.codec {
            crate::encode::Codec::Keyed { prefix, key } => (prefix, key),
            _ => return None,
        };
        let mut site = self.base.clone();
        if let Some(innermost) = self.cfg.unwrap_engine_route(&site) {
            if innermost.starts_with("http://") || innermost.starts_with("https://") {
                site = innermost;
            }
        }
        if !site.starts_with("http://") && !site.starts_with("https://") {
            return None;
        }
        let scheme_end = site.find("://")? + 3;
        let host_end = site[scheme_end..].find('/').map(|i| i + scheme_end)?;
        let origin = &site[..host_end];
        let token = crate::encode::b64u_encode(&crate::encode::keyed_token(key, origin.as_bytes()));
        if token.len() + site_base.len() > 2000 {
            return None; // recoverPath cap is 2048; keep headroom
        }
        Some(format!(
            "{}{}{}{}",
            self.cfg.origin, prefix, token, site_base
        ))
    }

    fn turbopack_base_body<'a>(&self, js: &'a str) -> std::borrow::Cow<'a, str> {
        const NEEDLE: &str = "TURBOPACK_CHUNK_BASE_PATH";
        if !js.contains(NEEDLE) {
            return std::borrow::Cow::Borrowed(js);
        }
        let b = js.as_bytes();
        let word_edge = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'$';
        let dq = 34u8;
        let sq = 39u8;
        let bs = 92u8;
        let mut out = String::with_capacity(js.len() + 64);
        let mut i = 0usize;
        while let Some(rel) = js[i..].find(NEEDLE) {
            let at = i + rel;
            let end = at + NEEDLE.len();
            if (at > 0 && word_edge(b[at - 1])) || (end < b.len() && word_edge(b[end])) {
                out.push_str(&js[i..at + 1]);
                i = at + 1;
                continue;
            }
            out.push_str(&js[i..end]);
            i = end;
            let mut j = i;
            let mut hit: Option<(usize, usize, u8, String)> = None;
            while j < b.len() && j - i < 256 {
                let c = b[j];
                if c == dq || c == sq {
                    let mut k = j + 1;
                    let mut closed = false;
                    while k < b.len() && k - j <= 512 {
                        let d = b[k];
                        if d == bs {
                            break;
                        }
                        if d == c {
                            closed = true;
                            break;
                        }
                        k += 1;
                    }
                    if !closed {
                        break;
                    }
                    let content = &js[j + 1..k];
                    let routable = content.len() >= 2
                        && content.starts_with('/')
                        && content.is_ascii()
                        && !content.bytes().any(|x| x.is_ascii_whitespace());
                    if routable {
                        if let Some(r) = self.enc_turbopack_base(content) {
                            hit = Some((j, k, c, r));
                            break;
                        }
                    }
                    j = k + 1;
                    continue;
                }
                let ok = c.is_ascii_whitespace()
                    || matches!(c, b'?' | b':' | b'=' | b'|' | b'!')
                    || word_edge(c);
                if !ok {
                    break;
                }
                j += 1;
            }
            if let Some((ls, le, q, routed)) = hit {
                out.push_str(&js[i..ls]);
                out.push(q as char);
                out.push_str(&routed);
                out.push(q as char);
                i = le + 1;
            }
        }
        out.push_str(&js[i..]);
        std::borrow::Cow::Owned(out)
    }

    pub fn rewrite_js_body(&self, js: &str) -> String {
        let rewritten = if self.cfg.rewrite_js_literals {
            self.literal_pass(js)
        } else {
            js.to_string()
        };

        let rewritten = if self.origin_pinning_skip && crate::js::has_origin_pinning_regex(js) {
            std::borrow::Cow::Borrowed(rewritten.as_str())
        } else {
            self.turbopack_base_body(&rewritten)
        };
        let neutral = self.antiframe_apply(&rewritten);
        // import.meta.url reads see the module's virtual URL.
        let with_meta = self.meta_body(&neutral);
        self.location_body(&with_meta)
    }

    fn virtual_module_url(&self, abs: &str) -> Option<String> {
        // Keep keyed module routes unless origin override is active.
        if !crate::js::meta::has_import_meta_dest() {
            let (bare, frag) = match abs.split_once('#') {
                Some((b, f)) => (b, Some(f)),
                None => (abs, None),
            };
            if let Some(mut routed) = self.enc_script_final(bare) {
                if let Some(f) = frag {
                    routed.push('#');
                    routed.push_str(f);
                }
                return Some(routed);
            }
        }
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        Some(format!("{}{}", self.cfg.origin, &abs[host_end..]))
    }

    fn meta_body<'a>(&self, js: &'a str) -> std::borrow::Cow<'a, str> {
        if !js.contains("import.meta") {
            return std::borrow::Cow::Borrowed(js);
        }
        let Some(v) = self.virtual_module_url(&self.doc_base) else {
            return std::borrow::Cow::Borrowed(js);
        };
        std::borrow::Cow::Owned(crate::js::meta::rewrite_import_meta_url(js, &v))
    }

    fn rewrite_srcdoc(&self, v: &str) -> String {
        const MAX_SRCDOC_DEPTH: u8 = 4;
        if self.depth >= MAX_SRCDOC_DEPTH {
            return v.to_string();
        }
        let mut sub = Rewriter::new(self.cfg.clone());
        sub.depth = self.depth + 1;
        sub.set_base(&self.base);
        format!("{}{}", sub.process(v), sub.finish())
    }

    fn rewrite_refresh_content(&self, v: &str) -> String {
        // HTML "shared declarative refresh steps": delay, then `;` `,` or
        // whitespace, then an optional `url=` before the target.
        let s = v.trim_start();
        let n = s
            .find(|c: char| !(c.is_ascii_digit() || c == '.'))
            .unwrap_or(s.len());
        let (delay, tail) = s.split_at(n);
        if n == 0 || tail.is_empty() {
            return v.to_string();
        }
        let t = tail.trim_start();
        let t = t.strip_prefix([';', ',']).unwrap_or(t).trim_start();
        let u = if t.get(..3).is_some_and(|p| p.eq_ignore_ascii_case("url")) {
            match t[3..].trim_start().strip_prefix('=') {
                Some(u) => u,
                None => return v.to_string(),
            }
        } else {
            t
        };
        let u = u.trim();
        let (quote, inner) = match u.as_bytes().first() {
            Some(&b'"') if u.len() > 1 && u.ends_with('"') => (Some('"'), &u[1..u.len() - 1]),
            Some(&b'\'') if u.len() > 1 && u.ends_with('\'') => (Some('\''), &u[1..u.len() - 1]),
            _ => (None, u),
        };
        let inner = inner.trim();
        if inner.is_empty() {
            return v.to_string();
        }
        let new = self.enc(inner);
        match quote {
            Some(q) => format!("{}; url={}{}{}", delay, q, new, q),
            None => format!("{}; url={}", delay, new),
        }
    }

    fn emit_injections(&mut self) -> String {
        if self.injected {
            return String::new();
        }
        self.injected = true;
        let mut paths: Vec<String> = Vec::new();
        if self.cfg.inject_bootstrap {
            paths.push(self.cfg.bootstrap_path.clone());
        }
        paths.extend(self.cfg.injections.iter().cloned());
        let origin = self.cfg.origin.clone();
        let mut rest = self.buf[self.buf_pos..].trim_start();
        let mut out = String::new();
        for path in &paths {
            let tag_abs = format!("<script src=\"{}{}\"></script>", origin, path);
            let tag_rel = format!("<script src=\"{}\"></script>", path);
            if rest.starts_with(&tag_abs) {
                rest = rest[tag_abs.len()..].trim_start();
            } else if rest.starts_with(&tag_rel) {
                rest = rest[tag_rel.len()..].trim_start();
            } else {
                out.push_str(&tag_abs);
            }
        }
        out
    }

    pub fn process(&mut self, chunk: &str) -> String {
        const SLICE: usize = 32 * 1024;
        if chunk.len() <= SLICE {
            return self.process_slice(chunk);
        }
        let mut out = String::with_capacity(chunk.len());
        let mut rest = chunk;
        while !rest.is_empty() {
            let mut n = SLICE.min(rest.len());
            while !rest.is_char_boundary(n) {
                n += 1;
            }
            out.push_str(&self.process_slice(&rest[..n]));
            rest = &rest[n..];
        }
        out
    }

    fn process_slice(&mut self, chunk: &str) -> String {
        self.buf.push_str(chunk);
        let mut out = String::with_capacity(self.buf.len().saturating_sub(self.buf_pos));
        loop {
            match self.st {
                St::Text => {
                    let rem = &self.buf[self.buf_pos..];
                    match rem.find('<') {
                        None => {
                            // Pure text: emit everything now (streaming).
                            out.push_str(rem);
                            self.buf.clear();
                            self.buf_pos = 0;
                            break;
                        }
                        Some(lt) => {
                            out.push_str(&rem[..lt]);
                            self.buf_pos += lt;
                            let rem = &self.buf[self.buf_pos..];
                            match classify_open(rem) {
                                Some((st, name)) => {
                                    self.st = st;
                                    if st == St::Tag {
                                        self.cur_tag = name;
                                    }
                                }
                                None => {
                                    let n = literal_lt_run(rem);
                                    if n == 0 {
                                        break; // '<' near the end: wait for more input
                                    }
                                    out.push_str(&rem[..n]);
                                    self.buf_pos += n;
                                }
                            }
                        }
                    }
                }
                St::Comment => {
                    self.compact_buf();
                    if !eat_comment(&mut self.buf, &mut out) {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Doctype => {
                    self.compact_buf();
                    if !eat_marker(&mut self.buf, &mut out, ">") {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Tag => {
                    // Need the full tag before rewriting attributes.

                    let mut buf = std::mem::take(&mut self.buf);
                    let pos = self.buf_pos;
                    let matched = self.try_rewrite_tag(&buf[pos..]);
                    match matched {
                        Some((end, rewritten)) => {
                            let tag = &buf[pos..pos + end];
                            let open = !tag.starts_with("</");
                            let name = elem_name(tag);
                            let is_foreign = matches!(name.as_str(), "svg" | "math");
                            let self_closed = open && tag_self_closed(tag);
                            if open {
                                if name == "script" {
                                    self.cur_script_js = script_type_is_js(tag);
                                    self.cur_script_importmap = script_type_is_importmap(tag);
                                } else {
                                    self.cur_script_js = false;
                                    self.cur_script_importmap = false;
                                }
                                self.cur_tag = name;
                            } else {
                                self.cur_tag.clear();
                            }
                            if is_foreign {
                                if open && !self_closed {
                                    self.foreign_depth += 1;
                                } else if !open && self.foreign_depth > 0 {
                                    self.foreign_depth -= 1;
                                }
                            }
                            let foreign_self_closed = open && self.foreign_depth > 0 && self_closed;
                            out.push_str(&rewritten);
                            self.buf_pos = pos + end;
                            self.buf = buf;
                            let raw = open && is_raw_tag(&self.cur_tag) && !foreign_self_closed;
                            if self.cur_tag == "head" || self.cur_tag == "html" {
                                out.push_str(&self.emit_injections());
                            }
                            if raw {
                                self.st = St::Raw;
                                self.drop_raw = rewritten.is_empty();
                            } else {
                                self.st = St::Text;
                                self.cur_tag.clear();
                            }
                        }
                        None => {
                            if buf.len() - pos > TAG_HOLD_CAP {
                                out.push_str(&buf[pos..]);
                                buf.clear();
                                self.buf_pos = 0;
                                self.st = St::Text;
                                self.cur_tag.clear();
                                self.trace_rec("tag-hold", "over-cap-text");
                            }
                            self.buf = buf;
                            break; // incomplete tag: wait for more input
                        }
                    }
                }
                St::Raw => {
                    self.compact_buf();
                    if self.raw_pass {
                        if !self.raw_pass_scan(&mut out) {
                            break;
                        }
                        self.st = St::Text;
                        self.cur_tag.clear();
                        self.raw_pass = false;
                        self.raw_pass_closing = false;
                        continue;
                    }
                    let close = format!("</{}", self.cur_tag);
                    let hint = self.raw_hint.take();
                    let mut next_hint = None;
                    let found = if self.cur_tag == "script" {
                        let from = hint.map_or(ScriptScan::default(), |(i, escaped, double)| {
                            ScriptScan { i, escaped, double }
                        });
                        let (f, st) = scan_script_close(&self.buf, from);
                        next_hint = Some((st.i, st.escaped, st.double));
                        f
                    } else {
                        let from = hint.map_or(0, |h| h.0);
                        match find_ci_terminated_from(&self.buf, &close, from) {
                            Some(ci) => match self.buf[ci..].find('>') {
                                Some(k) => Some((ci, ci + k + 1)),
                                None => {
                                    // Close seen, its '>' not yet: resume here.
                                    next_hint = Some((ci, false, false));
                                    None
                                }
                            },
                            None => {
                                next_hint = Some((
                                    self.buf.len().saturating_sub(close.len()),
                                    false,
                                    false,
                                ));
                                None
                            }
                        }
                    };
                    let Some((ci, end)) = found else {
                        if !self.drop_raw && self.buf.len() > RAW_PASS_CAP {
                            self.raw_pass = true;
                            self.raw_pass_escaped = false;
                            self.raw_pass_double = false;
                            self.raw_pass_closing = false;
                            self.trace_rec("raw-block", "over-cap-verbatim");
                            self.raw_pass_scan(&mut out);
                        } else {
                            self.trim_drop_raw();
                            if !self.drop_raw {
                                self.raw_hint = next_hint;
                            }
                        }
                        break;
                    };
                    if self.drop_raw {
                        // Blocked element: swallow content + close tag.
                        self.trace_rec("raw-block", "blocked-dropped");
                        self.buf.drain(..end);
                    } else if self.buf.len() > RAW_PASS_CAP {
                        out.push_str(&self.buf[..end]);
                        self.buf.drain(..end);
                        self.trace_rec("raw-block", "over-cap-verbatim");
                    } else {
                        let raw = self.buf[..ci].to_string();
                        if self.cur_tag == "script" && self.cur_script_importmap {
                            let im = importmap::rewrite_importmap(
                                &raw,
                                &|u| self.enc(u),
                                &|u| self.enc_split_route(u),
                                &|u| self.enc_split_route(u),
                            );

                            if self.tracing() {
                                self.trace_rec(
                                    "importmap",
                                    if im != raw { "rewritten" } else { "unchanged" },
                                );
                            }
                            out.push_str(&im);
                        } else if self.cur_tag == "style" && self.cfg.rewrite_css {
                            let css_out = css::rewrite_stylesheet(&raw, &|u| self.enc(u));

                            if self.tracing() {
                                self.trace_rec(
                                    "css-block",
                                    if css_out != raw {
                                        "rewritten"
                                    } else {
                                        "unchanged"
                                    },
                                );
                            }
                            out.push_str(&css_out);
                        } else if self.cur_tag == "script" && self.cur_script_js {
                            let rewritten = if self.cfg.rewrite_js_literals {
                                self.literal_pass(&raw)
                            } else {
                                raw.clone()
                            };

                            if self.tracing() {
                                if rewritten != raw {
                                    self.trace_rec("js-literal", "rewritten");
                                } else if self.origin_pinning_skip
                                    && crate::js::has_origin_pinning_regex(&raw)
                                {
                                    self.trace_rec("js-literal", "origin-pin-skip");
                                } else {
                                    self.trace_rec("js-literal", "unchanged");
                                }
                            }

                            let rewritten = if self.origin_pinning_skip
                                && crate::js::has_origin_pinning_regex(&raw)
                            {
                                std::borrow::Cow::Borrowed(rewritten.as_str())
                            } else {
                                self.turbopack_base_body(&rewritten)
                            };
                            let neutral = self.antiframe_apply(&rewritten);
                            if self.tracing() && neutral != rewritten {
                                self.trace_rec("antiframe", "neutralized");
                            }
                            let with_meta = self.meta_body(&neutral);
                            let with_globals = self.location_body(&with_meta);
                            if self.tracing() && with_globals != with_meta {
                                self.trace_rec("globals", "rewritten");
                            }
                            out.push_str(&with_globals);
                        } else {
                            out.push_str(&raw);
                        }
                        // Emit the close tag verbatim, return to Text.
                        out.push_str(&self.buf[ci..end]);
                        self.buf.drain(..end);
                    }
                    self.st = St::Text;
                    self.drop_raw = false;
                    self.cur_tag.clear();
                }
            }
        }
        self.compact_buf();
        out
    }

    pub fn finish(&mut self) -> String {
        self.compact_buf();
        let mut out = std::mem::take(&mut self.buf);
        out.push_str(&self.emit_injections());
        self.st = St::Text;
        self.raw_hint = None;
        out
    }

    fn try_rewrite_tag(&mut self, buf: &str) -> Option<(usize, String)> {
        let bytes = buf.as_bytes();
        let mut i = 1; // past '<'
        if i < bytes.len() && bytes[i] == b'/' {
            i += 1;
        }

        let mut quote: Option<u8> = None;
        let mut prev = b'x'; // any non-'=' starter
        while i < bytes.len() {
            let b = bytes[i];
            match quote {
                Some(q) => {
                    if b == q {
                        quote = None;
                    }
                }
                None => {
                    if (b == b'"' || b == b'\'') && prev == b'=' {
                        quote = Some(b);
                    } else if b == b'>' {
                        break;
                    }
                }
            }
            prev = b;
            i += 1;
        }
        if i >= bytes.len() {
            return None; // no closing '>' yet
        }
        let end = i + 1; // include '>'
        let rewritten = self.rewrite_single_tag(&buf[..end]);
        Some((end, rewritten))
    }

    fn rewrite_single_tag(&mut self, raw: &str) -> String {
        let name_end = raw[1..]
            .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
            .map(|i| i + 1)
            .unwrap_or(raw.len());
        let name = raw[1..name_end].to_ascii_lowercase();
        let mut out = String::with_capacity(raw.len() + 64);
        out.push('<');
        out.push_str(&raw[1..name_end]);
        let mut rest = &raw[name_end..];
        let close_tag = raw.starts_with("</");

        let mut is_csp_meta = false;
        let mut is_refresh = false;
        if name == "meta" {
            let mut scan = rest;
            while let Some(a) = next_attr(scan, true) {
                if a.name.eq_ignore_ascii_case("http-equiv") {
                    if let Some(val) = a.value.as_deref() {
                        let v = val.trim().to_ascii_lowercase();
                        if v == "refresh" {
                            is_refresh = true;
                        } else if v == "content-security-policy"
                            || v == "content-security-policy-report-only"
                        {
                            is_csp_meta = true;
                        }
                    }
                }
                scan = &scan[a.consumed..];
            }
        }
        if is_csp_meta {
            self.trace_rec("csp-meta", "stripped");
            return String::new();
        }

        let mut is_brs_preload = false;

        let mut link_rel = String::new();
        let mut link_as = String::new();
        if name == "link" {
            let mut scan = rest;
            let mut rel_preload = false;
            let mut bundle_brs = false;
            while let Some(a) = next_attr(scan, true) {
                if a.name.eq_ignore_ascii_case("rel") {
                    if let Some(val) = a.value.as_deref() {
                        if val
                            .split_whitespace()
                            .any(|w| w.eq_ignore_ascii_case("preload"))
                        {
                            rel_preload = true;
                        }
                        link_rel = val.to_string();
                    }
                } else if a.name.eq_ignore_ascii_case("as") {
                    if let Some(val) = a.value.as_deref() {
                        link_as = val.to_string();
                    }
                } else if a.name.eq_ignore_ascii_case("data-bundle") {
                    if let Some(val) = a.value.as_deref() {
                        if val.trim().eq_ignore_ascii_case("brs") {
                            bundle_brs = true;
                        }
                    }
                }
                scan = &scan[a.consumed..];
            }
            is_brs_preload = rel_preload && bundle_brs;
        }
        let mut first_url: Option<String> = None;
        let mut has_loading = false;
        while let Some(attr) = next_attr(rest, !close_tag) {
            let Attr {
                consumed,
                lead_ws,
                name: attr_name,
                value: attr_value,
                quote,
            } = attr;
            let lower = attr_name.to_ascii_lowercase();
            if lower == "loading" {
                has_loading = true;
            }
            if lower == "integrity" {
                rest = &rest[consumed..];
                continue;
            }
            match attr_value {
                Some(v) => {
                    let is_url = url_attrs::is_url_attr(&name, &lower);
                    let needs_inspect = is_url
                        || lower == "srcset"
                        || lower == "imagesrcset"
                        || (lower == "srcdoc" && name == "iframe")
                        || (name == "meta" && lower == "content" && is_refresh)
                        || (lower == "ping" && (name == "a" || name == "area"))
                        || url_attrs::is_svg_paint_attr(&name, &lower)
                        || (lower == "style" && self.cfg.rewrite_css)
                        || (is_event_attr(&lower) && self.cfg.rewrite_js_literals);
                    if !needs_inspect {
                        if let Some(q) = quote {
                            if !v
                                .as_bytes()
                                .iter()
                                .any(|&b| matches!(b, b'&' | b'<' | b'>') || b == q as u8)
                            {
                                out.push_str(&lead_ws);
                                out.push_str(attr_name.trim_end());
                                out.push('=');
                                out.push(q);
                                out.push_str(&v);
                                out.push(q);
                                rest = &rest[consumed..];
                                continue;
                            }
                        }
                    }
                    let v = decode_entities(&v);
                    if is_url && first_url.is_none() {
                        // Remember the first URL for the block decision.
                        first_url = Some(resolve(&v, &self.base));
                    }
                    let newv = if lower == "srcset" || lower == "imagesrcset" {
                        Some(url_attrs::rewrite_srcset(&v, &|u| self.enc(u)))
                    } else if lower == "srcdoc" && name == "iframe" {
                        let s = self.rewrite_srcdoc(&v);
                        if self.tracing() {
                            self.trace_rec(
                                "srcdoc",
                                if s != v { "rewritten" } else { "unchanged" },
                            );
                        }
                        Some(s)
                    } else if name == "meta" && lower == "content" && is_refresh {
                        Some(self.rewrite_refresh_content(&v))
                    } else if lower == "ping" && (name == "a" || name == "area") {
                        // ping is a space-separated URL list.
                        Some(
                            v.split_whitespace()
                                .map(|u| self.enc(u))
                                .collect::<Vec<_>>()
                                .join(" "),
                        )
                    } else if url_attrs::is_svg_paint_attr(&name, &lower) {
                        Some(url_attrs::rewrite_svg_paint(&v, &|u| self.enc(u)))
                    } else if lower == "style" && self.cfg.rewrite_css {
                        Some(css::rewrite_stylesheet(&v, &|u| self.enc(u)))
                    } else if url_attrs::is_url_attr(&name, &lower) {
                        if (is_brs_preload && lower == "href")
                            || (name == "script"
                                && matches!(lower.as_str(), "src" | "href")
                                && url_attrs::is_challenge_script_src(&resolve(&v, &self.base)))
                        {
                            None
                        } else {
                            let is_script_preload = name == "link"
                                && lower == "href"
                                && ((link_as.eq_ignore_ascii_case("script")
                                    && link_rel
                                        .split_whitespace()
                                        .any(|w| w.eq_ignore_ascii_case("preload")))
                                    || link_rel
                                        .split_whitespace()
                                        .any(|w| w.eq_ignore_ascii_case("modulepreload")));
                            let mut e = if (name == "script"
                                && matches!(lower.as_str(), "src" | "href"))
                                || is_script_preload
                            {
                                self.enc_script(&v)
                            } else {
                                self.enc(&v)
                            };

                            if name == "script" && lower == "src" && !e.contains('#') {
                                let abs = resolve(&v, &self.base);

                                let engine_local = !self.cfg.origin.is_empty()
                                    && abs.starts_with(&self.cfg.origin)
                                    && matches!(
                                        abs[self.cfg.origin.len()..].chars().next(),
                                        None | Some('/') | Some('?') | Some('#')
                                    );
                                if !engine_local {
                                    let dest = self.cfg.unwrap_engine_route(&abs).unwrap_or(abs);
                                    if let Some(seg) = last_path_segment(&dest) {
                                        if !route_visible_tail(&self.cfg, &e).contains(seg) {
                                            e.push('#');
                                            e.push_str(seg);
                                        }
                                    }
                                }
                            }
                            if name == "base" && lower == "href" && !self.base_seen {
                                let folded = resolve(&v, &self.base);
                                let folded = match self.cfg.decode_engine_route(&folded) {
                                    Some(inner) => inner,
                                    None => folded,
                                };
                                if folded.starts_with("http://") || folded.starts_with("https://") {
                                    self.base = folded;
                                    self.base_seen = true;
                                }
                            }

                            if self.prefetch_collect {
                                self.collect_prefetch(&name, &lower, &link_rel, &link_as, &v, &e);
                            }
                            Some(e)
                        }
                    } else if is_event_attr(&lower) && self.cfg.rewrite_js_literals {
                        let inline = crate::js::rewrite_inline(&v, &|u| self.enc_literal(u));
                        let neutral = if self.cfg.frame_globals {
                            crate::js::antiframe_frame(&inline)
                        } else {
                            crate::js::antiframe(&inline)
                        };
                        Some(
                            if self.cfg.rewrite_globals && self.cfg.location_event_attributes {
                                if self.cfg.frame_globals && self.cfg.ancestor_strings {
                                    crate::js::globals::rewrite_with_reason_ancestor(
                                        &neutral,
                                        self.cfg.location_max_bytes,
                                        false,
                                        false,
                                    )
                                    .0
                                } else if self.cfg.frame_globals {
                                    crate::js::globals::rewrite_with_reason_frame(
                                        &neutral,
                                        self.cfg.location_max_bytes,
                                        true,
                                        false,
                                    )
                                    .0
                                } else {
                                    crate::js::globals::rewrite_globals(&neutral)
                                }
                            } else {
                                neutral
                            },
                        )
                    } else {
                        None
                    };
                    out.push_str(&lead_ws);
                    out.push_str(&format_attr(
                        &attr_name,
                        newv.as_deref().unwrap_or(&v),
                        quote,
                    ));
                }
                None => {
                    out.push_str(&lead_ws);
                    out.push_str(attr_name.trim_end());
                }
            }
            rest = &rest[consumed..];
        }
        if BLOCKABLE.contains(&name.as_str()) {
            if let Some(url) = &first_url {
                if self.cfg.is_blocked(url) {
                    return String::new();
                }
            }
        }

        // injected lazy loading defers off-screen images
        if self.cfg.lazy_images && name == "img" && !has_loading {
            out.push_str(" loading=\"lazy\"");
        }
        out.push_str(rest);
        out
    }
}

#[cfg(test)]
mod tests;
