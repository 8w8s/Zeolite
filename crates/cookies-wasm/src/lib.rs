mod seam;
mod seam_json;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fmt::Write as _;

use wasm_bindgen::prelude::*;

use seam_json::{jstr, parse_json, JVal};
use zeolite_cookies::profile::{CookieIdentity, MergeRule, Profile};
use zeolite_cookies::psl;
use zeolite_cookies::url::parse_http_url;
use zeolite_cookies::{Cookie, Reject, SameSite, StoreOutcome};

thread_local! {
    static REGISTRY: RefCell<BTreeMap<String, Profile>> = const { RefCell::new(BTreeMap::new()) };
}

fn with_ns<R>(ns: &str, init: bool, f: impl FnOnce(&mut Profile) -> R) -> Option<R> {
    REGISTRY.with(|cell| {
        let mut reg = cell.borrow_mut();
        let p = match init {
            true => reg.entry(ns.to_string()).or_default(),
            false => reg.get_mut(ns)?,
        };
        Some(f(p))
    })
}

fn write_cookie(c: &Cookie, out: &mut String) {
    out.push_str("{\"name\":");
    jstr(&c.name, out);
    out.push_str(",\"value\":");
    jstr(&c.value, out);
    out.push_str(",\"domain\":");
    jstr(&c.domain, out);
    out.push_str(",\"hostOnly\":");
    out.push_str(if c.host_only { "true" } else { "false" });
    out.push_str(",\"path\":");
    jstr(&c.path, out);
    out.push_str(",\"secure\":");
    out.push_str(if c.secure { "true" } else { "false" });
    out.push_str(",\"httpOnly\":");
    out.push_str(if c.http_only { "true" } else { "false" });
    out.push_str(",\"sameSite\":");
    match c.same_site {
        Some(SameSite::Lax) => out.push_str("\"lax\""),
        Some(SameSite::Strict) => out.push_str("\"strict\""),
        Some(SameSite::None) => out.push_str("\"none\""),
        None => out.push_str("null"),
    }
    let _ = write!(
        out,
        ",\"expires\":{},\"created\":{}}}",
        c.expires, c.created
    );
}

fn write_cookie_list(list: &[Cookie], out: &mut String) {
    out.push('[');
    for (i, c) in list.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_cookie(c, out);
    }
    out.push(']');
}

fn cookie_from_jval(v: &JVal) -> Option<Cookie> {
    let name = v.get("name")?.as_str()?;
    let value = v.get("value")?.as_str()?;
    let domain = v.get("domain")?.as_str()?;
    let host_only = v.get("hostOnly")?.as_bool()?;
    let path = v.get("path")?.as_str()?;
    let secure = v.get("secure")?.as_bool()?;
    let http_only = v.get("httpOnly")?.as_bool()?;
    let expires = v.get("expires")?.as_i64()?;
    let created = v.get("created")?.as_i64()?;
    let same_site = match v.get("sameSite") {
        None | Some(JVal::Null) => None,
        Some(JVal::Str(s)) => match s.as_str() {
            "lax" => Some(SameSite::Lax),
            "strict" => Some(SameSite::Strict),
            "none" | "no_restriction" => Some(SameSite::None),
            _ => None,
        },
        _ => return None,
    };

    if has_control_char(name)
        || has_control_char(value)
        || has_control_char(domain)
        || has_control_char(path)
    {
        return None;
    }
    Some(Cookie {
        name: name.to_string(),
        value: value.to_string(),
        domain: domain.to_string(),
        host_only,
        path: path.to_string(),
        secure,
        http_only,
        same_site,
        expires,
        created,
    })
}

fn has_control_char(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

fn header_name(header: &str) -> String {
    let first = header.split(';').next().unwrap_or("");
    let pair = first.trim();
    let Some(eq) = pair.find('=') else {
        return String::new();
    };
    let name = pair[..eq].trim();
    if name.is_empty() || has_control_char(name) {
        return String::new();
    }
    name.to_string()
}

fn reject_str(r: &Reject) -> &'static str {
    match r {
        Reject::Malformed => "malformed",
        Reject::ControlCharacter => "control character",
        Reject::SameSiteNoneWithoutSecure => "samesite none without secure",
        Reject::SecureFromInsecureOrigin => "secure from insecure origin",
        Reject::Domain => "domain",
        Reject::PrefixRequiresSecure => "prefix requires secure",
        Reject::HostPrefixRequiresRoot => "__Host- requires host-only and path /",
        Reject::Size => "size",
        Reject::HttpOnlyScriptWrite => "httponly",
        Reject::SecureShadow => "secure shadow",
    }
}

