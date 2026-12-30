use zeolite_cookies::{parse_cookie_date, parse_http_url, Origin, Profile, Reject, StoreOutcome};

const NOW: i64 = 1_735_689_600_000; // 2025-01-01T00:00:00Z
const AGE_LIMIT_MS: i64 = 34_560_000 * 1000;

const NO_PS: fn(&str) -> bool = |_| false;
const GITHUB_IO_PS: fn(&str) -> bool = |d: &str| d == "github.io";

fn org(u: &str) -> Origin {
    parse_http_url(u).unwrap()
}

fn header_for(p: &mut Profile, u: &Origin, now: i64) -> Option<String> {
    let (matched, _) = p.match_request(u, now);
    if matched.is_empty() {
        None
    } else {
        Some(
            matched
                .iter()
                .map(|c| format!("{}={}", c.name, c.value))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }
}

#[test]
fn zero_padded_years_window_by_value() {
    assert_eq!(
        parse_cookie_date("Wed, 09 Jun 069 10:18:14 GMT"),
        Some(3_137_998_694_000)
    ); // 2069-06-09T10:18:14Z
    assert_eq!(
        parse_cookie_date("Wed, 09 Jun 0069 10:18:14 GMT"),
        Some(3_137_998_694_000)
    );
    assert_eq!(parse_cookie_date("Thu, 01 Jan 0070 00:00:00 GMT"), Some(0));
    assert_eq!(
        parse_cookie_date("Wed, 09 Jun 0099 10:18:14 GMT"),
        Some(928_923_494_000)
    ); // 1999-06-09T10:18:14Z
}

#[test]
fn years_outside_the_windows_still_fail_closed() {
    assert_eq!(parse_cookie_date("Wed, 09 Jun 999 10:18:14 GMT"), None);
    assert_eq!(parse_cookie_date("Wed, 09 Jun 1500 10:18:14 GMT"), None);
    assert_eq!(parse_cookie_date("Sun, 32 Jun 2021 10:18:14 GMT"), None);
    assert_eq!(parse_cookie_date("Sun, 99 Jun 2021 10:18:14 GMT"), None);
    assert_eq!(parse_cookie_date("Wed, 09 Jun 2021 10:18:60 GMT"), None);
}

#[test]
fn domain_dot_is_an_empty_domain_attribute_host_only() {
    let mut jar = Profile::new();
    let out = jar.store(
        "b1",
        &org("https://accounts.example.com/"),
        "k=1; Domain=.",
        false,
        NOW,
        NO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => {
            assert!(cookie.host_only);
            assert_eq!(cookie.domain, "accounts.example.com");
        }
        other => panic!("expected Stored, got {:?}", other),
    }
    assert!(header_for(&mut jar, &org("https://accounts.example.com/"), NOW).is_some());
    assert!(header_for(&mut jar, &org("https://x.accounts.example.com/"), NOW).is_none());
}

#[test]
fn domain_dot_profile_arm_matches() {
    let mut p = Profile::new();
    let out = p.store(
        "b1",
        &org("https://accounts.example.com/"),
        "k=1; Domain=.",
        false,
        NOW,
        NO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => assert!(cookie.host_only),
        other => panic!("expected Stored, got {:?}", other),
    }
    assert!(p
        .match_document(&org("https://x.accounts.example.com/"), NOW)
        .is_empty());
}

#[test]
fn multi_dot_domain_still_fails_the_gate() {
    let mut jar = Profile::new();
    let out = jar.store(
        "b1",
        &org("https://accounts.example.com/"),
        "k=1; Domain=..",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::Domain));
}

#[test]
fn age_limit_caps_max_age_and_expires() {
    let mut jar = Profile::new();
    let out = jar.store(
        "b1",
        &org("https://a.example/"),
        "k=1; Max-Age=34600000",
        false,
        NOW,
        NO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => assert_eq!(cookie.expires, NOW + AGE_LIMIT_MS),
        other => panic!("expected Stored, got {:?}", other),
    }
    let absurd = "k=1; Max-Age=".to_string() + &"9".repeat(320);
    let out = jar.store("b1", &org("https://a.example/"), &absurd, false, NOW, NO_PS);
    match &out {
        StoreOutcome::Stored { cookie, .. } => {
            assert_eq!(cookie.expires, NOW + AGE_LIMIT_MS);
        }
        other => panic!("expected Stored, got {:?}", other),
    }
    let out = jar.store(
        "b1",
        &org("https://a.example/"),
        "k=1; Expires=Wed, 09 Jun 9999 10:18:14 GMT",
        false,
        NOW,
        NO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => assert_eq!(cookie.expires, NOW + AGE_LIMIT_MS),
        other => panic!("expected Stored, got {:?}", other),
    }
}

