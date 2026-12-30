use crate::psl_data::{PSL_ICANN, PSL_ICANN_EXC, PSL_PRIVATE, PSL_PRIVATE_EXC};
use std::collections::HashMap;
use std::sync::OnceLock;

type TldIndex = HashMap<&'static str, &'static str>;

fn build_tld_index(src: &'static str) -> TldIndex {
    let mut map = HashMap::new();
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    while i < n {
        let entry_start = i;
        while i < n && !matches!(bytes[i], b',' | b'(' | b')' | b'+') {
            i += 1;
        }
        let label = &src[entry_start..i];
        if i < n && bytes[i] == b'+' {
            i += 1;
        }
        if i < n && bytes[i] == b'(' {
            let mut parens = 1usize;
            i += 1;
            while i < n && parens > 0 {
                if bytes[i] == b'(' {
                    parens += 1;
                } else if bytes[i] == b')' {
                    parens -= 1;
                }
                i += 1;
            }
        }
        let entry_end = i;
        if !label.is_empty() {
            map.insert(label, &src[entry_start..entry_end]);
        }
        if i < n && bytes[i] == b',' {
            i += 1;
        }
    }
    map
}

fn indexed_tree_contains(
    cache: &OnceLock<TldIndex>,
    src: &'static str,
    labels: &[&str],
    wildcard_leaf: bool,
) -> bool {
    let Some(&tld) = labels.last() else {
        return false;
    };
    let index = cache.get_or_init(|| build_tld_index(src));
    let Some(&slice) = index.get(tld) else {
        return false;
    };
    tree_contains(slice, labels, wildcard_leaf)
}

static IDX_ICANN: OnceLock<TldIndex> = OnceLock::new();
static IDX_PRIVATE: OnceLock<TldIndex> = OnceLock::new();
static IDX_ICANN_EXC: OnceLock<TldIndex> = OnceLock::new();
static IDX_PRIVATE_EXC: OnceLock<TldIndex> = OnceLock::new();

