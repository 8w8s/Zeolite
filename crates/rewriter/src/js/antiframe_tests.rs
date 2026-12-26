#[test]
fn comparison_fold_gate_matches_every_spelling() {
    for src in [
        "if (top != self) x()",
        "if(top!=self)x()",
        "a = parent === window",
        "a = window !== top",
        "a = self == parent",
    ] {
        assert!(super::may_fold(src), "{src}");
        assert!(antiframe(src).contains("self"), "{src}");
    }
    assert!(antiframe("if (top != self) x()").contains("self != self"));
    assert!(antiframe("if(top!=self)x()").contains("self!=self"));

    for src in ["a == b", "x !== y; top = 1", "topology == selfish"] {
        assert!(!super::may_fold(src) || antiframe(src) == src, "{src}");
    }
    assert_eq!(antiframe("a == b"), "a == b");
}

use super::{antiframe, antiframe_computed};
use std::time::Instant;

#[test]
fn private_names_are_not_folded() {
    // folding it to '#self' is a SyntaxError (pdf.js).
    let out = antiframe("class A{#parent=1;check(){return this.#parent==window;}}");
    assert!(out.contains("#parent"), "got: {out}");
    assert!(!out.contains("#self"), "got: {out}");
}

#[test]
fn folds_framed_guards() {
    let out = antiframe(
        "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');",
    );
    assert_eq!(
        out,
        "if (self != self) {\n  self.zl_antiframe = location;\n}\nalert('rest of app');"
    );
}

#[test]
fn apostrophe_in_comment_does_not_stop_folding() {
    let out = antiframe("// don't touch\nif (top != self) top.location = location;");
    assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
    assert!(!out.contains("top.location"), "got: {out}");
}

#[test]
fn block_comment_quote_is_skipped() {
    let out = antiframe("/* it's */ top.location.href = u;");
    assert!(out.contains("self.zl_antiframe"), "got: {out}");
}

#[test]
fn sinks_chained_cross_frame_forms() {
    for src in [
        "self.top.location = u;",
        "top.window.location.href = u;",
        "top.self.location = u;",
        "parent.parent.location = u;",
    ] {
        let out = antiframe(src);
        assert!(out.contains("self.zl_antiframe"), "{src} -> {out}");
    }
}

#[test]
fn sinks_navigation_writes() {
    let out =
        antiframe("top.location.href = u; top.location.replace(x); top.location.reload();");
    assert_eq!(
        out,
        "self.zl_antiframe = u; self.zl_antiframe?.replace?.(x); self.zl_antiframe?.reload?.();"
    );
    let out2 = antiframe("top.location.assign(y)");
    assert_eq!(out2, "self.zl_antiframe?.assign?.(y)");
    let out3 = antiframe("top.location = u");
    assert_eq!(out3, "self.zl_antiframe = u");
}

#[test]
fn reads_map_to_own_location() {
    let out = antiframe("var here = top.location.href;");
    assert_eq!(out, "var here = self.location.href;");
}

#[test]
fn window_prefixed_forms() {
    let out = antiframe(
        "if (window.top != window.self) { window.top.location = document.location; }",
    );
    assert_eq!(
        out,
        "if (self != self) { self.zl_antiframe = document.location; }"
    );
}

#[test]
fn ident_boundaries_respected() {
    // `window.topology` must never match the `window.top` pattern.
    let out = antiframe("var window.topology; var laptop = 1;");
    assert_eq!(out, "var window.topology; var laptop = 1;");
    let out2 = antiframe("var q = top.locationary;");
    assert_eq!(out2, "var q = top.locationary;");
}

#[test]
fn comparison_operators_fold() {
    let out = antiframe("if(top!=self){top.location=location}");
    assert_eq!(out, "if(self!=self){self.zl_antiframe=location}");
    let out2 = antiframe("if (self !== top) { self.zl_antiframe = document.location; }");
    assert_eq!(
        out2,
        "if (self !== self) { self.zl_antiframe = document.location; }"
    );
}

#[test]
fn top_vs_window_and_parent_guards_fold() {
    let out = antiframe("if (top != window) { self.zl_antiframe = 'x'; }");
    assert_eq!(out, "if (self != self) { self.zl_antiframe = 'x'; }");
    let out = antiframe("if (parent !== self) { bust(); }");
    assert_eq!(out, "if (self !== self) { bust(); }");
    let out = antiframe("if (window!==top){bust()}");
    assert_eq!(out, "if (self!==self){bust()}");
    let out = antiframe("if (parent == window) { init(); }");
    assert_eq!(out, "if (self == self) { init(); }");
    // parent.location sinks and reads like top.location.
    let out = antiframe("parent.location.href = u;");
    assert_eq!(out, "self.zl_antiframe = u;");
    let out = antiframe("var p = parent.location;");
    assert_eq!(out, "var p = self.location;");
}

#[test]
fn bare_method_references_stay_parseable() {
    let out = antiframe("var r = top.location.reload;");
    assert_eq!(out, "var r = self.location.reload;");
    let out2 = antiframe("if (top.location.replace) x();");
    assert_eq!(out2, "if (self.location.replace) x();");
    let out3 = antiframe("var a = top.location.assign , b = 1;");
    assert_eq!(out3, "var a = self.location.assign , b = 1;");
}

