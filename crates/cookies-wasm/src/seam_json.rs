use zeolite_config::{
    EvalShimMode, KdlData, LocationMode, LocationOriginMode, RulesData, SiteRule, SiteRules,
};
use zeolite_csp::{EnginePlan, SourceExpression, TranslationDecision};

pub(crate) fn jstr(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn num(n: f64) -> String {
    if !n.is_finite() {
        return "null".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 1e15 {
        return format!("{}", n as i64);
    }
    format!("{n}")
}

fn str_list(items: &[String], out: &mut String) {
    out.push('[');
    for (i, s) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        jstr(s, out);
    }
    out.push(']');
}

fn comma(out: &mut String, first: &mut bool) {
    if *first {
        *first = false;
    } else {
        out.push(',');
    }
}

fn types_field(types: &Option<Vec<String>>, out: &mut String) {
    if let Some(t) = types {
        out.push_str(",\"types\":");
        str_list(t, out);
    }
}

pub(crate) fn translation(d: &TranslationDecision) -> String {
    let mut out = String::new();
    match d {
        TranslationDecision::Candidate { policy, directives } => {
            out.push_str("{\"kind\":\"candidate\",\"policy\":");
            jstr(policy, &mut out);
            out.push_str(",\"directives\":");
            str_list(directives, &mut out);
            out.push('}');
        }
        TranslationDecision::Unsupported { reason } => {
            out.push_str("{\"kind\":\"unsupported\",\"reason\":");
            jstr(reason.as_str(), &mut out);
            out.push('}');
        }
    }
    out
}

fn source(s: &SourceExpression, out: &mut String) {
    match s {
        SourceExpression::SelfKeyword => out.push_str("{\"k\":\"self\"}"),
        SourceExpression::Any => out.push_str("{\"k\":\"any\"}"),
        SourceExpression::Scheme { scheme } => {
            out.push_str("{\"k\":\"scheme\",\"scheme\":");
            jstr(scheme, out);
            out.push('}');
        }
        SourceExpression::Host {
            scheme,
            host,
            wildcard,
            port,
            path,
        } => {
            out.push_str("{\"k\":\"host\"");
            if let Some(scheme) = scheme {
                out.push_str(",\"scheme\":");
                jstr(scheme, out);
            }
            out.push_str(",\"host\":");
            jstr(host, out);
            out.push_str(if *wildcard {
                ",\"wildcard\":true"
            } else {
                ",\"wildcard\":false"
            });
            if let Some(port) = port {
                out.push_str(",\"port\":");
                jstr(port, out);
            }
            if let Some(path) = path {
                out.push_str(",\"path\":");
                jstr(path, out);
            }
            out.push('}');
        }
    }
}

fn sources(list: &[SourceExpression], out: &mut String) {
    out.push('[');
    for (i, s) in list.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        source(s, out);
    }
    out.push(']');
}

pub(crate) fn engine_plan(p: &EnginePlan) -> String {
    let mut out = String::from("{\"selfOrigin\":");
    jstr(&p.self_origin, &mut out);
    out.push_str(",\"pageScheme\":");
    jstr(&format!("{}:", p.page_scheme), &mut out);
    out.push_str(",\"enforced\":");
    str_list(&p.enforced, &mut out);
    out.push_str(",\"unsupported\":");
    str_list(&p.unsupported, &mut out);
    out.push_str(",\"sources\":{");
    for (i, (name, list)) in p.sources.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        jstr(name, &mut out);
        out.push(':');
        sources(list, &mut out);
    }
    out.push_str("},\"defaultSrc\":");
    match &p.default_src {
        None => out.push_str("null"),
        Some(list) => sources(list, &mut out),
    }
    out.push('}');
    out
}

