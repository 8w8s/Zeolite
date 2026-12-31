use zeolite_csp::plan::plan_engine;
use zeolite_csp::source::SourceExpression;
use zeolite_csp::translate::{plan_translation, TranslationDecision, UnsupportedReason};
use zeolite_csp::EnginePlan;

const DOC: &str = "https://site.example/page.html";
const SELF: &str = "https://site.example";

fn planned(raw: &str) -> EnginePlan {
    plan_engine(raw, DOC)
}

fn cand(policy: &str, directives: &[&str]) -> TranslationDecision {
    TranslationDecision::Candidate {
        policy: policy.to_string(),
        directives: directives.iter().map(|s| s.to_string()).collect(),
    }
}

fn unsupported(reason: UnsupportedReason) -> TranslationDecision {
    TranslationDecision::Unsupported { reason }
}

#[test]
fn constructs_only_deny_only_candidates() {
    assert_eq!(
        plan_translation(
            "object-src 'none'; base-uri 'none'; form-action 'none'",
            false
        ),
        cand(
            "object-src 'none'; base-uri 'none'; form-action 'none'",
            &["object-src", "base-uri", "form-action"],
        )
    );
    assert_eq!(
        plan_translation("OBJECT-SRC 'NONE'", false),
        cand("object-src 'none'", &["object-src"])
    );
    assert!(matches!(
        plan_translation("object-src 'none';", false),
        TranslationDecision::Candidate { .. }
    ));
}

#[test]
fn rejects_virtual_host_unsafe_sources() {
    for policy in [
        "script-src 'self'",
        "script-src https://cdn.example",
        "img-src *",
        "default-src 'none'",
        "object-src 'self'",
        "object-src https://trusted.example",
        "object-src 'none' https://other.example",
        "object-src 'none' 'self'",
        "base-uri 'unsafe-inline'",
        "form-action data:",
        "object-src",
    ] {
        assert!(
            matches!(
                plan_translation(policy, false),
                TranslationDecision::Unsupported { .. }
            ),
            "{policy}"
        );
    }
}

#[test]
fn does_not_drop_sensitive_directives() {
    for policy in [
        "script-src 'nonce-Abc123'",
        "script-src 'sha256-AAAAAAAAAAAA'",
        "script-src 'strict-dynamic' 'nonce-X'",
        "sandbox allow-scripts",
        "upgrade-insecure-requests",
        "connect-src 'none'",
        "frame-ancestors 'none'",
        "report-uri https://report.example/csp",
        "report-to security",
    ] {
        assert!(
            matches!(
                plan_translation(policy, false),
                TranslationDecision::Unsupported { .. }
            ),
            "{policy}"
        );
    }
}

#[test]
fn rejects_duplicates_commas_control_and_bad_names() {
    assert_eq!(
        plan_translation("object-src 'none'; OBJECT-SRC 'none'", false),
        unsupported(UnsupportedReason::DuplicateDirective)
    );
    assert_eq!(
        plan_translation("object-src 'none', base-uri 'none'", false),
        TranslationDecision::Candidate {
            policy: "object-src 'none', base-uri 'none'".to_string(),
            directives: vec!["object-src".to_string(), "base-uri".to_string()],
        }
    );
    assert_eq!(
        plan_translation(
            "object-src 'none', require-trusted-types-for 'script'",
            false
        ),
        TranslationDecision::Candidate {
            policy: "object-src 'none', require-trusted-types-for 'script'".to_string(),
            directives: vec![
                "object-src".to_string(),
                "require-trusted-types-for".to_string()
            ],
        }
    );
    assert_eq!(
        plan_translation(
            "object-src 'none'\r\nreport-uri https://evil.example",
            false
        ),
        unsupported(UnsupportedReason::InvalidSyntax)
    );
    assert_eq!(
        plan_translation("obj@ct-src 'none'", false),
        unsupported(UnsupportedReason::InvalidSyntax)
    );
    assert_eq!(
        plan_translation(";", false),
        unsupported(UnsupportedReason::InvalidSyntax)
    );
}

#[test]
fn rejects_oversize_without_copying_secrets() {
    assert_eq!(
        plan_translation(&"x".repeat(9000), false),
        unsupported(UnsupportedReason::Oversize)
    );
    let repetitive: Vec<String> = (0..66).map(|i| format!("x{i} 'none'")).collect();
    assert_eq!(
        plan_translation(&repetitive.join(";"), false),
        unsupported(UnsupportedReason::Oversize)
    );
    let report = plan_translation(
        "report-uri https://secret.example/submit?token=hidden",
        false,
    );
    assert!(!format!("{report:?}").contains("hidden"));
}

