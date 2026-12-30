use super::*;
use serde_json::{json, Value};

fn empty_match_json() -> &'static str {
    "{\"matched\":[],\"purged\":[]}"
}

const NOW: f64 = 1_000_000.0;
const LATER: f64 = 2_000_000.0;

fn arr(s: &str) -> Value {
    serde_json::from_str(s).unwrap()
}

fn headers(list: &[&str]) -> String {
    serde_json::to_string(list).unwrap()
}

#[test]
fn store_and_match_roundtrip() {
    let out = store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    let o = arr(&out)[0].clone();
    assert_eq!(o["name"], "k");
    assert_eq!(o["stored"], true);
    assert_eq!(o["deleted"], false);
    assert_eq!(o["cookie"]["value"], "1");
    assert_eq!(o["cookie"]["hostOnly"], true);
    assert_eq!(o["cookie"]["domain"], "a.example.com");
    assert_eq!(o["cookie"]["sameSite"], Value::Null);
    assert_eq!(o["evicted"].as_array().map(Vec::len), Some(0));
    let m = arr(&match_request_js(
        "default",
        "https://a.example.com/x",
        LATER,
    ));
    assert_eq!(m["matched"].as_array().map(Vec::len), Some(1));
    assert_eq!(m["purged"].as_array().map(Vec::len), Some(0));
    let d = arr(&match_document_js(
        "default",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(d.as_array().map(Vec::len), Some(1));
}

#[test]
fn psl_builtin_rejects_public_suffix() {
    let out = store_batch(
        "default",
        "A",
        "https://a.co.uk/",
        &headers(&["k=1; Domain=co.uk"]),
        false,
        NOW,
    );
    assert_eq!(arr(&out)[0]["rejected"], "domain");
    let m = arr(&match_request_js("default", "https://a.co.uk/", LATER));
    assert_eq!(m["matched"].as_array().map(Vec::len), Some(0));
}

#[test]
fn deletion_outcome_shape() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    let out = store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=; Max-Age=0"]),
        false,
        LATER,
    );
    let o = arr(&out)[0].clone();
    assert_eq!(o["deleted"], true);
    assert_eq!(o["replaced"], true);
    assert_eq!(o["cookie"]["value"], "1");
    let m = arr(&match_request_js(
        "default",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(m["matched"].as_array().map(Vec::len), Some(0));
}

#[test]
fn noop_shape_has_no_rejected_field() {
    let out = store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=; Max-Age=0"]),
        false,
        NOW,
    );
    let o = arr(&out)[0].clone();
    assert_eq!(o["stored"], false);
    assert_eq!(o["deleted"], false);
    assert!(o.get("rejected").is_none());
}

#[test]
fn control_character_reject_uses_ts_string() {
    let bad = format!("k{}=1", char::from_u32(1).unwrap());
    let headers = serde_json::to_string(&vec![bad]).unwrap();
    let out = store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers,
        false,
        NOW,
    );
    assert_eq!(arr(&out)[0]["rejected"], "control character");
}

#[test]
fn malformed_arguments_fail_safe() {
    assert_eq!(
        store_batch(
            "default",
            "A",
            "https://a.example.com/",
            "not json",
            false,
            NOW
        ),
        "[]"
    );
    assert_eq!(
        store_batch("default", "A", "ftp://x/", &headers(&["k=1"]), false, NOW),
        "[]"
    );
    assert_eq!(
        match_request_js("missing", "https://a.example.com/", NOW),
        empty_match_json()
    );
    assert_eq!(
        match_document_js("missing", "https://a.example.com/", NOW),
        "[]"
    );
    assert_eq!(sweep_js("missing", NOW), "[]");
    assert_eq!(export_ns_js("missing"), "[]");
    assert_eq!(remove_identities_js("missing", "[]"), 0);
    assert_eq!(clear_bucket_js("missing", "A"), 0);
}

#[test]
fn export_replace_roundtrip_is_byte_equal() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["j=2; HttpOnly"]),
        false,
        NOW,
    );
    let exported = export_ns_js("default");
    let count = replace_ns_js("ns2", &exported);
    assert_eq!(count, 2);
    assert_eq!(export_ns_js("ns2"), exported);
    let cleared = arr(&clear_ns_js("ns2"));
    assert_eq!(cleared["jars"], 1);
    assert_eq!(cleared["cookies"], 2);
    assert_eq!(export_ns_js("ns2"), "[]");
}

#[test]
fn drop_records_missing_storage_fields() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    let bad = json!([["A", [{"name": "x", "value": "y", "domain": "a.example.com"}]]]).to_string();
    assert_eq!(replace_ns_js("ns3", &bad), 0);
    assert_eq!(export_ns_js("ns3"), "[]");
}