pub(crate) fn rules_data(d: &RulesData) -> String {
    let mut out = String::from("{");
    let mut first = true;
    if !d.block.is_empty() {
        comma(&mut out, &mut first);
        out.push_str("\"block\":[");
        for (i, e) in d.block.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"host\":");
            jstr(&e.host, &mut out);
            types_field(&e.types, &mut out);
            out.push('}');
        }
        out.push(']');
    }
    if !d.allow.is_empty() {
        comma(&mut out, &mut first);
        out.push_str("\"allow\":[");
        for (i, e) in d.allow.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"host\":");
            jstr(&e.host, &mut out);
            types_field(&e.types, &mut out);
            out.push('}');
        }
        out.push(']');
    }
    if !d.rewrite.is_empty() {
        comma(&mut out, &mut first);
        out.push_str("\"rewrite\":[");
        for (i, e) in d.rewrite.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"from\":");
            jstr(&e.from, &mut out);
            out.push_str(",\"to\":");
            jstr(&e.to, &mut out);
            types_field(&e.types, &mut out);
            out.push('}');
        }
        out.push(']');
    }
    if !d.modify.is_empty() {
        comma(&mut out, &mut first);
        out.push_str("\"modify\":[");
        for (i, e) in d.modify.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"host\":");
            jstr(&e.host, &mut out);
            out.push_str(",\"headers\":{");
            for (h, (k, v)) in e.headers.iter().enumerate() {
                if h > 0 {
                    out.push(',');
                }
                jstr(k, &mut out);
                out.push(':');
                jstr(v, &mut out);
            }
            out.push('}');
            types_field(&e.types, &mut out);
            out.push('}');
        }
        out.push(']');
    }
    out.push('}');
    out
}

fn mode_str(m: &LocationMode) -> &'static str {
    match m {
        LocationMode::Legacy => "legacy",
        LocationMode::Hybrid => "hybrid",
        LocationMode::Off => "off",
    }
}

fn origin_mode_str(m: &LocationOriginMode) -> &'static str {
    match m {
        LocationOriginMode::Native => "native",
        LocationOriginMode::Virtual => "virtual",
    }
}

fn eval_mode_str(m: &EvalShimMode) -> &'static str {
    match m {
        EvalShimMode::On => "on",
        EvalShimMode::Off => "off",
    }
}