#[test]
fn never_emits_report_only() {
    assert_eq!(
        plan_translation("object-src 'none'", true),
        unsupported(UnsupportedReason::ReportOnly)
    );
}

#[test]
fn translates_the_audited_worker_frame_child_directives() {
    let all = "object-src 'none'; worker-src 'none'; frame-src 'none'; child-src 'none'";
    assert_eq!(
        plan_translation(all, false),
        cand(all, &["object-src", "worker-src", "frame-src", "child-src"])
    );
    for d in ["worker-src", "frame-src", "child-src"] {
        assert!(matches!(
            plan_translation(&format!("{d} 'none'"), false),
            TranslationDecision::Candidate { .. }
        ));
        assert!(matches!(
            plan_translation(&format!("{d} 'self'"), false),
            TranslationDecision::Unsupported { .. }
        ));
        assert!(matches!(
            plan_translation(&format!("{d} https://cdn.example"), false),
            TranslationDecision::Unsupported { .. }
        ));
    }
}

#[test]
fn keeps_audited_unsupported_directives_typed() {
    for d in [
        "frame-ancestors",
        "connect-src",
        "script-src",
        "img-src",
        "sandbox",
        "report-uri",
    ] {
        assert_eq!(
            plan_translation(&format!("{d} 'none'"), false),
            unsupported(UnsupportedReason::UnsupportedDirective)
        );
    }
    assert!(matches!(
        plan_translation("script-src 'nonce-abcd1234'", false),
        TranslationDecision::Unsupported { .. }
    ));
    assert!(matches!(
        plan_translation(
            "script-src 'sha256-4iYvwKpOKvxQNR0lGBTyEK8TqwJcpK46DpKYoLzkX5M'",
            false
        ),
        TranslationDecision::Unsupported { .. }
    ));
}

#[test]
fn engine_plan_enforces_in_policy_order() {
    let p = planned("script-src https://cdn.example.com; img-src 'self' https://img.example");
    assert_eq!(p.enforced, vec!["script-src", "img-src"]);
    assert!(p.unsupported.is_empty());
    assert_eq!(p.self_origin, SELF);
    assert_eq!(p.page_scheme, "https");
}

#[test]
fn default_src_is_the_fallback_not_enforced() {
    let p = planned("default-src 'self'");
    assert!(p.enforced.is_empty());
    assert_eq!(p.default_src, Some(vec![SourceExpression::SelfKeyword]));
}

#[test]
fn nonce_hash_strict_dynamic_stay_unsupported() {
    let p = planned("script-src 'nonce-abc' 'strict-dynamic' https://cdn.example.com");
    assert!(p.enforced.is_empty());
    assert_eq!(p.unsupported, vec!["script-src"]);
    let h = planned("script-src 'sha256-Q=='; connect-src 'self'");
    assert_eq!(h.enforced, vec!["connect-src"]);
    assert_eq!(h.unsupported, vec!["script-src"]);
}

#[test]
fn ignores_behavioral_keywords_and_non_network_schemes() {
    let p = planned(
        "script-src 'unsafe-inline' 'unsafe-eval' 'report-sample' data: https://cdn.example.com",
    );
    assert_eq!(p.enforced, vec!["script-src"]);
    let i = planned("img-src * data:");
    assert_eq!(i.enforced, vec!["img-src"]);
    assert_eq!(i.sources["img-src"], vec![SourceExpression::Any]);
}

#[test]
fn empty_plans_for_duplicates_commas_control_oversize() {
    assert!(planned("script-src 'self'; script-src 'self'")
        .enforced
        .is_empty());
    assert!(planned("script-src 'self', https://x.example")
        .enforced
        .is_empty());
    assert!(planned("script-src 'self'\u{0}").enforced.is_empty());
    let long = format!("script-src {}", "https://x.example ".repeat(1200));
    assert!(planned(&long).enforced.is_empty());
}

#[test]
fn non_network_or_malformed_doc_yields_empty_plan() {
    let ftp = plan_engine("script-src 'self'", "ftp://x.example/");
    assert!(ftp.enforced.is_empty());
    assert_eq!(ftp.self_origin, "");
    let bad = plan_engine("script-src 'self'", "::::");
    assert!(bad.enforced.is_empty());
    assert_eq!(bad.self_origin, "");
}

#[test]
fn parses_host_source_parts() {
    let p = planned("img-src https://*.example.com:*/lib/");
    assert_eq!(
        p.sources["img-src"],
        vec![SourceExpression::Host {
            scheme: Some("https".into()),
            host: "example.com".into(),
            wildcard: true,
            port: Some("*".into()),
            path: Some("/lib/".into()),
        }]
    );
}