fn write_outcome(name: &str, out_val: &StoreOutcome, evicted: &[Cookie], out: &mut String) {
    out.push_str("{\"name\":");
    jstr(name, out);
    match out_val {
        StoreOutcome::Stored {
            cookie, replaced, ..
        } => {
            out.push_str(",\"stored\":true,\"deleted\":false,\"cookie\":");
            write_cookie(cookie, out);
            out.push_str(",\"replaced\":");
            out.push_str(if *replaced { "true" } else { "false" });
            out.push_str(",\"evicted\":");
            write_cookie_list(evicted, out);
            out.push('}');
        }
        StoreOutcome::Deleted { cookie } => {
            out.push_str(",\"stored\":false,\"deleted\":true,\"cookie\":");
            match cookie {
                Some(c) => write_cookie(c, out),
                None => out.push_str("null"),
            }
            out.push_str(",\"replaced\":true}");
        }
        StoreOutcome::Noop => {
            out.push_str(",\"stored\":false,\"deleted\":false}");
        }
        StoreOutcome::Rejected(r) => {
            out.push_str(",\"stored\":false,\"deleted\":false,\"rejected\":");
            jstr(reject_str(r), out);
            out.push('}');
        }
    }
}

fn write_profile_entries(p: &Profile, out: &mut String) {
    out.push('[');
    let mut first = true;
    for (id, list) in p.buckets() {
        if !first {
            out.push(',');
        }
        first = false;
        out.push('[');
        jstr(id, out);
        out.push(',');
        write_cookie_list(list, out);
        out.push(']');
    }
    out.push(']');
}

#[wasm_bindgen(js_name = "getPublicSuffix")]
pub fn get_public_suffix_js(input: &str, allow_private: bool) -> Option<String> {
    psl::get_public_suffix(input, allow_private)
}

#[wasm_bindgen(js_name = "getDomain")]
pub fn get_domain_js(input: &str, allow_private: bool) -> Option<String> {
    psl::get_domain(input, allow_private)
}

#[wasm_bindgen(js_name = "storeBatch")]
pub fn store_batch(
    ns: &str,
    bucket: &str,
    origin_url: &str,
    headers_json: &str,
    from_script: bool,
    now: f64,
) -> String {
    let Some(origin) = parse_http_url(origin_url) else {
        return "[]".to_string();
    };
    let Some(JVal::Arr(raw_headers)) = parse_json(headers_json) else {
        return "[]".to_string();
    };
    let mut headers: Vec<String> = Vec::with_capacity(raw_headers.len());
    for item in raw_headers {
        let Some(s) = item.as_str() else {
            return "[]".to_string();
        };
        headers.push(s.to_string());
    }
    let now = now as i64;
    with_ns(ns, true, |p| {
        let mut stored_any = false;
        let mut items: Vec<(String, StoreOutcome)> = Vec::with_capacity(headers.len());
        for h in &headers {
            let name = header_name(h);
            let out = p.store(bucket, &origin, h, from_script, now, psl::is_public_suffix);
            if matches!(&out, StoreOutcome::Stored { .. }) {
                stored_any = true;
            }
            items.push((name, out));
        }
        let evicted = if stored_any {
            p.sweep(None, now)
        } else {
            Vec::new()
        };
        let last_stored = items
            .iter()
            .rposition(|(_, o)| matches!(o, StoreOutcome::Stored { .. }));
        let mut out = String::with_capacity(items.len() * 128 + 2);
        out.push('[');
        for (i, (name, item)) in items.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let ev = if Some(i) == last_stored {
                evicted.as_slice()
            } else {
                &[]
            };
            write_outcome(name, item, ev, &mut out);
        }
        out.push(']');
        out
    })
    .unwrap_or_else(|| "[]".to_string())
}

#[wasm_bindgen(js_name = "matchRequest")]
pub fn match_request_js(ns: &str, request_url: &str, now: f64) -> String {
    let Some(origin) = parse_http_url(request_url) else {
        return "{\"matched\":[],\"purged\":[]}".to_string();
    };
    with_ns(ns, false, |p| {
        let (matched, purged) = p.match_request(&origin, now as i64);
        let mut out = String::with_capacity((matched.len() + purged.len()) * 128 + 32);
        out.push_str("{\"matched\":");
        write_cookie_list(&matched, &mut out);
        out.push_str(",\"purged\":");
        write_cookie_list(&purged, &mut out);
        out.push('}');
        out
    })
    .unwrap_or_else(|| "{\"matched\":[],\"purged\":[]}".to_string())
}

fn format_cookie_pairs(cookies: &[Cookie], same_site_mode: u8, out: &mut String) {
    let mut first = true;
    for c in cookies {
        let allowed = match same_site_mode {
            0 => true,
            1 => !matches!(c.same_site, Some(SameSite::Strict)),
            _ => matches!(c.same_site, Some(SameSite::None)),
        };
        if !allowed {
            continue;
        }
        if !first {
            out.push_str("; ");
        }
        first = false;
        out.push_str(&c.name);
        out.push('=');
        out.push_str(&c.value);
    }
}

