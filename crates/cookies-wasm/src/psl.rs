use std::collections::HashSet;
use std::sync::OnceLock;

use crate::psl_data::{PSL_ICANN, PSL_ICANN_EXC, PSL_PRIVATE, PSL_PRIVATE_EXC};

struct PslTables {
    icann_rules: HashSet<String>,
    priv_rules: HashSet<String>,
    icann_exc: HashSet<String>,
    priv_exc: HashSet<String>,
}

static TABLES: OnceLock<PslTables> = OnceLock::new();

fn build_domain(rev_labels: &[&str]) -> String {
    if rev_labels.len() == 1 {
        return rev_labels[0].to_string();
    }
    let mut out = String::new();
    for (idx, lbl) in rev_labels.iter().rev().enumerate() {
        if idx > 0 {
            out.push('.');
        }
        out.push_str(lbl);
    }
    out
}

fn decode_tree(src: &str, out: &mut HashSet<String>) {
    if src.is_empty() {
        return;
    }
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut stack: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < n {
        let start = i;
        while i < n && !matches!(bytes[i], b',' | b'(' | b')' | b'+') {
            i += 1;
        }
        let label = &src[start..i];
        let ch = if i < n { bytes[i] } else { 0 };
        if ch == b'+' {
            stack.push(label);
            out.insert(build_domain(&stack));
            i += 1;
            if i < n && bytes[i] == b'(' {
                i += 1;
            } else {
                stack.pop();
            }
        } else if ch == b'(' {
            stack.push(label);
            i += 1;
        } else {
            if !label.is_empty() {
                stack.push(label);
                out.insert(build_domain(&stack));
                stack.pop();
            }
            if ch == b',' {
                i += 1;
            } else if ch == b')' {
                while i < n && bytes[i] == b')' {
                    stack.pop();
                    i += 1;
                }
                if i < n && bytes[i] == b',' {
                    i += 1;
                }
            }
        }
    }
}

fn tables() -> &'static PslTables {
    TABLES.get_or_init(|| {
        let mut icann_rules = HashSet::with_capacity(8192);
        let mut priv_rules = HashSet::with_capacity(4096);
        let mut icann_exc = HashSet::with_capacity(64);
        let mut priv_exc = HashSet::with_capacity(64);
        decode_tree(PSL_ICANN, &mut icann_rules);
        decode_tree(PSL_PRIVATE, &mut priv_rules);
        decode_tree(PSL_ICANN_EXC, &mut icann_exc);
        decode_tree(PSL_PRIVATE_EXC, &mut priv_exc);
        PslTables {
            icann_rules,
            priv_rules,
            icann_exc,
            priv_exc,
        }
    })
}

fn is_ip_literal(h: &str) -> bool {
    if h.contains(':') {
        return true;
    }
    let mut dots = 0u32;
    let mut seg = 0u32;
    let mut seg_len = 0u32;
    for b in h.bytes() {
        if b == b'.' {
            if seg_len == 0 || seg > 255 {
                return false;
            }
            dots += 1;
            seg = 0;
            seg_len = 0;
        } else if b.is_ascii_digit() {
            seg = seg * 10 + (b - b'0') as u32;
            seg_len += 1;
        } else {
            return false;
        }
    }
    dots == 3 && seg_len > 0 && seg <= 255
}

fn normalize_host(input: &str) -> Option<String> {
    let mut h = input.trim();
    if h.is_empty() {
        return None;
    }
    if let Some(pos) = h.find("://") {
        let rest = &h[pos + 3..];
        let auth = rest.split(['/', '?', '#']).next().unwrap_or("");
        let host_port = auth.rsplit('@').next().unwrap_or("");
        if host_port.starts_with('[') {
            return None;
        }
        h = host_port.split(':').next().unwrap_or("");
    } else {
        if let Some(slash) = h.find('/') {
            h = &h[..slash];
        }
        if let Some(q) = h.find('?') {
            h = &h[..q];
        }
        if let Some(hash) = h.find('#') {
            h = &h[..hash];
        }
        if h.starts_with('[') {
            return None;
        }
        if let Some(colon) = h.find(':') {
            h = &h[..colon];
        }
    }
    if let Some(stripped) = h.strip_suffix('.') {
        h = stripped;
    }
    if h.is_empty() || h.starts_with('.') || h.contains("..") {
        return None;
    }
    let lower = h.to_lowercase();
    if is_ip_literal(&lower) {
        return None;
    }
    Some(lower)
}