fn site_rule(rule: &SiteRule, out: &mut String) {
    out.push('{');
    let mut first = true;
    if let Some(lr) = &rule.location_rewrite {
        comma(out, &mut first);
        out.push_str("\"locationRewrite\":{\"mode\":");
        jstr(mode_str(&lr.mode), out);
        out.push_str(&format!(",\"maxBytes\":{}}}", lr.max_bytes));
    }
    if let Some(lo) = &rule.location_origin {
        comma(out, &mut first);
        out.push_str("\"locationOrigin\":");
        jstr(origin_mode_str(lo), out);
    }
    if let Some(es) = &rule.eval_shim {
        comma(out, &mut first);
        out.push_str("\"evalShim\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.eval_shim_renamer {
        comma(out, &mut first);
        out.push_str("\"evalShimRenamer\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.eval_shim_proxy {
        comma(out, &mut first);
        out.push_str("\"evalShimProxy\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.eval_rewrite {
        comma(out, &mut first);
        out.push_str("\"evalRewrite\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(mo) = &rule.import_meta_origin {
        comma(out, &mut first);
        out.push_str("\"importMetaOrigin\":");
        jstr(origin_mode_str(mo), out);
    }
    if let Some(es) = &rule.perf_stack {
        comma(out, &mut first);
        out.push_str("\"perfStack\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.literal_split {
        comma(out, &mut first);
        out.push_str("\"literalSplit\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.literal_unescape {
        comma(out, &mut first);
        out.push_str("\"literalUnescape\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.antiframe_computed {
        comma(out, &mut first);
        out.push_str("\"antiframeComputed\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.literal_rewrite {
        comma(out, &mut first);
        out.push_str("\"literalRewrite\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.raw_frame {
        comma(out, &mut first);
        out.push_str("\"rawFrame\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(es) = &rule.rewrite_challenge {
        comma(out, &mut first);
        out.push_str("\"rewriteChallenge\":");
        jstr(eval_mode_str(es), out);
    }
    if let Some(v) = &rule.inject {
        comma(out, &mut first);
        out.push_str("\"inject\":");
        str_list(v, out);
    }
    if let Some(v) = &rule.block {
        comma(out, &mut first);
        out.push_str("\"block\":");
        str_list(v, out);
    }
    if let Some(v) = &rule.plugins {
        comma(out, &mut first);
        out.push_str("\"plugins\":");
        str_list(v, out);
    }
    if let Some(v) = &rule.fingerprint {
        comma(out, &mut first);
        out.push_str("\"fingerprint\":");
        kdl_data(v, out);
    }
    out.push('}');
}

pub(crate) fn site_rules(rules: &SiteRules) -> String {
    let mut out = String::from("{");
    for (i, (host, rule)) in rules.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        jstr(host, &mut out);
        out.push(':');
        site_rule(rule, &mut out);
    }
    out.push('}');
    out
}

fn kdl_data(d: &KdlData, out: &mut String) {
    match d {
        KdlData::Null => out.push_str("null"),
        KdlData::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        KdlData::Num(n) => out.push_str(&num(*n)),
        KdlData::Str(s) => jstr(s, out),
        KdlData::List(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                kdl_data(item, out);
            }
            out.push(']');
        }
        KdlData::Map(entries) => {
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                jstr(k, out);
                out.push(':');
                kdl_data(v, out);
            }
            out.push('}');
        }
    }
}

#[derive(Debug)]
pub(crate) enum JVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(Vec<(String, JVal)>),
}

impl JVal {
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            JVal::Str(s) => Some(s),
            _ => None,
        }
    }
    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            JVal::Bool(b) => Some(*b),
            _ => None,
        }
    }
    pub(crate) fn as_i64(&self) -> Option<i64> {
        match self {
            JVal::Num(n) if n.is_finite() => Some(*n as i64),
            _ => None,
        }
    }
    pub(crate) fn as_array(&self) -> Option<&[JVal]> {
        match self {
            JVal::Arr(a) => Some(a),
            _ => None,
        }
    }
    pub(crate) fn get(&self, k: &str) -> Option<&JVal> {
        match self {
            JVal::Obj(entries) => entries.iter().rev().find(|(ek, _)| ek == k).map(|(_, v)| v),
            _ => None,
        }
    }
}

pub(crate) fn parse_json(src: &str) -> Option<JVal> {
    struct P<'a> {
        b: &'a [u8],
        i: usize,
    }
    impl<'a> P<'a> {
        fn ws(&mut self) {
            while self.i < self.b.len() && matches!(self.b[self.i], b' ' | b'\t' | b'\n' | b'\r') {
                self.i += 1;
            }
        }
        fn val(&mut self) -> Option<JVal> {
            self.ws();
            let c = *self.b.get(self.i)?;
            match c {
                b'n' => {
                    if self.b.get(self.i..self.i + 4) == Some(b"null") {
                        self.i += 4;
                        Some(JVal::Null)
                    } else {
                        None
                    }
                }
                b't' => {
                    if self.b.get(self.i..self.i + 4) == Some(b"true") {
                        self.i += 4;
                        Some(JVal::Bool(true))
                    } else {
                        None
                    }
                }
                b'f' => {
                    if self.b.get(self.i..self.i + 5) == Some(b"false") {
                        self.i += 5;
                        Some(JVal::Bool(false))
                    } else {
                        None
                    }
                }
                b'"' => self.str_val().map(JVal::Str),
                b'[' => self.arr(),
                b'{' => self.obj(),
                b'-' | b'0'..=b'9' => self.num(),
                _ => None,
            }
        }
        fn hex4(&mut self) -> Option<u16> {
            let s = std::str::from_utf8(self.b.get(self.i..self.i + 4)?).ok()?;
            let v = u16::from_str_radix(s, 16).ok()?;
            self.i += 4;
            Some(v)
        }
        fn str_val(&mut self) -> Option<String> {
            self.i += 1;
            let mut out = String::new();
            let mut chunk_start = self.i;
            while self.i < self.b.len() {
                match self.b[self.i] {
                    b'"' => {
                        out.push_str(std::str::from_utf8(&self.b[chunk_start..self.i]).ok()?);
                        self.i += 1;
                        return Some(out);
                    }
                    b'\\' => {
                        out.push_str(std::str::from_utf8(&self.b[chunk_start..self.i]).ok()?);
                        self.i += 1;
                        let esc = *self.b.get(self.i)?;
                        self.i += 1;
                        match esc {
                            b'"' => out.push('"'),
                            b'\\' => out.push('\\'),
                            b'/' => out.push('/'),
                            b'b' => out.push('\u{8}'),
                            b'f' => out.push('\u{c}'),
                            b'n' => out.push('\n'),
                            b'r' => out.push('\r'),
                            b't' => out.push('\t'),
                            b'u' => {
                                let u1 = self.hex4()?;
                                if (0xD800..=0xDBFF).contains(&u1)
                                    && self.b.get(self.i..self.i + 2) == Some(b"\\u")
                                {
                                    self.i += 2;
                                    let u2 = self.hex4()?;
                                    if !(0xDC00..=0xDFFF).contains(&u2) {
                                        return None;
                                    }
                                    let cp = 0x10000
                                        + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                                    out.push(char::from_u32(cp)?);
                                } else {
                                    out.push(char::from_u32(u1 as u32)?);
                                }
                            }
                            _ => return None,
                        }
                        chunk_start = self.i;
                    }
                    b if b < 0x20 => return None,
                    _ => self.i += 1,
                }
            }
            None
        }
        fn num(&mut self) -> Option<JVal> {
            let start = self.i;
            if self.b.get(self.i) == Some(&b'-') {
                self.i += 1;
            }
            while self.i < self.b.len()
                && matches!(
                    self.b[self.i],
                    b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-'
                )
            {
                self.i += 1;
            }
            let s = std::str::from_utf8(&self.b[start..self.i]).ok()?;
            s.parse::<f64>().ok().map(JVal::Num)
        }
        fn arr(&mut self) -> Option<JVal> {
            self.i += 1;
            self.ws();
            let mut out = Vec::new();
            if self.b.get(self.i) == Some(&b']') {
                self.i += 1;
                return Some(JVal::Arr(out));
            }
            loop {
                out.push(self.val()?);
                self.ws();
                match self.b.get(self.i) {
                    Some(&b',') => self.i += 1,
                    Some(&b']') => {
                        self.i += 1;
                        return Some(JVal::Arr(out));
                    }
                    _ => return None,
                }
            }
        }
        fn obj(&mut self) -> Option<JVal> {
            self.i += 1;
            self.ws();
            let mut out = Vec::new();
            if self.b.get(self.i) == Some(&b'}') {
                self.i += 1;
                return Some(JVal::Obj(out));
            }
            loop {
                self.ws();
                if self.b.get(self.i) != Some(&b'"') {
                    return None;
                }
                let k = self.str_val()?;
                self.ws();
                if self.b.get(self.i) != Some(&b':') {
                    return None;
                }
                self.i += 1;
                let v = self.val()?;
                out.push((k, v));
                self.ws();
                match self.b.get(self.i) {
                    Some(&b',') => self.i += 1,
                    Some(&b'}') => {
                        self.i += 1;
                        return Some(JVal::Obj(out));
                    }
                    _ => return None,
                }
            }
        }
    }
    let mut p = P {
        b: src.as_bytes(),
        i: 0,
    };
    let v = p.val()?;
    p.ws();
    (p.i == p.b.len()).then_some(v)
}

#[cfg(test)]
mod tests {
    use super::jstr;

    #[test]
    fn escapes_json_specials() {
        let mut out = String::new();
        jstr("a\"b\\c\nd\te\u{1}f\u{e4}g", &mut out);
        assert_eq!(out, "\"a\\\"b\\\\c\\nd\\te\\u0001f\u{e4}g\"");
    }

    #[test]
    fn parse_json_edge_cases() {
        use super::{parse_json, JVal};
        let v = parse_json(
            r#"[{"name":"k","value":"hi \uD83D\uDE00 日本語 \"\\/","expires":1.7e12,"neg":-5,"ok":true,"nil":null}]"#,
        )
        .expect("valid json");
        let arr = v.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(
            arr[0].get("value").unwrap().as_str(),
            Some("hi 😀 日本語 \"\\/")
        );
        assert_eq!(
            arr[0].get("expires").unwrap().as_i64(),
            Some(1_700_000_000_000)
        );
        assert_eq!(arr[0].get("neg").unwrap().as_i64(), Some(-5));
        assert_eq!(arr[0].get("ok").unwrap().as_bool(), Some(true));
        assert!(matches!(arr[0].get("nil"), Some(JVal::Null)));
        assert!(parse_json("{\"a\":1").is_none());
        assert!(parse_json("\"unterminated").is_none());
        assert!(parse_json("123 trailing").is_none());
    }
}
