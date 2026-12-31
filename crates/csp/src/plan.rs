use crate::source::{parse_source_list, SourceExpression};
use crate::translate::valid_directive_name;
use crate::url::Url;
use crate::{MAX_DIRECTIVES, MAX_POLICY_BYTES, MAX_SOURCES};
use std::collections::{BTreeMap, BTreeSet};

const FETCH_DIRECTIVES: [&str; 6] = [
    "script-src",
    "style-src",
    "img-src",
    "font-src",
    "media-src",
    "connect-src",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnginePlan {
    pub self_origin: String,

    pub page_scheme: String,
    pub enforced: Vec<String>,

    pub unsupported: Vec<String>,
    pub sources: BTreeMap<String, Vec<SourceExpression>>,
    pub default_src: Option<Vec<SourceExpression>>,
}

impl Default for EnginePlan {
    fn default() -> Self {
        EnginePlan {
            self_origin: String::new(),
            page_scheme: "https".to_string(),
            enforced: Vec::new(),
            unsupported: Vec::new(),
            sources: BTreeMap::new(),
            default_src: None,
        }
    }
}

fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

pub fn plan_engine(raw: &str, doc_url: &str) -> EnginePlan {
    let url = match Url::parse(doc_url) {
        Some(u) if u.is_network() => u,
        _ => return EnginePlan::default(),
    };
    let mut plan = EnginePlan {
        self_origin: url.origin(),
        page_scheme: url.scheme,
        ..EnginePlan::default()
    };
    if raw.trim().is_empty()
        || raw.bytes().any(|b| b < 0x20 || b == 0x7f)
        || utf16_len(raw) > MAX_POLICY_BYTES
    {
        return plan;
    }
    let mut total_parts = 0usize;
    for raw_policy in crate::translate::split_policies(raw) {
        let parts: Vec<&str> = raw_policy.split(';').collect();
        total_parts += parts.len();
        if total_parts > MAX_DIRECTIVES + 1 {
            return plan;
        }
        let mut seen: BTreeSet<String> = BTreeSet::new();
        for part in parts {
            let directive = part.trim();
            if directive.is_empty() {
                continue;
            }
            let tokens: Vec<&str> = directive.split_whitespace().collect();
            let name = tokens[0].to_ascii_lowercase();
            if !valid_directive_name(&name) || !seen.insert(name.clone()) {
                return EnginePlan {
                    self_origin: plan.self_origin.clone(),
                    page_scheme: plan.page_scheme.clone(),
                    ..EnginePlan::default()
                };
            }

            if tokens.len() < 2 {
                continue;
            }

            if tokens.len() - 1 > MAX_SOURCES {
                plan.unsupported.push(name);
                continue;
            }
            if !FETCH_DIRECTIVES.contains(&name.as_str()) && name != "default-src" {
                continue;
            }
            match parse_source_list(&tokens[1..]) {
                None => plan.unsupported.push(name),
                Some(list) => {
                    if name == "default-src" {
                        plan.default_src = Some(list);
                    } else {
                        plan.sources.insert(name.clone(), list);
                        plan.enforced.push(name);
                    }
                }
            }
        }
    }
    plan
}