fn tree_contains(src: &str, labels: &[&str], wildcard_leaf: bool) -> bool {
    let total = labels.len() + usize::from(wildcard_leaf);
    if src.is_empty() || total == 0 {
        return false;
    }
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut depth = 0;

    while i < n {
        let target = if depth < labels.len() {
            labels[labels.len() - 1 - depth]
        } else {
            "*"
        };
        let start = i;
        while i < n && !matches!(bytes[i], b',' | b'(' | b')' | b'+') {
            i += 1;
        }
        let label = &src[start..i];
        let ch = if i < n { bytes[i] } else { 0 };

        let mut is_terminal = false;
        let mut has_children = false;
        if ch == b'+' {
            is_terminal = true;
            i += 1;
            if i < n && bytes[i] == b'(' {
                has_children = true;
                i += 1;
            }
        } else if ch == b'(' {
            has_children = true;
            i += 1;
        } else if !label.is_empty() {
            is_terminal = true;
        }

        if label == target {
            if depth + 1 == total {
                if is_terminal {
                    return true;
                }
                if has_children {
                    let mut parens = 1usize;
                    while i < n && parens > 0 {
                        if bytes[i] == b'(' {
                            parens += 1;
                        } else if bytes[i] == b')' {
                            parens -= 1;
                        }
                        i += 1;
                    }
                }
            } else if has_children {
                depth += 1;
                continue;
            }
        } else if has_children {
            let mut parens = 1usize;
            while i < n && parens > 0 {
                if bytes[i] == b'(' {
                    parens += 1;
                } else if bytes[i] == b')' {
                    parens -= 1;
                }
                i += 1;
            }
        }

        if i < n && bytes[i] == b',' {
            i += 1;
        } else if i < n && bytes[i] == b')' {
            return false;
        }
    }
    false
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

fn lookup_suffix_label_count(labels: &[&str], allow_private: bool) -> usize {
    let n = labels.len();
    let mut best_labels = 0usize;
    let mut is_exc = false;

    for i in 0..n {
        let slice = &labels[i..];
        let count = slice.len();
        if indexed_tree_contains(&IDX_ICANN_EXC, PSL_ICANN_EXC, slice, false)
            || (allow_private
                && indexed_tree_contains(&IDX_PRIVATE_EXC, PSL_PRIVATE_EXC, slice, false))
        {
            best_labels = count - 1;
            is_exc = true;
            break;
        }
        if indexed_tree_contains(&IDX_ICANN, PSL_ICANN, slice, false)
            || (allow_private && indexed_tree_contains(&IDX_PRIVATE, PSL_PRIVATE, slice, false))
        {
            if count > best_labels {
                best_labels = count;
            }
            break;
        }
        if count > 1 {
            let tail = &labels[i + 1..];
            if indexed_tree_contains(&IDX_ICANN, PSL_ICANN, tail, true)
                || (allow_private && indexed_tree_contains(&IDX_PRIVATE, PSL_PRIVATE, tail, true))
            {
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
    best_labels
}

fn lookup_suffix(host: &str, allow_private: bool) -> Option<String> {
    let labels: Vec<&str> = host.split('.').collect();
    let best_labels = lookup_suffix_label_count(&labels, allow_private);
    if best_labels == 0 {
        return None;
    }
    Some(labels[labels.len() - best_labels..].join("."))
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
    get_public_suffix(domain, true).is_some_and(|s| s.eq_ignore_ascii_case(domain))
}

/// Return the `(start, end)` byte span of the registrable domain (eTLD+1)
/// within `host` for `adblock::url_parser::ResolvesDomain`.
pub fn host_domain_span(host: &str) -> (usize, usize) {
    if host.is_empty() {
        return (0, 0);
    }
    let trimmed = host.strip_suffix('.').unwrap_or(host);
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.starts_with('[')
        || trimmed.contains("..")
        || is_ip_literal(trimmed)
    {
        return (0, host.len());
    }
    let lower = trimmed.to_ascii_lowercase();
    let labels: Vec<&str> = lower.split('.').collect();
    let best_labels = lookup_suffix_label_count(&labels, true);
    if best_labels == 0 || best_labels >= labels.len() {
        return (0, trimmed.len());
    }
    let suffix_len: usize = labels[labels.len() - best_labels..]
        .iter()
        .map(|s| s.len())
        .sum::<usize>()
        + (best_labels - 1);
    if trimmed.len() <= suffix_len + 1 {
        return (0, trimmed.len());
    }
    let prefix = &trimmed[..trimmed.len() - suffix_len - 1];
    let start = match prefix.rfind('.') {
        Some(idx) => idx + 1,
        None => 0,
    };
    (start, trimmed.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn decode_all(src: &str) -> HashSet<String> {
        let mut out = HashSet::new();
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
                out.insert(stack.iter().rev().copied().collect::<Vec<_>>().join("."));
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
                    out.insert(stack.iter().rev().copied().collect::<Vec<_>>().join("."));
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
        out
    }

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

    #[test]
    fn host_domain_span_edge_cases() {
        fn slice(h: &str) -> &str {
            let (s, e) = host_domain_span(h);
            assert!(s <= e && e <= h.len());
            &h[s..e]
        }
        assert_eq!(slice(""), "");
        assert_eq!(slice("localhost"), "localhost");
        assert_eq!(slice("127.0.0.1"), "127.0.0.1");
        assert_eq!(slice("[::1]"), "[::1]");
        assert_eq!(slice("example.com"), "example.com");
        assert_eq!(slice("a.b.example.com"), "example.com");
        assert_eq!(slice("a.b.example.co.uk"), "example.co.uk");
        assert_eq!(slice("Sub.Example.COM."), "Example.COM");
        assert_eq!(slice("foo.github.io"), "foo.github.io");
        assert_eq!(slice("bar.foo.github.io"), "foo.github.io");
        assert_eq!(slice("co.uk"), "co.uk");
        assert_eq!(slice("com"), "com");
        assert_eq!(slice("..bad.."), "..bad..");
        assert!(is_public_suffix("CO.UK"));
    }

    #[test]
    fn zero_alloc_matcher_matches_full_psl_trees() {
        for tree in [PSL_ICANN, PSL_PRIVATE, PSL_ICANN_EXC, PSL_PRIVATE_EXC] {
            let expected = decode_all(tree);
            for rule in &expected {
                let labels: Vec<&str> = rule.split('.').collect();
                assert!(tree_contains(tree, &labels, false), "missing {rule}");
                if labels[0] == "*" && labels.len() > 1 {
                    assert!(
                        tree_contains(tree, &labels[1..], true),
                        "missing wild {rule}"
                    );
                }
            }
            assert!(!tree_contains(
                tree,
                &["nonexistent", "example", "com"],
                false
            ));
        }
    }
}
