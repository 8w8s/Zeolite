use super::*;

fn ancestor(js: &str) -> String {
    rewrite_globals_ancestor(js)
}

#[test]
fn approved_direct_roots_emit_only_the_two_helpers() {
    let cases = [
        ("top.location.origin", "__zlAncStr(\"topOrigin\")"),
        ("window.top.location.origin", "__zlAncStr(\"topOrigin\")"),
        (
            "self[\"top\"][\"location\"][\"origin\"]",
            "__zlAncStr(\"topOrigin\")",
        ),
        ("globalThis.top.document.title", "__zlAncStr(\"topTitle\")"),
        ("top[\"document\"][\"title\"]", "__zlAncStr(\"topTitle\")"),
        ("window[\"top\"].document.title", "__zlAncStr(\"topTitle\")"),
    ];
    for (source, expected) in cases {
        assert_eq!(ancestor(source), expected, "{source}");
    }
}

#[test]
fn approved_reads_do_not_overlap_legacy_location_edits() {
    let out = ancestor("const o=top.location.origin;const t=top.document.title;");
    assert!(out.contains("const o=__zlAncStr(\"topOrigin\")"), "{out}");
    assert!(out.contains("const t=__zlAncStr(\"topTitle\")"), "{out}");
    assert!(!out.contains("__zlAncLoc("), "{out}");
}

#[test]
fn every_unapproved_shape_keeps_the_existing_frame_rewrite() {
    let cases = [
        "parent.location.origin",
        "const t=top;t.location.origin",
        "top.location.href",
        "top.document.URL",
        "top.location.origin.foo",
        "top.document.title.trim()",
        "new top.location.origin()",
        "new top.document.title()",
        "obj[top.location.origin]",
        "top.location.origin=value",
        "top.document.title=value",
        "delete top.location.origin",
        "top?.location.origin",
        "top.location?.origin",
        "top[\"location\"][key]",
        "frames[0].top.location.origin",
        "window.parent.document.title",
        "other.top.location.origin",
    ];
    for source in cases {
        assert_eq!(
            ancestor(source),
            rewrite_globals_dynamic(source, true, false),
            "{source}"
        );
    }
}

#[test]
fn shadowed_roots_and_aliases_are_not_approved() {
    let cases = [
        "function f(top){return top.location.origin}",
        "function f(window){return window.top.document.title}",
        "const top={location:{origin:\"x\"}};top.location.origin",
    ];
    for source in cases {
        assert_eq!(
            ancestor(source),
            rewrite_globals_dynamic(source, true, false),
            "{source}"
        );
    }
}

#[test]
fn sentinel_native_and_page_modes_ignore_the_ancestor_flag() {
    let source = "top.location.origin;top.document.title";
    for (frame, sentinel) in [(false, false), (false, true), (true, true)] {
        let off = rewrite_with_reason_full(source, MAX_BYTES, frame, sentinel, true, true, false).0;
        let on = rewrite_with_reason_full(source, MAX_BYTES, frame, sentinel, true, true, true).0;
        assert_eq!(on, off, "frame={frame} sentinel={sentinel}");
    }
}

#[test]
fn ancestor_reads_keep_the_configured_size_cap() {
    let source = "top.document.title";
    let (out, reason) = rewrite_with_reason_ancestor(source, 4, false, false);
    assert_eq!(out, source);
    assert_eq!(reason, "size-cap");
}

#[test]
fn ancestor_mode_preserves_body_dynamic_and_eval_settings() {
    let title = "top.document.title";
    let (out, reason) = rewrite_with_reason_ancestor(title, MAX_BYTES, false, false);
    assert_eq!(out, "__zlAncStr(\"topTitle\")");
    assert_eq!(reason, "rewritten");

    let out = rewrite_with_reason_ancestor("eval(top.document.title)", MAX_BYTES, false, false).0;
    assert_eq!(out, "eval(__zlAncStr(\"topTitle\"))");
    assert!(!out.contains("__zlRG("));
}