#[wasm_bindgen(js_name = "matchRequestHeader")]
pub fn match_request_header_js(
    ns: &str,
    request_url: &str,
    now: f64,
    same_site_mode: u8,
) -> String {
    let Some(origin) = parse_http_url(request_url) else {
        return "0".to_string();
    };
    with_ns(ns, false, |p| {
        let (matched, purged) = p.match_request(&origin, now as i64);
        let mut out = String::with_capacity(1 + matched.len() * 32);
        out.push(if purged.is_empty() { '0' } else { '1' });
        format_cookie_pairs(&matched, same_site_mode, &mut out);
        out
    })
    .unwrap_or_else(|| "0".to_string())
}

#[wasm_bindgen(js_name = "matchDocumentHeader")]
pub fn match_document_header_js(ns: &str, page_url: &str, now: f64) -> String {
    let Some(origin) = parse_http_url(page_url) else {
        return String::new();
    };
    REGISTRY.with(|cell| {
        let reg = cell.borrow();
        let Some(p) = reg.get(ns) else {
            return String::new();
        };
        let matched = p.match_document(&origin, now as i64);
        let mut out = String::with_capacity(matched.len() * 32);
        format_cookie_pairs(&matched, 0, &mut out);
        out
    })
}

#[wasm_bindgen(js_name = "matchDocument")]
pub fn match_document_js(ns: &str, page_url: &str, now: f64) -> String {
    let Some(origin) = parse_http_url(page_url) else {
        return "[]".to_string();
    };
    REGISTRY.with(|cell| {
        let reg = cell.borrow();
        let Some(p) = reg.get(ns) else {
            return "[]".to_string();
        };
        let matched = p.match_document(&origin, now as i64);
        let mut out = String::with_capacity(matched.len() * 128 + 2);
        write_cookie_list(&matched, &mut out);
        out
    })
}

#[wasm_bindgen(js_name = "sweep")]
pub fn sweep_js(ns: &str, now: f64) -> String {
    with_ns(ns, false, |p| {
        let evicted = p.sweep(None, now as i64);
        let mut out = String::with_capacity(evicted.len() * 128 + 2);
        write_cookie_list(&evicted, &mut out);
        out
    })
    .unwrap_or_else(|| "[]".to_string())
}

#[wasm_bindgen(js_name = "removeIdentities")]
pub fn remove_identities_js(ns: &str, ids_json: &str) -> usize {
    let Some(JVal::Arr(arr)) = parse_json(ids_json) else {
        return 0;
    };
    let ids: Vec<CookieIdentity> = arr
        .iter()
        .filter_map(|v| {
            Some(CookieIdentity {
                name: v.get("name")?.as_str()?.to_string(),
                domain: v.get("domain")?.as_str()?.to_string(),
                host_only: v.get("hostOnly")?.as_bool()?,
                path: v.get("path")?.as_str()?.to_string(),
            })
        })
        .collect();
    with_ns(ns, false, |p| p.remove_identities(&ids)).unwrap_or(0)
}

#[wasm_bindgen(js_name = "exportNs")]
pub fn export_ns_js(ns: &str) -> String {
    REGISTRY.with(|cell| {
        let reg = cell.borrow();
        let Some(p) = reg.get(ns) else {
            return "[]".to_string();
        };
        let mut out = String::new();
        write_profile_entries(p, &mut out);
        out
    })
}

#[wasm_bindgen(js_name = "exportAll")]
pub fn export_all_js() -> String {
    REGISTRY.with(|cell| {
        let reg = cell.borrow();
        let mut out = String::from("{");
        let mut first = true;
        for (ns, p) in reg.iter() {
            if !first {
                out.push(',');
            }
            first = false;
            jstr(ns, &mut out);
            out.push(':');
            write_profile_entries(p, &mut out);
        }
        out.push('}');
        out
    })
}

#[wasm_bindgen(js_name = "replaceNs")]
pub fn replace_ns_js(ns: &str, entries_json: &str) -> usize {
    let Some(JVal::Arr(entries)) = parse_json(entries_json) else {
        return 0;
    };
    with_ns(ns, true, |p| {
        p.clear();
        for e in &entries {
            let Some(pair) = e.as_array() else { continue };
            if pair.len() != 2 {
                continue;
            }
            let Some(id) = pair[0].as_str() else { continue };
            let Some(list) = pair[1].as_array() else {
                continue;
            };
            let cookies: Vec<Cookie> = list.iter().filter_map(cookie_from_jval).collect();
            p.set_bucket(id, cookies);
        }
        p.buckets().map(|(_, list)| list.len()).sum()
    })
    .unwrap_or(0)
}

