mod psl;
mod psl_data;
mod seam;
mod seam_json;

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{json, Map, Value};
use wasm_bindgen::prelude::*;

use zeolite_cookies::profile::{CookieIdentity, MergeRule, Profile};
use zeolite_cookies::url::parse_http_url;
use zeolite_cookies::{Cookie, Reject, SameSite, StoreOutcome};

thread_local! {
    static REGISTRY: RefCell<BTreeMap<String, Profile>> = const { RefCell::new(BTreeMap::new()) };
    static PSL: RefCell<Option<js_sys::Function>> = const { RefCell::new(None) };
}

fn is_public_suffix(domain: &str) -> bool {
    PSL.with(|cell| {
        if let Some(f) = cell.borrow().clone() {
            return match f.call1(&JsValue::NULL, &JsValue::from(domain)) {
                Ok(v) => v.as_bool().unwrap_or(true),
                Err(_) => true,
            };
        }
        psl::is_public_suffix(domain)
    })
}

fn with_ns<R>(ns: &str, init: bool, f: impl FnOnce(&mut Profile) -> R) -> Option<R> {
    REGISTRY.with(|cell| {
        let mut reg = cell.borrow_mut();
        let p = match init {
            true => reg.entry(ns.to_string()).or_default(),
            false => match reg.get_mut(ns) {
                Some(p) => p,
                None => return None,
            },
        };
        Some(f(p))
    })
}

fn same_site_json(s: Option<SameSite>) -> Value {
    match s {
        Some(SameSite::Lax) => json!("lax"),
        Some(SameSite::Strict) => json!("strict"),
        Some(SameSite::None) => json!("none"),
        None => Value::Null,
    }
}

fn cookie_json(c: &Cookie) -> Value {
    json!({
        "name": c.name,
        "value": c.value,
        "domain": c.domain,
        "hostOnly": c.host_only,
        "path": c.path,
        "secure": c.secure,
        "httpOnly": c.http_only,
        "sameSite": same_site_json(c.same_site),
        "expires": c.expires,
        "created": c.created,
    })
}

fn cookie_from_json(v: &Value) -> Option<Cookie> {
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
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => match s.as_str() {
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

/// name so the TS arm can shape its SetCookieResult.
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

fn outcome_json(name: &str, out: &StoreOutcome, evicted: &[Cookie]) -> Value {
    match out {
        StoreOutcome::Stored {
            cookie, replaced, ..
        } => json!({
            "name": name,
            "stored": true,
            "deleted": false,
            "cookie": cookie_json(cookie),
            "replaced": replaced,
            "evicted": evicted.iter().map(cookie_json).collect::<Vec<_>>(),
        }),
        StoreOutcome::Deleted { cookie } => json!({
            "name": name,
            "stored": false,
            "deleted": true,
            "cookie": cookie.as_ref().map(cookie_json),
            "replaced": true,
        }),
        StoreOutcome::Noop => json!({
            "name": name,
            "stored": false,
            "deleted": false,
        }),
        StoreOutcome::Rejected(r) => json!({
            "name": name,
            "stored": false,
            "deleted": false,
            "rejected": reject_str(r),
        }),
    }
}

fn empty_match_json() -> String {
    json!({"matched": [], "purged": []}).to_string()
}

fn empty_counts_json() -> String {
    json!({"jars": 0, "cookies": 0, "conflicts": 0}).to_string()
}

fn profile_entries(p: &Profile) -> Value {
    Value::Array(
        p.buckets()
            .map(|(id, list)| json!([id, list.iter().map(cookie_json).collect::<Vec<_>>(),]))
            .collect::<Vec<_>>(),
    )
}

#[wasm_bindgen(js_name = "setPsl")]
pub fn set_psl(f: js_sys::Function) {
    PSL.with(|cell| *cell.borrow_mut() = Some(f));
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
    let Ok(headers) = serde_json::from_str::<Vec<String>>(headers_json) else {
        return "[]".to_string();
    };
    let now = now as i64;
    with_ns(ns, true, |p| {
        let mut stored_any = false;
        let mut items: Vec<(String, StoreOutcome)> = Vec::with_capacity(headers.len());
        for h in &headers {
            let name = header_name(h);
            let out = p.store(bucket, &origin, h, from_script, now, is_public_suffix);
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
        Value::Array(
            items
                .iter()
                .enumerate()
                .map(|(i, (name, out))| {
                    let ev = if Some(i) == last_stored {
                        evicted.as_slice()
                    } else {
                        &[]
                    };
                    outcome_json(name, out, ev)
                })
                .collect::<Vec<_>>(),
        )
        .to_string()
    })
    .unwrap_or_else(|| "[]".to_string())
}

#[wasm_bindgen(js_name = "matchRequest")]
pub fn match_request_js(ns: &str, request_url: &str, now: f64) -> String {
    let Some(origin) = parse_http_url(request_url) else {
        return empty_match_json();
    };
    with_ns(ns, false, |p| {
        let (matched, purged) = p.match_request(&origin, now as i64);
        json!({
            "matched": matched.iter().map(cookie_json).collect::<Vec<_>>(),
            "purged": purged.iter().map(cookie_json).collect::<Vec<_>>(),
        })
        .to_string()
    })
    .unwrap_or_else(empty_match_json)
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

/// Hot-path alternative to `matchRequest`: avoids serde_json serialization and
/// JS JSON.parse on every fetch. First byte is '1' if any expired cookie was
/// purged (caller should persist), '0' otherwise; remainder is the formatted
/// Cookie header value.
/// `same_site_mode`: 0 = allow all, 1 = cross-site navigation (Lax/None/unset),
/// 2 = cross-site subresource (None only).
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

/// Hot-path alternative to `matchDocument`: returns the formatted
/// `document.cookie` string directly without JSON serialization.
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
        Value::Array(
            p.match_document(&origin, now as i64)
                .iter()
                .map(cookie_json)
                .collect::<Vec<_>>(),
        )
        .to_string()
    })
}

#[wasm_bindgen(js_name = "sweep")]
pub fn sweep_js(ns: &str, now: f64) -> String {
    with_ns(ns, false, |p| {
        Value::Array(
            p.sweep(None, now as i64)
                .iter()
                .map(cookie_json)
                .collect::<Vec<_>>(),
        )
        .to_string()
    })
    .unwrap_or_else(|| "[]".to_string())
}

#[wasm_bindgen(js_name = "removeIdentities")]
pub fn remove_identities_js(ns: &str, ids_json: &str) -> usize {
    let Ok(arr) = serde_json::from_str::<Vec<Value>>(ids_json) else {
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
        profile_entries(p).to_string()
    })
}