#[test]
fn member_chain_comparisons_do_not_fold() {
    let out = antiframe("var t = top === window.innerHeight;");
    assert_eq!(out, "var t = top === window.innerHeight;");
    let out2 = antiframe("if (parent !== self.document.body) x();");
    assert_eq!(out2, "if (parent !== self.document.body) x();");
    let out3 = antiframe("var d = window == window['x'];");
    assert_eq!(out3, "var d = window == window['x'];");
}

#[test]
fn regex_quote_does_not_hide_the_guard() {
    let out = antiframe("var re = /'/; if (top != self) top.location = location;");
    assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
    assert!(!out.contains("top.location"), "got: {out}");
}

#[test]
fn division_is_not_a_regex() {
    let out = antiframe("var q = a / b; if (top != self) top.location = location;");
    assert!(out.contains("self.zl_antiframe = location"), "got: {out}");
}

#[test]

fn string_literals_are_never_folded() {
    let out = antiframe("var s = 'top != self'; var t = \"top.location = x\";");
    assert_eq!(out, "var s = 'top != self'; var t = \"top.location = x\";");
}

#[test]
fn window_top_folds_to_window_outside_location() {
    let out = antiframe(
        "r=(null===(t=window.top)||void 0===t?void 0:t.location.search)||window.location.search;",
    );
    assert!(out.contains("(t=window)"), "got: {out}");
    assert!(!out.contains("window.top"), "got: {out}");
    let out2 = antiframe("var l = window.top.document.documentElement.lang;");
    assert_eq!(out2, "var l = window.document.documentElement.lang;");
}

#[test]
fn window_top_location_sink_and_read_unchanged() {
    let out = antiframe("window.top.location = u;");
    assert_eq!(out, "self.zl_antiframe = u;");
    let out2 = antiframe("window.top.location.href = u;");
    assert_eq!(out2, "self.zl_antiframe = u;");
    let out3 = antiframe("var h = window.top.location.hostname;");
    assert_eq!(out3, "var h = self.location.hostname;");
}

#[test]
fn large_body_without_patterns_is_fast_and_unchanged() {
    let chunk = "var x=(a,b)=>a.replace(/\\//g,'/')+b?\"https://cdn.example.com/x\":'y';";
    let mut body = String::with_capacity(2 * 1024 * 1024);
    while body.len() < 2 * 1024 * 1024 {
        body.push_str(chunk);
    }
    assert!(!body.contains("window.top"));
    let t = Instant::now();
    let out = antiframe(&body);
    let elapsed = t.elapsed();
    assert_eq!(out, body, "absent patterns must be an identity replace");
    assert!(
        elapsed.as_secs() < 10,
        "antiframe on a 2 MB pattern-free body took {elapsed:?} (regression)"
    );
}

#[test]
fn computed_top_key_folds_to_window() {
    let src = "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}";
    let out = antiframe_computed(src);
    assert!(out.contains("window.self===window"), "folded read: {out}");
    assert!(!out.contains("window[Ez]"), "folded read: {out}");
    let folded = antiframe(&out);
    assert!(folded.contains("self===self"), "comparison folds: {folded}");
}

#[test]
fn computed_top_key_quote_forms() {
    for q in ["'", "\""] {
        let src = format!("var Ez={q}top{q};window.self===window[Ez]");
        let out = antiframe_computed(&src);
        assert!(out.contains("window.self===window"), "quote {q}: {out}");
    }
}

#[test]
fn computed_top_key_two_assignments_fail_open() {
    let src = "Ez=`top`;Ez=`parent`;window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
}

#[test]
fn computed_top_key_compound_assignment_fails_open() {
    let src = "Ez=`top`;Ez+=`x`;window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
}

#[test]
fn computed_top_key_member_assignment_fails_open() {
    let src = "x.Ez=`top`;window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
}

#[test]
fn computed_top_key_destructuring_fails_open() {
    let src = "var {Ez}=x;Ez=`top`;window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
}

#[test]
fn computed_top_key_for_head_fails_open() {
    for src in [
        "Ez=`top`;for (Ez in obj) {} window.self===window[Ez]",
        "Ez='top';for (Ez of arr) {} window[Ez]",
        "Ez=`top`;for (const Ez of arr) {} window[Ez]",
    ] {
        assert_eq!(antiframe_computed(src), src, "{src}");
    }
}

#[test]
fn computed_top_key_array_pattern_fails_open() {
    let src = "Ez=`top`;[Ez]=x;window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
    let ok = "Ez=`top`;window.self===window[Ez]";
    assert!(
        antiframe_computed(ok).contains("window.self===window"),
        "{ok}"
    );
}

#[test]
fn computed_top_key_absent_is_identity() {
    let src = "window.self===window[Ez]";
    assert_eq!(antiframe_computed(src), src);
    let plain = "var a=1,b='stop',c='topo';";
    assert_eq!(antiframe_computed(plain), plain);
}

#[test]
fn frame_mode_preserves_self_eq_top_widget_guards() {
    let src = "if(self===top&&window.location.pathname.match(/widget/))document.body.remove()";
    assert_eq!(super::antiframe_frame(src), src);
    assert_eq!(
        super::antiframe_frame("window.top!==window"),
        "window.top!==window"
    );
    assert_eq!(
        super::antiframe_frame("var h = top.location.href;"),
        "var h = top.location.href;"
    );
    assert_eq!(
        super::antiframe_frame(
            "if (top.location != self.location) { top.location = self.location.href; }"
        ),
        "if (top.location != self.location) { self.zl_antiframe = self.location.href; }"
    );
    assert_eq!(
        super::antiframe_frame("window.top.location.href = u;"),
        "self.zl_antiframe = u;"
    );
}