#[wasm_bindgen(js_name = "mergeNs")]
pub fn merge_ns_js(ns: &str, entries_json: &str, rule: &str) -> String {
    let rule = match rule {
        "keep-newest" => MergeRule::KeepNewest,
        "keep-existing" => MergeRule::KeepExisting,
        _ => MergeRule::ImportWins,
    };
    let Some(JVal::Arr(entries)) = parse_json(entries_json) else {
        return "{\"jars\":0,\"cookies\":0,\"conflicts\":0}".to_string();
    };
    let parsed: Vec<(String, Vec<Cookie>)> = entries
        .iter()
        .filter_map(|e| {
            let pair = e.as_array()?;
            if pair.len() != 2 {
                return None;
            }
            let id = pair[0].as_str()?.to_string();
            let list = pair[1].as_array()?;
            Some((id, list.iter().filter_map(cookie_from_jval).collect()))
        })
        .collect();
    with_ns(ns, true, |p| {
        let (jars, cookies, conflicts) = p.merge(&parsed, rule);
        format!("{{\"jars\":{jars},\"cookies\":{cookies},\"conflicts\":{conflicts}}}")
    })
    .unwrap_or_else(|| "{\"jars\":0,\"cookies\":0,\"conflicts\":0}".to_string())
}

#[wasm_bindgen(js_name = "clearNs")]
pub fn clear_ns_js(ns: &str) -> String {
    with_ns(ns, false, |p| {
        let (jars, cookies) = p.clear();
        format!("{{\"jars\":{jars},\"cookies\":{cookies}}}")
    })
    .unwrap_or_else(|| "{\"jars\":0,\"cookies\":0}".to_string())
}

#[wasm_bindgen(js_name = "clearBucket")]
pub fn clear_bucket_js(ns: &str, bucket: &str) -> usize {
    with_ns(ns, false, |p| p.clear_bucket(bucket)).unwrap_or(0)
}

#[wasm_bindgen(js_name = "clearScoped")]
pub fn clear_scoped_js(ns: &str, host: &str) -> String {
    with_ns(ns, false, |p| {
        let (jars, cookies) = p.clear_scoped(host);
        format!("{{\"jars\":{jars},\"cookies\":{cookies}}}")
    })
    .unwrap_or_else(|| "{\"jars\":0,\"cookies\":0}".to_string())
}

#[wasm_bindgen(js_name = "clearAll")]
pub fn clear_all_js() {
    REGISTRY.with(|cell| cell.borrow_mut().clear());
}

#[wasm_bindgen(js_name = "parseCookieDate")]
pub fn parse_cookie_date_js(s: &str) -> Option<f64> {
    zeolite_cookies::parse_cookie_date(s).map(|ms| ms as f64)
}

#[wasm_bindgen(js_name = "domainMatch")]
pub fn domain_match_js(host: &str, domain: &str) -> bool {
    zeolite_cookies::domain_match(host, domain)
}

#[wasm_bindgen(js_name = "pathMatch")]
pub fn path_match_js(req_path: &str, cookie_path: &str) -> bool {
    zeolite_cookies::path_match(req_path, cookie_path)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod hotpath_tests {
    use super::*;

    #[test]
    fn match_request_and_document_header_skip_json() {
        clear_all_js();
        let headers = serde_json::to_string(&[
            "a=1; Path=/; SameSite=Strict",
            "b=2; Path=/; SameSite=Lax",
            "c=3; Path=/; Secure; SameSite=None",
            "h=4; Path=/; HttpOnly; SameSite=Lax",
        ])
        .unwrap();
        let _ = store_batch("t1", "b1", "https://example.com/", &headers, false, 1000.0);

        let all = match_request_header_js("t1", "https://example.com/", 1000.0, 0);
        assert!(all.starts_with('0'));
        assert!(all.contains("a=1"));
        assert!(all.contains("b=2"));
        assert!(all.contains("c=3"));
        assert!(all.contains("h=4"));

        let nav = match_request_header_js("t1", "https://example.com/", 1000.0, 1);
        assert!(!nav.contains("a=1"));
        assert!(nav.contains("b=2"));
        assert!(nav.contains("c=3"));

        let sub = match_request_header_js("t1", "https://example.com/", 1000.0, 2);
        assert!(!sub.contains("a=1"));
        assert!(!sub.contains("b=2"));
        assert!(sub.contains("c=3"));

        let doc = match_document_header_js("t1", "https://example.com/", 1000.0);
        assert!(doc.contains("a=1"));
        assert!(doc.contains("b=2"));
        assert!(doc.contains("c=3"));
        assert!(!doc.contains("h=4"));
    }
}
