use crate::{MAX_DIRECTIVES, MAX_POLICY_BYTES};
use std::collections::BTreeSet;

const DENY_ONLY: [&str; 6] = [
    "object-src",
    "base-uri",
    "form-action",
    "worker-src",
    "frame-src",
    "child-src",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnsupportedReason {
    Oversize,
    InvalidSyntax,
    DuplicateDirective,
    UnsupportedDirective,
    UnsupportedSource,
    ReportOnly,
}

impl UnsupportedReason {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Oversize => "oversize",
            Self::InvalidSyntax => "invalid-syntax",
            Self::DuplicateDirective => "duplicate-directive",
            Self::UnsupportedDirective => "unsupported-directive",
            Self::UnsupportedSource => "unsupported-source",
            Self::ReportOnly => "report-only",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationDecision {
    Candidate {
        policy: String,
        directives: Vec<String>,
    },
    Unsupported {
        reason: UnsupportedReason,
    },
}

// Split CSP header on unquoted commas into separate policies.
pub(crate) fn split_policies(raw: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut quote: Option<u8> = None;
    let mut escaped = false;
    for (i, b) in raw.bytes().enumerate() {
        if escaped {
            escaped = false;
            continue;
        }
        if quote.is_some() && b == b'\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            continue;
        }
        if b == b'\'' || b == b'"' {
            quote = Some(b);
        } else if b == b',' {
            out.push(&raw[start..i]);
            start = i + 1;
        }
    }
    out.push(&raw[start..]);
    out
}

pub fn plan_translation(raw: &str, report_only: bool) -> TranslationDecision {
    use TranslationDecision::Unsupported;
    if report_only {
        return Unsupported {
            reason: UnsupportedReason::ReportOnly,
        };
    }
    if raw.len() > MAX_POLICY_BYTES {
        return Unsupported {
            reason: UnsupportedReason::Oversize,
        };
    }
    if raw.trim().is_empty() || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Unsupported {
            reason: UnsupportedReason::InvalidSyntax,
        };
    }
    let mut total_parts = 0usize;
    let mut all_names: Vec<String> = Vec::new();
    let mut rendered_policies: Vec<String> = Vec::new();
    for raw_policy in split_policies(raw) {
        let p = raw_policy.trim();
        if p.is_empty() {
            continue;
        }
        let parts: Vec<&str> = p.split(';').collect();
        total_parts += parts.len();
        if total_parts > MAX_DIRECTIVES + 1 {
            return Unsupported {
                reason: UnsupportedReason::Oversize,
            };
        }
        let mut seen = BTreeSet::new();
        let mut clauses: Vec<String> = Vec::new();
        for part in parts {
            let directive = part.trim();
            if directive.is_empty() {
                continue;
            }
            let tokens: Vec<&str> = directive.split_whitespace().collect();
            let name = tokens[0].to_ascii_lowercase();
            if !valid_directive_name(&name) {
                return Unsupported {
                    reason: UnsupportedReason::InvalidSyntax,
                };
            }
            if !seen.insert(name.clone()) {
                return Unsupported {
                    reason: UnsupportedReason::DuplicateDirective,
                };
            }
            if name == "require-trusted-types-for" {
                if tokens.len() != 2 || !tokens[1].eq_ignore_ascii_case("'script'") {
                    return Unsupported {
                        reason: UnsupportedReason::UnsupportedSource,
                    };
                }
                clauses.push("require-trusted-types-for 'script'".to_string());
                all_names.push(name);
                continue;
            }
            if !DENY_ONLY.contains(&name.as_str()) {
                return Unsupported {
                    reason: UnsupportedReason::UnsupportedDirective,
                };
            }
            if tokens.len() != 2 || !tokens[1].eq_ignore_ascii_case("'none'") {
                return Unsupported {
                    reason: UnsupportedReason::UnsupportedSource,
                };
            }
            clauses.push(format!("{} 'none'", name));
            all_names.push(name);
        }
        if !clauses.is_empty() {
            rendered_policies.push(clauses.join("; "));
        }
    }
    if all_names.is_empty() {
        return Unsupported {
            reason: UnsupportedReason::InvalidSyntax,
        };
    }
    TranslationDecision::Candidate {
        policy: rendered_policies.join(", "),
        directives: all_names,
    }
}

pub(crate) fn valid_directive_name(name: &str) -> bool {
    let mut chars = name.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() => {}
        _ => return false,
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}