#[test]
fn age_limit_leaves_under_cap_and_deletions_untouched() {
    let mut jar = Profile::new();
    let out = jar.store(
        "b1",
        &org("https://a.example/"),
        "k=1; Max-Age=34559999",
        false,
        NOW,
        NO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => assert_eq!(cookie.expires, NOW + 34_559_999_000),
        other => panic!("expected Stored, got {:?}", other),
    }
    let out = jar.store(
        "b1",
        &org("https://a.example/"),
        "k=1; Max-Age=0",
        false,
        NOW,
        NO_PS,
    );
    assert!(matches!(out, StoreOutcome::Deleted { cookie: Some(_) }));
}

#[test]
fn http_cannot_overwrite_or_delete_a_secure_cookie() {
    let mut jar = Profile::new();
    jar.store(
        "b1",
        &org("https://example.com/"),
        "sid=1; Secure; Path=/",
        false,
        NOW,
        NO_PS,
    );
    let out = jar.store(
        "b1",
        &org("http://example.com/"),
        "sid=2; Path=/",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::SecureShadow));
    assert_eq!(
        header_for(&mut jar, &org("https://example.com/"), NOW).as_deref(),
        Some("sid=1")
    );
    let out = jar.store(
        "b1",
        &org("http://example.com/"),
        "sid=1; Path=/; Max-Age=0",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::SecureShadow));
    assert_eq!(
        header_for(&mut jar, &org("https://example.com/"), NOW).as_deref(),
        Some("sid=1")
    );
}

#[test]
fn shadow_domain_comparison_runs_both_directions() {
    let mut p = Profile::new();
    p.store(
        "b1",
        &org("https://sub.example.com/"),
        "sid=1; Secure; Domain=example.com; Path=/",
        false,
        NOW,
        NO_PS,
    );
    let out = p.store(
        "b2",
        &org("http://other.example.com/"),
        "sid=2; Domain=example.com; Path=/",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::SecureShadow));
}

#[test]
fn shadow_path_comparison_is_bis_directional() {
    let mut jar = Profile::new();
    jar.store(
        "b1",
        &org("https://example.com/"),
        "tok=1; Secure; Path=/",
        false,
        NOW,
        NO_PS,
    );

    let out = jar.store(
        "b1",
        &org("http://example.com/"),
        "tok=2; Path=/deep",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::SecureShadow));
    let mut jar = Profile::new();
    jar.store(
        "b1",
        &org("https://example.com/"),
        "tok=1; Secure; Path=/deep",
        false,
        NOW,
        NO_PS,
    );
    let out = jar.store(
        "b1",
        &org("http://example.com/"),
        "tok=2; Path=/",
        false,
        NOW,
        NO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::SecureShadow));
}

#[test]
fn secure_writers_and_loopback_keep_full_power() {
    let mut jar = Profile::new();
    jar.store(
        "b1",
        &org("https://example.com/"),
        "sid=1; Secure; Path=/",
        false,
        NOW,
        NO_PS,
    );
    let out = jar.store(
        "b1",
        &org("https://example.com/"),
        "sid=2; Path=/",
        false,
        NOW,
        NO_PS,
    );
    assert!(matches!(out, StoreOutcome::Stored { .. }));
    assert_eq!(
        header_for(&mut jar, &org("https://example.com/"), NOW).as_deref(),
        Some("sid=2")
    );

    let mut jar = Profile::new();
    jar.store(
        "b1",
        &org("http://localhost/"),
        "sid=1; Secure; Path=/",
        false,
        NOW,
        NO_PS,
    );
    let out = jar.store(
        "b1",
        &org("http://localhost/"),
        "sid=2; Path=/",
        false,
        NOW,
        NO_PS,
    );
    assert!(matches!(out, StoreOutcome::Stored { .. }));
}

#[test]
fn psl_domain_equal_to_host_degrades_to_host_only() {
    let mut jar = Profile::new();
    let out = jar.store(
        "b1",
        &org("https://github.io/"),
        "k=1; Domain=github.io",
        false,
        NOW,
        GITHUB_IO_PS,
    );
    match &out {
        StoreOutcome::Stored { cookie, .. } => {
            assert!(cookie.host_only);
            assert_eq!(cookie.domain, "github.io");
        }
        other => panic!("expected Stored, got {:?}", other),
    }
    assert_eq!(
        header_for(&mut jar, &org("https://github.io/"), NOW).as_deref(),
        Some("k=1")
    );
    let out = jar.store(
        "b1",
        &org("https://sub.github.io/"),
        "k=1; Domain=github.io",
        false,
        NOW,
        GITHUB_IO_PS,
    );
    assert_eq!(out, StoreOutcome::Rejected(Reject::Domain));
}