#[test]
fn merge_counts_and_import_wins() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=old"]),
        false,
        NOW,
    );
    let c = json!({
        "name": "k",
        "value": "new",
        "domain": "a.example.com",
        "hostOnly": true,
        "path": "/",
        "secure": false,
        "httpOnly": false,
        "sameSite": Value::Null,
        "expires": 0,
        "created": 1500000,
    });
    let entries = json!([["A", [c]]]).to_string();
    let out = arr(&merge_ns_js("default", &entries, "import-wins"));
    assert_eq!(out["jars"], 1);
    assert_eq!(out["cookies"], 0);
    assert_eq!(out["conflicts"], 1);
    let d = arr(&match_document_js(
        "default",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(d[0]["value"], "new");
}

#[test]
fn remove_identities_count() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["j=1"]),
        false,
        NOW,
    );
    let ids = json!([{"name": "k", "domain": "a.example.com", "hostOnly": true, "path": "/"}])
        .to_string();
    assert_eq!(remove_identities_js("default", &ids), 1);
    let d = arr(&match_document_js(
        "default",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(d.as_array().map(Vec::len), Some(1));
    assert_eq!(d[0]["name"], "j");
}

#[test]
fn export_all_and_clear_all() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=1"]),
        false,
        NOW,
    );
    store_batch(
        "client:c1",
        "B",
        "https://b.example.com/",
        &headers(&["j=1"]),
        false,
        NOW,
    );
    let all = arr(&export_all_js());
    assert_eq!(all["default"].as_array().map(Vec::len), Some(1));
    assert_eq!(all["client:c1"].as_array().map(Vec::len), Some(1));
    clear_all_js();
    assert_eq!(export_all_js(), "{}");
}

#[test]
fn keep_existing_counts_conflict_without_replacing() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["k=old"]),
        false,
        NOW,
    );
    let c = json!({
        "name": "k",
        "value": "new",
        "domain": "a.example.com",
        "hostOnly": true,
        "path": "/",
        "secure": false,
        "httpOnly": false,
        "sameSite": Value::Null,
        "expires": 0,
        "created": 1500000,
    });
    let entries = json!([["A", [c]]]).to_string();
    let out = arr(&merge_ns_js("default", &entries, "keep-existing"));
    assert_eq!(out["jars"], 1);
    assert_eq!(out["cookies"], 0);
    assert_eq!(out["conflicts"], 1);
    let d = arr(&match_document_js(
        "default",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(d[0]["value"], "old");
}

#[test]
fn malformed_headers_report_empty_name() {
    let out = store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["novalue", "=v"]),
        false,
        NOW,
    );
    let o = arr(&out);
    assert_eq!(o[0]["name"], "");
    assert_eq!(o[0]["rejected"], "malformed");
    assert_eq!(o[1]["name"], "");
    assert_eq!(o[1]["rejected"], "malformed");
}

#[test]
fn sweep_reports_expired() {
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["dead=1; Max-Age=1"]),
        false,
        NOW,
    );
    store_batch(
        "default",
        "A",
        "https://a.example.com/",
        &headers(&["live=1"]),
        false,
        NOW,
    );
    let removed = arr(&sweep_js("default", LATER));
    assert_eq!(removed.as_array().map(Vec::len), Some(1));
    assert_eq!(removed[0]["name"], "dead");
}

#[test]
fn import_gates_drop_control_characters() {
    let bad = json!({
        "name": "sid", "value": "1\r\nX-Evil: 1", "domain": "a.example.com",
        "hostOnly": true, "path": "/", "secure": false, "httpOnly": false,
        "sameSite": Value::Null, "expires": 0, "created": 1500000,
    });
    let good = json!({
        "name": "good", "value": "1", "domain": "a.example.com",
        "hostOnly": true, "path": "/", "secure": false, "httpOnly": false,
        "sameSite": Value::Null, "expires": 0, "created": 1500000,
    });
    let entries = json!([["A", [bad, good]]]).to_string();
    assert_eq!(replace_ns_js("nsgate", &entries), 1);
    let d = arr(&match_document_js(
        "nsgate",
        "https://a.example.com/",
        LATER,
    ));
    assert_eq!(d.as_array().map(Vec::len), Some(1));
    assert_eq!(d[0]["name"], "good");
}

#[test]
fn clear_scoped_counts_and_isolates_honestly() {
    store_batch(
        "nsclr",
        "A",
        "https://example.com/",
        &headers(&["own=2"]),
        false,
        NOW,
    );
    store_batch(
        "nsclr",
        "B",
        "https://sub.example.com/",
        &headers(&["sub=3"]),
        false,
        NOW,
    );
    let out = arr(&clear_scoped_js("nsclr", "example.com"));
    assert_eq!(out["jars"], 1);
    assert_eq!(out["cookies"], 1);
    assert_eq!(
        match_document_js("nsclr", "https://example.com/", LATER),
        "[]"
    );
    let d = arr(&match_document_js(
        "nsclr",
        "https://sub.example.com/",
        LATER,
    ));
    assert_eq!(d.as_array().map(Vec::len), Some(1));
    assert_eq!(d[0]["name"], "sub");
}
