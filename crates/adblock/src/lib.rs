use adblock::lists::ParseOptions;
use adblock::request::Request;
use adblock::url_parser::{set_domain_resolver, ResolvesDomain};
use adblock::{Engine, FilterSet};
use serde::{Deserialize, Serialize};
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

mod resources;

struct ZeoliteDomainResolver;

impl ResolvesDomain for ZeoliteDomainResolver {
    fn get_host_domain(&self, host: &str) -> (usize, usize) {
        zeolite_cookies::psl::host_domain_span(host)
    }

    fn is_public_suffix(&self, domain: &str) -> bool {
        !domain.contains('.') || zeolite_cookies::psl::is_public_suffix(domain)
    }
}

fn ensure_domain_resolver() {
    let _ = set_domain_resolver(Box::new(ZeoliteDomainResolver));
}

const CANARY_URL: &str = "https://adserver.doubleclick.net/adj/zeolite";
const CANARY_SOURCE: &str = "https://example.com/";

#[derive(Debug, Serialize, Deserialize)]
pub struct NetworkDecision {
    pub matched: bool,
    pub exception: bool,

    pub redirect: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CosmeticDecision {
    pub active: bool,

    pub style: String,
    pub unsupported: usize,
    pub generichide: bool,
}

fn is_rule_line(line: &str) -> bool {
    !line.trim().is_empty() && !line.starts_with('!') && !line.starts_with('[')
}

fn css_rules(mut selectors: Vec<String>) -> String {
    selectors.sort();
    selectors.dedup();
    let mut style = String::new();
    for selector in &selectors {
        style.push_str(selector);
        style.push_str("{display:none!important}\n");
    }
    style
}

pub struct AdblockEngine {
    engine: Engine,
    input_rules: usize,
}

impl AdblockEngine {
    pub fn from_lists(lists: &[String]) -> Result<Self, String> {
        ensure_domain_resolver();
        let mut joined = String::new();
        for list in lists {
            joined.push_str(list.as_str());
            joined.push('\n');
        }
        let mut input_rules = 0usize;
        for l in joined.lines() {
            if is_rule_line(l) {
                input_rules += 1;
            }
        }
        let mut set = FilterSet::new(false);
        set.add_filter_list(joined, ParseOptions::default());
        let mut engine = Engine::new_with_filter_set(set);
        engine.use_resources(resources::builtin_resources());
        Ok(Self {
            engine,
            input_rules,
        })
    }

    pub fn check_network(
        &self,
        url: &str,
        source_url: &str,
        request_type: &str,
        method: &str,
    ) -> Option<NetworkDecision> {
        let request = Request::new(url, source_url, request_type, method).ok()?;
        let result = self.engine.check_network_request(&request);
        Some(NetworkDecision {
            matched: result.should_block(),
            exception: result.exception.is_some(),
            redirect: result.redirect,
        })
    }

    pub fn cosmetic(&self, url: &str) -> CosmeticDecision {
        let found = self.engine.url_cosmetic_resources(url);
        let style = css_rules(found.hide_selectors.into_iter().collect());
        let unsupported =
            found.procedural_actions.len() + usize::from(!found.injected_script.is_empty());
        CosmeticDecision {
            active: !style.is_empty() || unsupported > 0,
            style,
            unsupported,
            generichide: found.generichide,
        }
    }

    pub fn hidden_css(&self, url: &str, classes: &[String], ids: &[String]) -> String {
        let found = self.engine.url_cosmetic_resources(url);
        if found.generichide {
            return String::new();
        }
        let selectors = self
            .engine
            .hidden_class_id_selectors(classes, ids, &found.exceptions);
        css_rules(selectors)
    }

    pub fn input_rules(&self) -> usize {
        self.input_rules
    }

    pub fn canary_blocks(&self) -> bool {
        self.check_network(CANARY_URL, CANARY_SOURCE, "xhr", "get")
            .is_some_and(|d| d.matched)
    }
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub struct WasmAdblock {
    inner: AdblockEngine,
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
impl WasmAdblock {
    #[wasm_bindgen(constructor)]
    pub fn new(lists_json: &str) -> Result<WasmAdblock, JsError> {
        let lists: Vec<String> =
            serde_json::from_str(lists_json).map_err(|e| JsError::new(&e.to_string()))?;
        let inner = AdblockEngine::from_lists(&lists).map_err(|e| JsError::new(&e))?;
        Ok(Self { inner })
    }

    pub fn check_network(
        &self,
        url: &str,
        source_url: &str,
        request_type: &str,
        method: &str,
    ) -> Option<String> {
        let d = self
            .inner
            .check_network(url, source_url, request_type, method)?;
        if !d.matched {
            return None;
        }
        Some(d.redirect.unwrap_or_default())
    }

    pub fn cosmetic(&self, url: &str) -> String {
        serde_json::to_string(&self.inner.cosmetic(url)).unwrap_or_default()
    }

    pub fn hidden_css(&self, url: &str, classes_json: &str, ids_json: &str) -> String {
        let classes: Vec<String> = serde_json::from_str(classes_json).unwrap_or_default();
        let ids: Vec<String> = serde_json::from_str(ids_json).unwrap_or_default();
        self.inner.hidden_css(url, &classes, &ids)
    }

    pub fn input_rules(&self) -> usize {
        self.inner.input_rules()
    }

    pub fn canary_blocks(&self) -> bool {
        self.inner.canary_blocks()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canary_blocks_on_ubo_doubleclick_xhr_rule() {
        let engine =
            AdblockEngine::from_lists(&[String::from("||doubleclick.net^$xhr,redirect=noop.txt")])
                .unwrap();
        assert!(engine.canary_blocks());
    }

    #[test]
    fn custom_psl_handles_third_party_private_suffixes_and_cosmetics() {
        let engine = AdblockEngine::from_lists(&[String::from(
            "||tracker.co.uk^$third-party\n||shared.github.io^$third-party\nexample.co.uk##.ad-box\n",
        )])
        .unwrap();
        // Third-party across different registrable domains on multi-level PSL
        assert!(
            engine
                .check_network(
                    "https://cdn.tracker.co.uk/t.js",
                    "https://www.example.co.uk/",
                    "script",
                    "get"
                )
                .unwrap()
                .matched
        );
        // First-party within same registrable domain on multi-level PSL
        assert!(
            !engine
                .check_network(
                    "https://cdn.tracker.co.uk/t.js",
                    "https://app.tracker.co.uk/",
                    "script",
                    "get"
                )
                .unwrap()
                .matched
        );
        // Private PSL suffix: two different github.io sites are third-party to each other
        assert!(
            engine
                .check_network(
                    "https://shared.github.io/x.js",
                    "https://other.github.io/",
                    "script",
                    "get"
                )
                .unwrap()
                .matched
        );
        // IP and localhost hosts never panic
        assert!(
            !engine
                .check_network(
                    "http://127.0.0.1:8080/a.js",
                    "http://localhost:3000/",
                    "script",
                    "get"
                )
                .unwrap()
                .matched
        );
        // Cosmetic rule matches subdomain of example.co.uk
        let cos = engine.cosmetic("https://sub.example.co.uk/page");
        assert!(cos.active && cos.style.contains(".ad-box"));
    }
}