fn lookup_suffix(host: &str, allow_private: bool) -> Option<String> {
    let t = tables();
    let labels: Vec<&str> = host.split('.').collect();
    let n = labels.len();
    let mut best_labels = 0usize;
    let mut is_exc = false;

    for i in 0..n {
        let cand = if i == 0 {
            host.to_string()
        } else {
            labels[i..].join(".")
        };
        let count = n - i;
        if t.icann_exc.contains(&cand) || (allow_private && t.priv_exc.contains(&cand)) {
            best_labels = count - 1;
            is_exc = true;
            break;
        }
        if t.icann_rules.contains(&cand) || (allow_private && t.priv_rules.contains(&cand)) {
            if count > best_labels {
                best_labels = count;
            }
            break;
        }
        if count > 1 {
            let wild = format!("*.{}", labels[i + 1..].join("."));
            if t.icann_rules.contains(&wild) || (allow_private && t.priv_rules.contains(&wild)) {
                if count > best_labels {
                    best_labels = count;
                }
                break;
            }
        }
    }

    if !is_exc && best_labels == 0 {
        best_labels = 1;
    }
    if best_labels == 0 {
        return None;
    }
    Some(labels[n - best_labels..].join("."))
}

pub fn get_public_suffix(input: &str, allow_private: bool) -> Option<String> {
    let host = normalize_host(input)?;
    lookup_suffix(&host, allow_private)
}

pub fn get_domain(input: &str, allow_private: bool) -> Option<String> {
    let host = normalize_host(input)?;
    let suffix = lookup_suffix(&host, allow_private)?;
    if host == suffix {
        return None;
    }
    let prefix = host.strip_suffix(&format!(".{suffix}"))?;
    let reg_label = match prefix.rfind('.') {
        Some(idx) => &prefix[idx + 1..],
        None => prefix,
    };
    if reg_label.is_empty() {
        return None;
    }
    Some(format!("{reg_label}.{suffix}"))
}

pub fn is_public_suffix(domain: &str) -> bool {
    if !domain.contains('.') {
        return false;
    }
    get_public_suffix(domain, true).as_deref() == Some(domain)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icann_and_private_suffixes() {
        assert_eq!(
            get_public_suffix("example.com", false).as_deref(),
            Some("com")
        );
        assert_eq!(
            get_domain("sub.example.co.uk", false).as_deref(),
            Some("example.co.uk")
        );
        assert_eq!(
            get_public_suffix("foo.github.io", false).as_deref(),
            Some("io")
        );
        assert_eq!(
            get_public_suffix("foo.github.io", true).as_deref(),
            Some("github.io")
        );
        assert_eq!(
            get_domain("foo.github.io", true).as_deref(),
            Some("foo.github.io")
        );
        assert_eq!(get_domain("github.io", true), None);
        assert!(is_public_suffix("co.uk"));
        assert!(is_public_suffix("github.io"));
        assert!(!is_public_suffix("example.com"));
        assert!(!is_public_suffix("localhost"));
    }

    #[test]
    fn wildcards_exceptions_and_ips() {
        assert_eq!(get_public_suffix("www.ck", false).as_deref(), Some("ck"));
        assert_eq!(get_public_suffix("a.b.ck", false).as_deref(), Some("b.ck"));
        assert_eq!(
            get_domain("city.kawasaki.jp", false).as_deref(),
            Some("city.kawasaki.jp")
        );
        assert_eq!(get_public_suffix("127.0.0.1", false), None);
        assert_eq!(
            get_domain("https://Sub.Example.Co.UK:8443/path?a=1", false).as_deref(),
            Some("example.co.uk")
        );
    }
}
