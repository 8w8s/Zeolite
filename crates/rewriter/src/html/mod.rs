pub mod css;
pub mod importmap;
pub mod url_attrs;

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
            crate::js::globals::rewrite_with_reason_inner(
                js,
                self.cfg.location_max_bytes,
                self.cfg.frame_globals,
                false,
                self.eval_rewrite,
            )
        } else {
            (js.to_owned(), "disabled")
        };
        let out = if self.eval_rewrite {
            crate::js::globals::rewrite_eval_calls(&out)
        } else {
            out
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
    fn antiframe_apply(&self, js: &str) -> String {
        if self.cfg.frame_globals {
            if self.antiframe_computed {
                crate::js::antiframe_frame(&crate::js::antiframe_computed(js))
            } else {
                crate::js::antiframe_frame(js)
            }
        } else if self.antiframe_computed {
            crate::js::antiframe(&crate::js::antiframe_computed(js))
        } else {
            crate::js::antiframe(js)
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

    fn turbopack_base_body(&self, js: &str) -> String {
        const NEEDLE: &str = "TURBOPACK_CHUNK_BASE_PATH";
        if !js.contains(NEEDLE) {
            return js.to_string();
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
        out
    }

    pub fn rewrite_js_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals {
            return js.to_string();
        }
        let rewritten = self.literal_pass(js);

        let rewritten = if self.origin_pinning_skip && crate::js::has_origin_pinning_regex(js) {
            rewritten
        } else {
            self.turbopack_base_body(&rewritten)
        };
        let neutral = self.antiframe_apply(&rewritten);
        // import.meta.url reads see the module's virtual URL.
        let with_meta = self.meta_body(&neutral);
        self.location_body(&with_meta)
    }

    fn virtual_module_url(&self, abs: &str) -> Option<String> {
        let scheme_end = abs.find("://")? + 3;
        let host_end = abs[scheme_end..].find('/').map(|i| i + scheme_end)?;
        Some(format!("{}{}", self.cfg.origin, &abs[host_end..]))
    }

    fn meta_body(&self, js: &str) -> String {
        if !self.cfg.rewrite_js_literals || !js.contains("import.meta") {
            return js.to_string();
        }
        let Some(v) = self.virtual_module_url(&self.doc_base) else {
            return js.to_string();
        };
        crate::js::meta::rewrite_import_meta_url(js, &v)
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
        let mut rest = self.buf.trim_start();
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
        let mut out = String::with_capacity(self.buf.len());
        loop {
            match self.st {
                St::Text => {
                    match self.buf.find('<') {
                        None => {
                            // Pure text: emit everything now (streaming).
                            out.push_str(&self.buf);
                            self.buf.clear();
                            break;
                        }
                        Some(lt) => {
                            out.push_str(&self.buf[..lt]);
                            self.buf.drain(..lt);
                            match classify_open(&self.buf) {
                                Some((st, name)) => {
                                    self.st = st;
                                    if st == St::Tag {
                                        self.cur_tag = name;
                                    }
                                }
                                None => {
                                    let n = literal_lt_run(&self.buf);
                                    if n == 0 {
                                        break; // '<' near the end: wait for more input
                                    }
                                    out.push_str(&self.buf[..n]);
                                    self.buf.drain(..n);
                                }
                            }
                        }
                    }
                }
                St::Comment => {
                    if !eat_comment(&mut self.buf, &mut out) {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Doctype => {
                    if !eat_marker(&mut self.buf, &mut out, ">") {
                        break;
                    }
                    self.st = St::Text;
                }
                St::Tag => {
                    // Need the full tag before rewriting attributes.

                    let mut buf = std::mem::take(&mut self.buf);
                    let matched = self.try_rewrite_tag(&buf);
                    match matched {
                        Some((end, rewritten)) => {
                            let open = !buf.starts_with("</");
                            if open {
                                self.cur_tag = elem_name(&buf[..end]);
                                self.cur_script_js = script_type_is_js(&buf[..end]);
                                self.cur_script_importmap = script_type_is_importmap(&buf[..end]);
                            } else {
                                self.cur_tag.clear();
                            }
                            let name = elem_name(&buf[..end]);
                            if matches!(name.as_str(), "svg" | "math") {
                                if open && !tag_self_closed(&buf[..end]) {
                                    self.foreign_depth += 1;
                                } else if !open && self.foreign_depth > 0 {
                                    self.foreign_depth -= 1;
                                }
                            }
                            let foreign_self_closed =
                                open && self.foreign_depth > 0 && tag_self_closed(&buf[..end]);
                            out.push_str(&rewritten);
                            buf.drain(..end);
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
                            if buf.len() > TAG_HOLD_CAP {
                                out.push_str(&buf);
                                buf.clear();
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
                        } else if self.cur_tag == "script"
                            && self.cfg.rewrite_js_literals
                            && self.cur_script_js
                        {
                            let rewritten = self.literal_pass(&raw);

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
                                rewritten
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
        out
    }

    pub fn finish(&mut self) -> String {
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
                    let v = decode_entities(&v);
                    if url_attrs::is_url_attr(&name, &lower) && first_url.is_none() {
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
                                && link_as.eq_ignore_ascii_case("script")
                                && link_rel
                                    .split_whitespace()
                                    .any(|w| w.eq_ignore_ascii_case("preload"));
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
                                if self.cfg.frame_globals {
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

fn route_visible_tail<'a>(cfg: &RewriteConfig, route: &'a str) -> &'a str {
    let prefix_len = match &cfg.codec {
        crate::encode::Codec::Base64Url { prefix } => prefix.len(),
        crate::encode::Codec::Keyed { prefix, .. } => prefix.len(),
        crate::encode::Codec::PathMirror => 3, // "/m/"
    };
    let start = cfg.origin.len() + prefix_len;
    if route.len() <= start {
        return "";
    }
    match route[start..].find('/') {
        Some(i) => &route[start + i..],
        None => "",
    }
}

fn last_path_segment(abs: &str) -> Option<&str> {
    let bare = abs.split(['#', '?']).next().unwrap_or(abs);
    let auth = bare.find("://")? + 3;
    let path_start = bare[auth..].find('/')? + auth;
    let seg = bare[path_start..].rsplit('/').next()?;
    if seg.is_empty() {
        None
    } else {
        Some(seg)
    }
}

fn classify_open(buf: &str) -> Option<(St, String)> {
    let b = buf.as_bytes();
    if b.len() < 2 {
        return None;
    }
    if b[1] == b'!' {
        if buf.starts_with("<!--") {
            return Some((St::Comment, String::new()));
        }

        if buf.len() < 4 && "<!--".starts_with(buf) {
            return None;
        }
        return Some((St::Doctype, String::new()));
    }
    if b[1] == b'/' {
        return Some((St::Tag, String::new())); // close tags pass through Tag state
    }
    if b[1].is_ascii_alphabetic() {
        let name: String = buf[1..]
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        return Some((St::Tag, name));
    }
    None
}

fn script_type_value(tag: &str) -> Option<String> {
    let tag = tag.strip_prefix('<').unwrap_or(tag);
    let name_end = tag
        .find(|c: char| c.is_ascii_whitespace() || c == '/' || c == '>')
        .unwrap_or(tag.len());
    let mut rest = &tag[name_end..];
    while let Some(attr) = next_attr(rest, true) {
        if attr.name.eq_ignore_ascii_case("type") {
            let decoded = decode_entities(attr.value.as_deref().unwrap_or(""));
            let lower = decoded.to_ascii_lowercase();
            return Some(lower.split(';').next().unwrap_or("").trim().to_string());
        }
        rest = &rest[attr.consumed..];
    }
    None
}

fn script_type_is_js(tag: &str) -> bool {
    match script_type_value(tag) {
        None => true,
        Some(value) => matches!(
            value.as_str(),
            "" | "module"
                | "text/javascript"
                | "application/javascript"
                | "application/x-javascript"
                | "text/ecmascript"
                | "application/ecmascript"
                | "text/jscript"
                | "text/livescript"
        ),
    }
}

fn script_type_is_importmap(tag: &str) -> bool {
    matches!(script_type_value(tag), Some(v) if v == "importmap")
}

fn elem_name(tag: &str) -> String {
    let t = tag.strip_prefix('<').unwrap_or(tag);
    let t = t.strip_prefix('/').unwrap_or(t);
    t.chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

fn tag_self_closed(raw: &str) -> bool {
    let name_end = raw[1..]
        .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
        .map(|i| i + 1)
        .unwrap_or(raw.len());
    let mut rest = &raw[name_end..];
    while let Some(a) = next_attr(rest, true) {
        rest = &rest[a.consumed..];
    }
    rest.trim_start().starts_with("/>")
}

fn is_raw_tag(tag: &str) -> bool {
    // RCDATA/RAWTEXT tags: emit their content verbatim
    matches!(
        tag,
        "script" | "style" | "title" | "textarea" | "iframe" | "noembed" | "xmp"
    )
}

fn is_event_attr(attr: &str) -> bool {
    attr.starts_with("on") && attr.len() > 2
}

fn starts_ci(b: &[u8], needle: &[u8]) -> bool {
    b.len() >= needle.len() && b[..needle.len()].eq_ignore_ascii_case(needle)
}

fn literal_lt_run(buf: &str) -> usize {
    let mut pos = 0;
    while pos < buf.len() && classify_open(&buf[pos..]).is_none() && buf.len() - pos >= 10 {
        pos = buf[pos + 1..].find('<').map_or(buf.len(), |p| pos + 1 + p);
    }
    pos
}

#[derive(Default, Clone, Copy)]
struct ScriptScan {
    i: usize,
    escaped: bool,
    double: bool,
}

#[cfg(test)]
fn find_script_close(buf: &str) -> Option<(usize, usize)> {
    scan_script_close(buf, ScriptScan::default()).0
}

fn scan_script_close(buf: &str, mut st: ScriptScan) -> (Option<(usize, usize)>, ScriptScan) {
    let b = buf.as_bytes();
    while st.i < b.len() {
        if b.len() - st.i < 9 {
            break;
        }
        let i = st.i;
        if !st.escaped && starts_ci(&b[i..], b"<!--") {
            st.escaped = true;
            st.i += 4;
            continue;
        }
        if st.escaped
            && !st.double
            && starts_ci(&b[i..], b"<script")
            && b.get(i + 7)
                .is_some_and(|c| matches!(c, b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>'))
        {
            st.double = true;
            st.i += 7;
            continue;
        }
        if st.escaped && starts_ci(&b[i..], b"-->") {
            st.double = false;
            st.escaped = false;
            st.i += 3;
            continue;
        }
        if starts_ci(&b[i..], b"</script") {
            let after = i + 8;
            if after < b.len()
                && matches!(b[after], b' ' | b'\t' | b'\n' | 0x0c | b'\r' | b'/' | b'>')
            {
                if st.double {
                    st.double = false;
                    st.i = after;
                    continue;
                }
                return match buf[after..].find('>') {
                    Some(k) => (Some((i, after + k + 1)), st),
                    // '>' not here yet: resume at this tag.
                    None => (None, st),
                };
            }
        }
        st.i += 1;
    }
    (None, st)
}

fn find_ci_terminated_from(hay: &str, needle: &str, from: usize) -> Option<usize> {
    let h = hay.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() || from > h.len() - n.len() {
        return None;
    }
    (from..=h.len() - n.len()).find(|&i| {
        h[i..i + n.len()].eq_ignore_ascii_case(n)
            && match h.get(i + n.len()) {
                Some(&b) => matches!(b, b' ' | b'\t' | b'\n' | b'\x0c' | b'\r' | b'/' | b'>'),
                None => false,
            }
    })
}

fn eat_marker(buf: &mut String, out: &mut String, marker: &str) -> bool {
    if let Some(i) = buf.find(marker) {
        out.push_str(&buf[..i + marker.len()]);
        buf.drain(..i + marker.len());
        true
    } else {
        let keep = marker.len().saturating_sub(1);
        let cut = buf.len().saturating_sub(keep);
        out.push_str(&buf[..cut]);
        buf.drain(..cut);
        false
    }
}

fn eat_comment(buf: &mut String, out: &mut String) -> bool {
    let end = ["-->", "--!>"]
        .iter()
        .filter_map(|m| buf.find(*m).map(|i| i + m.len()))
        .min();
    if let Some(end) = end {
        out.push_str(&buf[..end]);
        buf.drain(..end);
        return true;
    }

    let keep = 3; // longest partial marker: "--!" (for "--!>")
    let mut cut = buf.len().saturating_sub(keep);
    while cut > 0 && !buf.is_char_boundary(cut) {
        cut -= 1;
    }
    out.push_str(&buf[..cut]);
    buf.drain(..cut);
    false
}

struct Attr {
    consumed: usize,
    lead_ws: String,
    name: String,
    value: Option<String>,
    quote: Option<char>,
}

fn next_attr(s: &str, fold_slash: bool) -> Option<Attr> {
    let trimmed = s.trim_start();
    let mut lead_ws = s[..s.len() - trimmed.len()].to_string();
    let src_ws = lead_ws.len();
    if trimmed.is_empty() || trimmed.starts_with('>') || trimmed.starts_with("/>") {
        return None;
    }

    // fold_slash = false for close tags.
    let sep = usize::from(fold_slash && trimmed.starts_with('/'));
    let trimmed = &trimmed[sep..];

    // tag name and attribute do not fuse (`<imgsrc=`).
    if sep == 1 && lead_ws.is_empty() {
        lead_ws.push(' ');
    }
    // Name runs to '=', whitespace, or '>'.

    // close-tag syntax; splitting there would consume nothing.
    let name_end = trimmed
        .char_indices()
        .find(|&(i, c)| c == '=' || c.is_ascii_whitespace() || c == '>' || (c == '/' && i > 0))
        .map_or(trimmed.len(), |(i, _)| i);
    let name = trimmed[..name_end].to_string();
    let rest = &trimmed[name_end..];
    let after_ws = rest.trim_start();
    if after_ws.starts_with('=') {
        let eq = name_end + (rest.len() - after_ws.len()) + 1;
        let vrest = &trimmed[eq..];
        let vstart = vrest.trim_start();
        let ws = vrest.len() - vstart.len();
        let (val, consumed_v, quote) = if vstart.starts_with('"') || vstart.starts_with('\'') {
            let q = vstart.as_bytes()[0] as char;
            // Value not closed yet.
            let i = vstart[1..].find(q)?;
            (vstart[1..1 + i].to_string(), ws + 1 + i + 1, Some(q))
        } else {
            let end = vstart
                .find(|c: char| c.is_ascii_whitespace() || c == '>')
                .unwrap_or(vstart.len());
            (vstart[..end].to_string(), ws + end, None)
        };
        let consumed = src_ws + sep + eq + consumed_v;
        return Some(Attr {
            consumed,
            lead_ws,
            name,
            value: Some(val),
            quote,
        });
    }
    // Boolean attribute (no value).
    let consumed = src_ws + sep + name_end;
    Some(Attr {
        consumed,
        lead_ws,
        name,
        value: None,
        quote: None,
    })
}

const NAMED_ENTITIES: &[(&str, char)] = &[
    ("&#39;", '\u{27}'),
    ("&AElig;", '\u{c6}'),
    ("&Aacute;", '\u{c1}'),
    ("&Acirc;", '\u{c2}'),
    ("&Agrave;", '\u{c0}'),
    ("&Alpha;", '\u{391}'),
    ("&Aring;", '\u{c5}'),
    ("&Atilde;", '\u{c3}'),
    ("&Auml;", '\u{c4}'),
    ("&Beta;", '\u{392}'),
    ("&Ccedil;", '\u{c7}'),
    ("&Chi;", '\u{3a7}'),
    ("&Dagger;", '\u{2021}'),
    ("&Delta;", '\u{394}'),
    ("&ETH;", '\u{d0}'),
    ("&Eacute;", '\u{c9}'),
    ("&Ecirc;", '\u{ca}'),
    ("&Egrave;", '\u{c8}'),
    ("&Epsilon;", '\u{395}'),
    ("&Eta;", '\u{397}'),
    ("&Euml;", '\u{cb}'),
    ("&Gamma;", '\u{393}'),
    ("&Iacute;", '\u{cd}'),
    ("&Icirc;", '\u{ce}'),
    ("&Igrave;", '\u{cc}'),
    ("&Iota;", '\u{399}'),
    ("&Iuml;", '\u{cf}'),
    ("&Kappa;", '\u{39a}'),
    ("&Lambda;", '\u{39b}'),
    ("&Mu;", '\u{39c}'),
    ("&Ntilde;", '\u{d1}'),
    ("&Nu;", '\u{39d}'),
    ("&OElig;", '\u{152}'),
    ("&Oacute;", '\u{d3}'),
    ("&Ocirc;", '\u{d4}'),
    ("&Ograve;", '\u{d2}'),
    ("&Omega;", '\u{3a9}'),
    ("&Omicron;", '\u{39f}'),
    ("&Oslash;", '\u{d8}'),
    ("&Otilde;", '\u{d5}'),
    ("&Ouml;", '\u{d6}'),
    ("&Phi;", '\u{3a6}'),
    ("&Pi;", '\u{3a0}'),
    ("&Prime;", '\u{2033}'),
    ("&Psi;", '\u{3a8}'),
    ("&Rho;", '\u{3a1}'),
    ("&Scaron;", '\u{160}'),
    ("&Sigma;", '\u{3a3}'),
    ("&THORN;", '\u{de}'),
    ("&Tau;", '\u{3a4}'),
    ("&Theta;", '\u{398}'),
    ("&Uacute;", '\u{da}'),
    ("&Ucirc;", '\u{db}'),
    ("&Ugrave;", '\u{d9}'),
    ("&Upsilon;", '\u{3a5}'),
    ("&Uuml;", '\u{dc}'),
    ("&Xi;", '\u{39e}'),
    ("&Yacute;", '\u{dd}'),
    ("&Yuml;", '\u{178}'),
    ("&Zeta;", '\u{396}'),
    ("&aacute;", '\u{e1}'),
    ("&acirc;", '\u{e2}'),
    ("&acute;", '\u{b4}'),
    ("&aelig;", '\u{e6}'),
    ("&agrave;", '\u{e0}'),
    ("&alefsym;", '\u{2135}'),
    ("&alpha;", '\u{3b1}'),
    ("&amp;", '\u{26}'),
    ("&and;", '\u{2227}'),
    ("&ang;", '\u{2220}'),
    ("&apos;", '\u{27}'),
    ("&aring;", '\u{e5}'),
    ("&asymp;", '\u{2248}'),
    ("&atilde;", '\u{e3}'),
    ("&auml;", '\u{e4}'),
    ("&bdquo;", '\u{201e}'),
    ("&beta;", '\u{3b2}'),
    ("&brvbar;", '\u{a6}'),
    ("&bull;", '\u{2022}'),
    ("&cap;", '\u{2229}'),
    ("&ccedil;", '\u{e7}'),
    ("&cedil;", '\u{b8}'),
    ("&cent;", '\u{a2}'),
    ("&chi;", '\u{3c7}'),
    ("&circ;", '\u{2c6}'),
    ("&clubs;", '\u{2663}'),
    ("&colon;", ':'),
    ("&cong;", '\u{2245}'),
    ("&copy;", '\u{a9}'),
    ("&crarr;", '\u{21b5}'),
    ("&cup;", '\u{222a}'),
    ("&curren;", '\u{a4}'),
    ("&dArr;", '\u{21d3}'),
    ("&dagger;", '\u{2020}'),
    ("&darr;", '\u{2193}'),
    ("&deg;", '\u{b0}'),
    ("&delta;", '\u{3b4}'),
    ("&diams;", '\u{2666}'),
    ("&divide;", '\u{f7}'),
    ("&eacute;", '\u{e9}'),
    ("&ecirc;", '\u{ea}'),
    ("&egrave;", '\u{e8}'),
    ("&empty;", '\u{2205}'),
    ("&emsp;", '\u{2003}'),
    ("&ensp;", '\u{2002}'),
    ("&epsilon;", '\u{3b5}'),
    ("&equiv;", '\u{2261}'),
    ("&eta;", '\u{3b7}'),
    ("&eth;", '\u{f0}'),
    ("&euml;", '\u{eb}'),
    ("&euro;", '\u{20ac}'),
    ("&exist;", '\u{2203}'),
    ("&fnof;", '\u{192}'),
    ("&forall;", '\u{2200}'),
    ("&frac12;", '\u{bd}'),
    ("&frac14;", '\u{bc}'),
    ("&frac34;", '\u{be}'),
    ("&frasl;", '\u{2044}'),
    ("&gamma;", '\u{3b3}'),
    ("&ge;", '\u{2265}'),
    ("&gt;", '\u{3e}'),
    ("&hArr;", '\u{21d4}'),
    ("&harr;", '\u{2194}'),
    ("&hearts;", '\u{2665}'),
    ("&hellip;", '\u{2026}'),
    ("&iacute;", '\u{ed}'),
    ("&icirc;", '\u{ee}'),
    ("&iexcl;", '\u{a1}'),
    ("&igrave;", '\u{ec}'),
    ("&image;", '\u{2111}'),
    ("&infin;", '\u{221e}'),
    ("&int;", '\u{222b}'),
    ("&iota;", '\u{3b9}'),
    ("&iquest;", '\u{bf}'),
    ("&isin;", '\u{2208}'),
    ("&iuml;", '\u{ef}'),
    ("&kappa;", '\u{3ba}'),
    ("&lArr;", '\u{21d0}'),
    ("&lambda;", '\u{3bb}'),
    ("&lang;", '\u{2329}'),
    ("&laquo;", '\u{ab}'),
    ("&larr;", '\u{2190}'),
    ("&lceil;", '\u{2308}'),
    ("&ldquo;", '\u{201c}'),
    ("&le;", '\u{2264}'),
    ("&lfloor;", '\u{230a}'),
    ("&lowast;", '\u{2217}'),
    ("&loz;", '\u{25ca}'),
    ("&lrm;", '\u{200e}'),
    ("&lsaquo;", '\u{2039}'),
    ("&lsquo;", '\u{2018}'),
    ("&lt;", '\u{3c}'),
    ("&macr;", '\u{af}'),
    ("&mdash;", '\u{2014}'),
    ("&micro;", '\u{b5}'),
    ("&middot;", '\u{b7}'),
    ("&minus;", '\u{2212}'),
    ("&mu;", '\u{3bc}'),
    ("&nabla;", '\u{2207}'),
    ("&nbsp;", '\u{a0}'),
    ("&ndash;", '\u{2013}'),
    ("&ne;", '\u{2260}'),
    ("&ni;", '\u{220b}'),
    ("&not;", '\u{ac}'),
    ("&notin;", '\u{2209}'),
    ("&nsub;", '\u{2284}'),
    ("&ntilde;", '\u{f1}'),
    ("&nu;", '\u{3bd}'),
    ("&num;", '#'),
    ("&oacute;", '\u{f3}'),
    ("&ocirc;", '\u{f4}'),
    ("&oelig;", '\u{153}'),
    ("&ograve;", '\u{f2}'),
    ("&oline;", '\u{203e}'),
    ("&omega;", '\u{3c9}'),
    ("&omicron;", '\u{3bf}'),
    ("&oplus;", '\u{2295}'),
    ("&or;", '\u{2228}'),
    ("&ordf;", '\u{aa}'),
    ("&ordm;", '\u{ba}'),
    ("&oslash;", '\u{f8}'),
    ("&otilde;", '\u{f5}'),
    ("&otimes;", '\u{2297}'),
    ("&ouml;", '\u{f6}'),
    ("&para;", '\u{b6}'),
    ("&part;", '\u{2202}'),
    ("&permil;", '\u{2030}'),
    ("&perp;", '\u{22a5}'),
    ("&phi;", '\u{3c6}'),
    ("&pi;", '\u{3c0}'),
    ("&piv;", '\u{3d6}'),
    ("&plusmn;", '\u{b1}'),
    ("&pound;", '\u{a3}'),
    ("&prime;", '\u{2032}'),
    ("&prod;", '\u{220f}'),
    ("&prop;", '\u{221d}'),
    ("&psi;", '\u{3c8}'),
    ("&quot;", '\u{22}'),
    ("&rArr;", '\u{21d2}'),
    ("&radic;", '\u{221a}'),
    ("&rang;", '\u{232a}'),
    ("&raquo;", '\u{bb}'),
    ("&rarr;", '\u{2192}'),
    ("&rceil;", '\u{2309}'),
    ("&rdquo;", '\u{201d}'),
    ("&real;", '\u{211c}'),
    ("&reg;", '\u{ae}'),
    ("&rfloor;", '\u{230b}'),
    ("&rho;", '\u{3c1}'),
    ("&rlm;", '\u{200f}'),
    ("&rsaquo;", '\u{203a}'),
    ("&rsquo;", '\u{2019}'),
    ("&sbquo;", '\u{201a}'),
    ("&scaron;", '\u{161}'),
    ("&sdot;", '\u{22c5}'),
    ("&sect;", '\u{a7}'),
    ("&shy;", '\u{ad}'),
    ("&sigma;", '\u{3c3}'),
    ("&sigmaf;", '\u{3c2}'),
    ("&sim;", '\u{223c}'),
    ("&sol;", '/'),
    ("&spades;", '\u{2660}'),
    ("&sub;", '\u{2282}'),
    ("&sube;", '\u{2286}'),
    ("&sum;", '\u{2211}'),
    ("&sup;", '\u{2283}'),
    ("&sup1;", '\u{b9}'),
    ("&sup2;", '\u{b2}'),
    ("&sup3;", '\u{b3}'),
    ("&supe;", '\u{2287}'),
    ("&szlig;", '\u{df}'),
    ("&tau;", '\u{3c4}'),
    ("&there4;", '\u{2234}'),
    ("&theta;", '\u{3b8}'),
    ("&thetasym;", '\u{3d1}'),
    ("&thinsp;", '\u{2009}'),
    ("&thorn;", '\u{fe}'),
    ("&tilde;", '\u{2dc}'),
    ("&times;", '\u{d7}'),
    ("&trade;", '\u{2122}'),
    ("&uArr;", '\u{21d1}'),
    ("&uacute;", '\u{fa}'),
    ("&uarr;", '\u{2191}'),
    ("&ucirc;", '\u{fb}'),
    ("&ugrave;", '\u{f9}'),
    ("&uml;", '\u{a8}'),
    ("&upsih;", '\u{3d2}'),
    ("&upsilon;", '\u{3c5}'),
    ("&uuml;", '\u{fc}'),
    ("&weierp;", '\u{2118}'),
    ("&xi;", '\u{3be}'),
    ("&yacute;", '\u{fd}'),
    ("&yen;", '\u{a5}'),
    ("&yuml;", '\u{ff}'),
    ("&zeta;", '\u{3b6}'),
    ("&zwj;", '\u{200d}'),
    ("&zwnj;", '\u{200c}'),
];

const LEGACY_ENTITIES: &[(&str, char)] = &[
    ("&Aacute", '\u{c1}'),
    ("&aacute", '\u{e1}'),
    ("&Acirc", '\u{c2}'),
    ("&acirc", '\u{e2}'),
    ("&acute", '\u{b4}'),
    ("&AElig", '\u{c6}'),
    ("&aelig", '\u{e6}'),
    ("&Agrave", '\u{c0}'),
    ("&agrave", '\u{e0}'),
    ("&AMP", '\u{26}'),
    ("&amp", '\u{26}'),
    ("&Aring", '\u{c5}'),
    ("&aring", '\u{e5}'),
    ("&Atilde", '\u{c3}'),
    ("&atilde", '\u{e3}'),
    ("&Auml", '\u{c4}'),
    ("&auml", '\u{e4}'),
    ("&brvbar", '\u{a6}'),
    ("&Ccedil", '\u{c7}'),
    ("&ccedil", '\u{e7}'),
    ("&cedil", '\u{b8}'),
    ("&cent", '\u{a2}'),
    ("&COPY", '\u{a9}'),
    ("&copy", '\u{a9}'),
    ("&curren", '\u{a4}'),
    ("&deg", '\u{b0}'),
    ("&divide", '\u{f7}'),
    ("&Eacute", '\u{c9}'),
    ("&eacute", '\u{e9}'),
    ("&Ecirc", '\u{ca}'),
    ("&ecirc", '\u{ea}'),
    ("&Egrave", '\u{c8}'),
    ("&egrave", '\u{e8}'),
    ("&ETH", '\u{d0}'),
    ("&eth", '\u{f0}'),
    ("&Euml", '\u{cb}'),
    ("&euml", '\u{eb}'),
    ("&frac12", '\u{bd}'),
    ("&frac14", '\u{bc}'),
    ("&frac34", '\u{be}'),
    ("&GT", '\u{3e}'),
    ("&gt", '\u{3e}'),
    ("&Iacute", '\u{cd}'),
    ("&iacute", '\u{ed}'),
    ("&Icirc", '\u{ce}'),
    ("&icirc", '\u{ee}'),
    ("&iexcl", '\u{a1}'),
    ("&Igrave", '\u{cc}'),
    ("&igrave", '\u{ec}'),
    ("&iquest", '\u{bf}'),
    ("&Iuml", '\u{cf}'),
    ("&iuml", '\u{ef}'),
    ("&laquo", '\u{ab}'),
    ("&LT", '\u{3c}'),
    ("&lt", '\u{3c}'),
    ("&macr", '\u{af}'),
    ("&micro", '\u{b5}'),
    ("&middot", '\u{b7}'),
    ("&nbsp", '\u{a0}'),
    ("&not", '\u{ac}'),
    ("&Ntilde", '\u{d1}'),
    ("&ntilde", '\u{f1}'),
    ("&Oacute", '\u{d3}'),
    ("&oacute", '\u{f3}'),
    ("&Ocirc", '\u{d4}'),
    ("&ocirc", '\u{f4}'),
    ("&Ograve", '\u{d2}'),
    ("&ograve", '\u{f2}'),
    ("&ordf", '\u{aa}'),
    ("&ordm", '\u{ba}'),
    ("&Oslash", '\u{d8}'),
    ("&oslash", '\u{f8}'),
    ("&Otilde", '\u{d5}'),
    ("&otilde", '\u{f5}'),
    ("&Ouml", '\u{d6}'),
    ("&ouml", '\u{f6}'),
    ("&para", '\u{b6}'),
    ("&plusmn", '\u{b1}'),
    ("&pound", '\u{a3}'),
    ("&QUOT", '\u{22}'),
    ("&quot", '\u{22}'),
    ("&raquo", '\u{bb}'),
    ("&REG", '\u{ae}'),
    ("&reg", '\u{ae}'),
    ("&sect", '\u{a7}'),
    ("&shy", '\u{ad}'),
    ("&sup1", '\u{b9}'),
    ("&sup2", '\u{b2}'),
    ("&sup3", '\u{b3}'),
    ("&szlig", '\u{df}'),
    ("&THORN", '\u{de}'),
    ("&thorn", '\u{fe}'),
    ("&times", '\u{d7}'),
    ("&Uacute", '\u{da}'),
    ("&uacute", '\u{fa}'),
    ("&Ucirc", '\u{db}'),
    ("&ucirc", '\u{fb}'),
    ("&Ugrave", '\u{d9}'),
    ("&ugrave", '\u{f9}'),
    ("&uml", '\u{a8}'),
    ("&Uuml", '\u{dc}'),
    ("&uuml", '\u{fc}'),
    ("&Yacute", '\u{dd}'),
    ("&yacute", '\u{fd}'),
    ("&yen", '\u{a5}'),
    ("&yuml", '\u{ff}'),
];

fn decode_numeric(s: &str) -> Option<(char, usize)> {
    let b = s.as_bytes();
    if b.len() < 4 || b[0] != b'&' || b[1] != b'#' {
        return None;
    }
    let (radix, start) = if b[2] == b'x' || b[2] == b'X' {
        (16, 3)
    } else {
        (10, 2)
    };
    let hex = radix == 16;
    let mut end = start;
    while end < b.len() && (b[end].is_ascii_digit() || (hex && b[end].is_ascii_hexdigit())) {
        end += 1;
    }
    if end == start {
        return None;
    }
    let cp = u32::from_str_radix(&s[start..end], radix).ok()?;
    let len = if b.get(end) == Some(&b';') {
        end + 1
    } else {
        end
    };
    Some((char::from_u32(cp)?, len))
}

fn decode_entities(s: &str) -> String {
    let Some(first) = s.find('&') else {
        return s.to_string();
    };
    let mut out = String::with_capacity(s.len());
    out.push_str(&s[..first]);
    let mut rest = &s[first..];
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let mut consumed: Option<usize> = None;
        for (ent, ch) in NAMED_ENTITIES {
            if tail.strip_prefix(ent).is_some() {
                out.push(*ch);
                consumed = Some(ent.len());
                break;
            }
        }
        if consumed.is_none() {
            // is NOT a reference ("&copy2" and "&lt=5" stay as-is).
            for (ent, ch) in LEGACY_ENTITIES {
                if tail.strip_prefix(ent).is_some() {
                    let guarded = tail
                        .as_bytes()
                        .get(ent.len())
                        .is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'=');
                    if !guarded {
                        out.push(*ch);
                        consumed = Some(ent.len());
                    }
                    break;
                }
            }
        }
        if consumed.is_none() {
            if let Some((ch, len)) = decode_numeric(tail) {
                out.push(ch);
                consumed = Some(len);
            }
        }
        match consumed {
            Some(len) => rest = &tail[len..],
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn format_attr(name: &str, value: &str, quote: Option<char>) -> String {
    let name = name.trim_end();

    // values re-escape angle brackets; embedded quotes force quoting
    let needs_quote = value
        .chars()
        .any(|c| c.is_ascii_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | '`' | '=' | '&'));
    let quote = match quote {
        Some(q) => Some(q),
        None if needs_quote => Some('"'),
        None => None,
    };
    match quote {
        Some('"') => format!(
            "{}=\"{}\"",
            name,
            value
                .replace('&', "&amp;")
                .replace('"', "&quot;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        ),
        Some('\'') => format!(
            "{}='{}'",
            name,
            value
                .replace('&', "&amp;")
                .replace('\'', "&#39;")
                .replace('<', "&lt;")
                .replace('>', "&gt;")
        ),
        _ => format!("{}={}", name, value),
    }
}

#[cfg(test)]
mod tests;