#[wasm_bindgen(js_name = "exportAll")]
pub fn export_all_js() -> String {
    REGISTRY.with(|cell| {
        let reg = cell.borrow();
        let mut m = Map::new();
        for (ns, p) in reg.iter() {
            m.insert(ns.clone(), profile_entries(p));
        }
        Value::Object(m).to_string()
    })
}

#[wasm_bindgen(js_name = "replaceNs")]
pub fn replace_ns_js(ns: &str, entries_json: &str) -> usize {
    let Ok(entries) = serde_json::from_str::<Vec<Value>>(entries_json) else {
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
            let cookies: Vec<Cookie> = list.iter().filter_map(cookie_from_json).collect();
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
    let Ok(entries) = serde_json::from_str::<Vec<Value>>(entries_json) else {
        return empty_counts_json();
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
            Some((id, list.iter().filter_map(cookie_from_json).collect()))
        })
        .collect();
    with_ns(ns, true, |p| {
        let (jars, cookies, conflicts) = p.merge(&parsed, rule);
        json!({"jars": jars, "cookies": cookies, "conflicts": conflicts}).to_string()
    })
    .unwrap_or_else(empty_counts_json)
}

#[wasm_bindgen(js_name = "clearNs")]
pub fn clear_ns_js(ns: &str) -> String {
    with_ns(ns, false, |p| {
        let (jars, cookies) = p.clear();
        json!({"jars": jars, "cookies": cookies}).to_string()
    })
    .unwrap_or_else(|| json!({"jars": 0, "cookies": 0}).to_string())
}

#[wasm_bindgen(js_name = "clearBucket")]
pub fn clear_bucket_js(ns: &str, bucket: &str) -> usize {
    with_ns(ns, false, |p| p.clear_bucket(bucket)).unwrap_or(0)
}

#[wasm_bindgen(js_name = "clearScoped")]
pub fn clear_scoped_js(ns: &str, host: &str) -> String {
    with_ns(ns, false, |p| {
        let (jars, cookies) = p.clear_scoped(host);
        json!({"jars": jars, "cookies": cookies}).to_string()
    })
    .unwrap_or_else(|| json!({"jars": 0, "cookies": 0}).to_string())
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
