use super::*;

pub(super) fn route_visible_tail<'a>(cfg: &RewriteConfig, route: &'a str) -> &'a str {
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

pub(super) fn last_path_segment(abs: &str) -> Option<&str> {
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

pub(super) fn classify_open(buf: &str) -> Option<(St, String)> {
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

pub(super) fn script_type_value(tag: &str) -> Option<String> {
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

pub(super) fn script_type_is_js(tag: &str) -> bool {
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

pub(super) fn script_type_is_importmap(tag: &str) -> bool {
    matches!(script_type_value(tag), Some(v) if v == "importmap")
}

pub(super) fn elem_name(tag: &str) -> String {
    let t = tag.strip_prefix('<').unwrap_or(tag);
    let t = t.strip_prefix('/').unwrap_or(t);
    t.chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

pub(super) fn tag_self_closed(raw: &str) -> bool {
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

pub(super) fn is_raw_tag(tag: &str) -> bool {
    // RCDATA/RAWTEXT tags: emit their content verbatim
    matches!(
        tag,
        "script" | "style" | "title" | "textarea" | "iframe" | "noembed" | "xmp"
    )
}

pub(super) fn is_event_attr(attr: &str) -> bool {
    attr.starts_with("on") && attr.len() > 2
}

pub(super) fn starts_ci(b: &[u8], needle: &[u8]) -> bool {
    b.len() >= needle.len() && b[..needle.len()].eq_ignore_ascii_case(needle)
}

pub(super) fn literal_lt_run(buf: &str) -> usize {
    let mut pos = 0;
    while pos < buf.len() && classify_open(&buf[pos..]).is_none() && buf.len() - pos >= 10 {
        pos = buf[pos + 1..].find('<').map_or(buf.len(), |p| pos + 1 + p);
    }
    pos
}

#[derive(Default, Clone, Copy)]
pub(super) struct ScriptScan {
    pub(super) i: usize,
    pub(super) escaped: bool,
    pub(super) double: bool,
}

#[cfg(test)]
pub(super) fn find_script_close(buf: &str) -> Option<(usize, usize)> {
    scan_script_close(buf, ScriptScan::default()).0
}

pub(super) fn scan_script_close(
    buf: &str,
    mut st: ScriptScan,
) -> (Option<(usize, usize)>, ScriptScan) {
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

pub(super) fn find_ci_terminated_from(hay: &str, needle: &str, from: usize) -> Option<usize> {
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

pub(super) fn eat_marker(buf: &mut String, out: &mut String, marker: &str) -> bool {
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

pub(super) fn eat_comment(buf: &mut String, out: &mut String) -> bool {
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

pub(super) struct Attr {
    pub(super) consumed: usize,
    pub(super) lead_ws: String,
    pub(super) name: String,
    pub(super) value: Option<String>,
    pub(super) quote: Option<char>,
}

pub(super) fn next_attr(s: &str, fold_slash: bool) -> Option<Attr> {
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

pub(super) const NAMED_ENTITIES: &[(&str, char)] = &[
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
    ("&sup1;", '\u{b9}'),
    ("&sup2;", '\u{b2}'),
    ("&sup3;", '\u{b3}'),
    ("&sup;", '\u{2283}'),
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

pub(super) const LEGACY_ENTITIES: &[(&str, char)] = &[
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

pub(super) fn decode_numeric(s: &str) -> Option<(char, usize)> {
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

pub(super) fn decode_entities(s: &str) -> String {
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
        if let Some(semi) = tail.as_bytes().iter().take(12).position(|&b| b == b';') {
            let cand = &tail[..=semi];
            if let Ok(idx) = NAMED_ENTITIES.binary_search_by_key(&cand, |(e, _)| *e) {
                out.push(NAMED_ENTITIES[idx].1);
                consumed = Some(cand.len());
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

pub(super) fn format_attr(name: &str, value: &str, quote: Option<char>) -> String {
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
mod scan_tests {
    use super::*;

    #[test]
    fn named_entities_sorted_and_utf8_safe() {
        for w in NAMED_ENTITIES.windows(2) {
            assert!(
                w[0].0 < w[1].0,
                "unsorted entities: {} >= {}",
                w[0].0,
                w[1].0
            );
        }
        for &(ent, ch) in NAMED_ENTITIES {
            assert_eq!(decode_entities(ent), ch.to_string(), "failed entity {ent}");
        }
        assert_eq!(decode_entities("a&amp;b&thetasym;c"), "a&b\u{3d1}c");
        // Multi-byte UTF-8 straddling byte index 12 after '&' must never panic.
        let utf8 = "https://example.com/?a=1&q=日本語日本語;z=1";
        assert_eq!(decode_entities(utf8), utf8);
        assert_eq!(
            decode_entities("https://x.test/?a=1&b=😀😀😀😀"),
            "https://x.test/?a=1&b=😀😀😀😀"
        );
    }
}
