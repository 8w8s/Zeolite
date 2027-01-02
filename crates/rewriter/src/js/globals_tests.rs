use super::*;

const ROUTED_EVAL: &str = "(typeof __zlIEval === \"function\" ? __zlIEval : eval)";

fn rw(js: &str) -> String {
    rewrite_globals(js)
}

#[test]
fn page_mode_ancestor_reads_fold_to_self() {
    let rwf = rewrite_globals_frame;
    let rws = rewrite_globals_sentinel;
    assert_eq!(
        rw("var t = top; if (t !== self) x();"),
        "var t = self; if (t !== self) x();"
    );
    assert_eq!(
        rw("if (top !== self) bust();"),
        "if (self !== self) bust();"
    );
    assert_eq!(rw("var p = parent.location;"), "var p = __zl;");
    assert_eq!(
        rw("var l = top.location.pathname;"),
        "var l = __zl.pathname;"
    );
    assert_eq!(
        rw("var t = self.top; var u = globalThis.parent;"),
        "var t = self; var u = self;"
    );
    assert_eq!(rw(r#"var b = window["top"];"#), r#"var b = self;"#);
    assert_eq!(
        rw("var t = globalThis.top; var f = t === window;"),
        "var t = self; var f = t === window;"
    );
    // shadowed locals never rename
    assert_eq!(
        rw("function f(top, parent) { return top + parent; }"),
        "function f(top, parent) { return top + parent; }"
    );
    // writes/deletes stay native
    assert_eq!(rw("top.location = x;"), "top.location = x;");
    assert_eq!(rw("delete top;"), "delete top;");
    // object keys, shorthand values and labels are not references
    assert_eq!(
        rw("var o = {top: 1}; var s = {top}; top: while (1) break top;"),
        "var o = {top: 1}; var s = {top}; top: while (1) break top;"
    );
    // frame and sentinel realms keep the honest answer
    assert_eq!(rwf("var t = top;"), "var t = top;");
    assert_eq!(rws("var t = top;"), "var t = __zlAnc;");
}

#[test]
fn ast_targets_stay_native_through_comments_and_parentheses() {
    for js in [
        "++window.location;",
        "[window.location] = xs;",
        "for (window.location of xs) {}",
        "window.location\u{a0}= next;",
        "--document.URL;",
        "++window['location'];",
        "delete /* gap */ window.location;",
        "delete (window.location);",
        "delete ((document['URL']));",
        "(window.location) = next;",
        "window.location /* gap */ += next;",
        "delete /* gap */ location;",
    ] {
        assert_eq!(rw(js), js, "{js}");
    }
}

#[test]
fn reads_inside_assignment_and_delete_targets_still_rewrite() {
    assert_eq!(rw("window[location.href] = x;"), "window[__zl.href] = x;");
    assert_eq!(
        rw("delete window[location.href];"),
        "delete window[__zl.href];"
    );
    assert_eq!(rw("++window.location.href;"), "++__zl.href;");
}

#[test]
fn bare_reads_rename() {
    assert_eq!(
        rw("const p = location.pathname;"),
        "const p = __zl.pathname;"
    );
    assert_eq!(rw("var h = location.hash;"), "var h = __zl.hash;");
}

#[test]
fn receiver_members_rename() {
    for obj in ["window", "self", "globalThis", "document", "top", "parent"] {
        let js = format!("var p = {obj}.location.pathname;");
        assert_eq!(rw(&js), "var p = __zl.pathname;", "{js}");
    }

    assert_eq!(
        rw("var o = window.location.origin;"),
        "var o = __zl.origin;"
    );
}

#[test]
fn frame_mode_routes_top_parent_through_helper() {
    let rwf = rewrite_globals_frame;
    assert_eq!(
        rwf("var p = top.location.pathname;"),
        "var p = __zlAncLoc(top).pathname;"
    );
    assert_eq!(
        rwf("var p = parent.location.href;"),
        "var p = __zlAncLoc(parent).href;"
    );
    assert_eq!(rwf("top['location'].origin"), "__zlAncLoc(top).origin");
    assert_eq!(rwf("parent['location'].href"), "__zlAncLoc(parent).href");
    assert_eq!(rwf("var p = location.pathname;"), "var p = __zl.pathname;");
    assert_eq!(
        rwf("var p = window.location.pathname;"),
        "var p = __zl.pathname;"
    );
    assert_eq!(
        rwf("var p = document.location.pathname;"),
        "var p = __zl.pathname;"
    );
    assert_eq!(rwf("var u = document.URL;"), "var u = __zl.href;");
    assert_eq!(
        rwf("if (top.location === location) {}"),
        "if (__zlAncLoc(top) === __zl) {}"
    );
    assert_eq!(
        rwf("if (parent.location === location) {}"),
        "if (__zlAncLoc(parent) === __zl) {}"
    );
    // page mode is unchanged.
    assert_eq!(
        rw("var p = top.location.pathname;"),
        "var p = __zl.pathname;"
    );
}

#[test]
fn frame_mode_ancestor_location_reads_route_to_helper() {
    let rwf = rewrite_globals_frame;
    assert_eq!(
        rwf("this.ea=this.da.location!=this.da.parent.location&&!1;"),
        r#"this.ea=this.da[Symbol.for("__zlLocation")]!=__zlAncLoc(this.da.parent)&&!1;"#
    );
    assert_eq!(
        rwf("var h = w.top.location.href;"),
        "var h = __zlAncLoc(w.top).href;"
    );
    assert_eq!(
        rwf("var h = x.parent.location;"),
        "var h = __zlAncLoc(x.parent);"
    );
    assert_eq!(
        rwf("var h = window.parent.location.href;"),
        "var h = __zlAncLoc(window.parent).href;"
    );
    assert_eq!(
        rwf(r#"var p = location.href; var h = x["parent"]["location"];"#),
        r#"var p = __zl.href; var h = __zlAncLoc(x["parent"]);"#
    );
    assert_eq!(
        rwf(r#"e["top.location"]=zia(top.location);"#),
        r#"e["top.location"]=zia(__zlAncLoc(top));"#
    );
    assert_eq!(
        rwf(r#"var h = top["location"].href;"#),
        r#"var h = __zlAncLoc(top).href;"#
    );
    assert_eq!(
        rwf("function f(a){try{return a.top.location.href!==void 0}catch(c){return!1}}"),
        "function f(a){try{return __zlAncLoc(a.top).href!==void 0}catch(c){return!1}}"
    );
    // writes and deletes keep their native receivers
    assert_eq!(rwf("top.location = u;"), "top.location = u;");
    assert_eq!(rwf("top.location.href = u;"), "top.location.href = u;");
    // a shadowed top/parent local never wraps
    let js = "var top = {location:{href:1}}; top.location.href;";
    assert_eq!(rwf(js), js);
    assert_eq!(
        rwf("var w = self; var p = w.location.pathname;"),
        r#"var w = self; var p = w[Symbol.for("__zlLocation")].pathname;"#
    );
    assert_eq!(
        rwf("var h = (0,l.A)().location.href;"),
        r#"var h = (0,l.A)()[Symbol.for("__zlLocation")].href;"#
    );
    assert_eq!(
        rw("var h = x.parent.location;"),
        r#"var h = x.parent[Symbol.for("__zlLocation")];"#
    );
    assert_eq!(
        rewrite_globals_sentinel("var h = x.parent.location;"),
        r#"var h = x.parent[Symbol.for("__zlLocation")];"#
    );
    assert_eq!(
        rwf("var w=window;w.parent.location=u;"),
        "var w=window;self.zl_antiframe=u;"
    );
}

#[test]
fn shadowed_locals_stay_native() {
    let js = "function f(location) { return location.pathname; }";
    assert_eq!(rw(js), js);
    let js2 = "var location = 1; location.pathname;";
    assert_eq!(rw(js2), js2);
}

#[test]
fn writes_stay_native() {
    assert_eq!(rw("location = '/x';"), "location = '/x';");
    assert_eq!(rw("window.location = '/x';"), "window.location = '/x';");
    assert_eq!(rw("top.location = self.location;"), "top.location = __zl;");

    // renames the read: the proxy receives the href set.
    assert_eq!(rw("location.href = '/x';"), "__zl.href = '/x';");
}

#[test]
fn member_writes_rename_to_the_view() {
    // hash/search/pathname writes reach the vloc setters.
    assert_eq!(rw("location.hash = '#x';"), "__zl.hash = '#x';");
    assert_eq!(rw("location.search = '?q=1';"), "__zl.search = '?q=1';");
    assert_eq!(rw("location.pathname = '/y';"), "__zl.pathname = '/y';");
    assert_eq!(rw("window.location.hash = '#x';"), "__zl.hash = '#x';");
}

#[test]
fn comment_gap_before_assignment_stays_native() {
    // the write peek must skip comments.
    assert_eq!(
        rw("window.location /* c */ = '/x';"),
        "window.location /* c */ = '/x';"
    );
    assert_eq!(
        rw("window.location // c\n= '/x';"),
        "window.location // c\n= '/x';"
    );

    assert_eq!(
        rw("var p = window.location /* c */.pathname;"),
        "var p = __zl /* c */.pathname;"
    );
}

#[test]
fn property_delete_tail_is_not_the_keyword() {
    // ".delete" is a property access, not the operator.
    assert_eq!(rw("o.delete\nwindow.location.href"), "o.delete\n__zl.href");
}

#[test]
fn document_url_reflection_renames() {
    assert_eq!(
        rw("document.URL!==location.href&&(location.href=location.href);"),
        "__zl.href!==__zl.href&&(__zl.href=__zl.href);"
    );
    assert_eq!(rw("var u = document.URL;"), "var u = __zl.href;");
    assert_eq!(rw("var u = document.documentURI;"), "var u = __zl.href;");
    // document.baseURI renames to the virtual base view.
    assert_eq!(rw("var b = document.baseURI;"), "var b = __zl.baseURI;");
    assert_eq!(rw("var b = document['baseURI'];"), "var b = __zl.baseURI;");
    // writes, deletes and update targets stay native
    assert_eq!(rw("document.baseURI = '/x';"), "document.baseURI = '/x';");
    assert_eq!(rw("delete document.baseURI;"), "delete document.baseURI;");
    assert_eq!(rw("document.baseURI++;"), "document.baseURI++;");
    // a shadowed local document binding never renames
    let js = "function f(document) { return document.baseURI; }";
    assert_eq!(rw(js), js);
    // a deeper chain keeps the tail.
    assert_eq!(
        rw("document.URL.startsWith('x');"),
        "__zl.href.startsWith('x');"
    );
}

#[test]
fn document_domain_renames_to_virtual_hostname() {
    assert_eq!(rw("var d = document.domain;"), "var d = __zl.hostname;");
    assert_eq!(
        rw("document.domain===document.domain;"),
        "__zl.hostname===__zl.hostname;"
    );
    assert_eq!(rw("document.domain = 'x';"), "document.domain = 'x';");
    assert_eq!(rw("delete document.domain;"), "delete document.domain;");
    // a shadowed local document binding never renames.
    let js = "function f(document) { return document.domain; }";
    assert_eq!(rw(js), js);
}

#[test]
fn document_url_writes_and_shadows_stay_native() {
    assert_eq!(rw("document.URL = '/x';"), "document.URL = '/x';");
    assert_eq!(rw("delete document.URL;"), "delete document.URL;");
    assert_eq!(rw("document.URL++;"), "document.URL++;");
    // window.URL / globalThis.URL are the URL constructor.
    assert_eq!(rw("var U = window.URL;"), "var U = window.URL;");
    assert_eq!(rw("var U = globalThis.URL;"), "var U = globalThis.URL;");
    // a shadowed local document is not the global.
    let js = "function f(document) { return document.URL; }";
    assert_eq!(rw(js), js);
}

#[test]
fn comparisons_are_not_writes() {
    assert_eq!(
        rw("if (window.location == null) x();"),
        "if (__zl == null) x();"
    );
    assert_eq!(rw("a = location !== b;"), "a = __zl !== b;");
}

#[test]
fn delete_stays_native() {
    assert_eq!(rw("delete window.location;"), "delete window.location;");
}

#[test]
fn update_targets_stay_native() {
    // location++ is nonsense but must not become __zl++.
    let js = "location++; window.location++;";
    assert_eq!(rw(js), js);
}

#[test]
fn other_receivers_dispatch_to_the_runtime_key() {
    // unchanged while alias receivers reach the virtual view.
    assert_eq!(
        rw("var p = x.location.pathname;"),
        "var p = x[Symbol.for(\"__zlLocation\")].pathname;"
    );
}

#[test]
fn computed_non_literal_stays_native() {
    // unknowable at rewrite time.
    let js = "var q = window[key]; var r = window[0];";
    assert_eq!(rw(js), js);
}

#[test]
fn computed_string_literal_renames() {
    // meaning as the static form.
    assert_eq!(rw("var q = window['location'];"), "var q = __zl;");
    assert_eq!(rw("var q = window[\"location\"];"), "var q = __zl;");
    assert_eq!(rw("var q = globalThis['location'];"), "var q = __zl;");
    assert_eq!(rw("var u = document['URL'];"), "var u = __zl.href;");
    assert_eq!(rw("var u = document['documentURI'];"), "var u = __zl.href;");
    // writes and deletes keep the native receiver.
    assert_eq!(
        rw("window['location'] = '/x';"),
        "window['location'] = '/x';"
    );
    assert_eq!(
        rw("delete window['location'];"),
        "delete window['location'];"
    );
    // a shadowed local document is not the global.
    let js = "function f(document) { return document['URL']; }";
    assert_eq!(rw(js), js);
}

#[test]
fn computed_folded_keys_rename() {
    assert_eq!(
        rw("var p = location.href; var q = window['loc'+'ation'];"),
        "var p = __zl.href; var q = __zl;"
    );
    assert_eq!(
        rw("var p = location.href; var q = window['loca'+'tion'].hostname;"),
        "var p = __zl.href; var q = __zl.hostname;"
    );
    assert_eq!(
        rw("var p = location.href; var q = globalThis[\"loca\"+\"tion\"];"),
        "var p = __zl.href; var q = __zl;"
    );
    // A three-way concat folds through the left-leaning tree.
    assert_eq!(
        rw("var p = location.href; var q = window['lo'+'ca'+'tion'];"),
        "var p = __zl.href; var q = __zl;"
    );
    // A parenthesized literal folds too.
    assert_eq!(
        rw("var p = location.href; var q = window[('location')];"),
        "var p = __zl.href; var q = __zl;"
    );
    // A no-substitution template literal key folds.
    let tick = char::from_u32(0x60).unwrap();
    let js = format!("var p = location.href; var q = window[{tick}location{tick}];");
    assert_eq!(rw(&js), "var p = __zl.href; var q = __zl;");
    // The document reflections fold on the same key set.
    assert_eq!(
        rw("var p = document.URL; var u = document['doc'+'umentURI'];"),
        "var p = __zl.href; var u = __zl.href;"
    );
    assert_eq!(
        rw("var p = document.URL; var b = document['base'+'URI'];"),
        "var p = __zl.href; var b = __zl.baseURI;"
    );

    assert_eq!(
        rw("var p = location.href; window['loc'+'ation'] = '/x';"),
        "var p = __zl.href; window['loc'+'ation'] = '/x';"
    );
}

#[test]
fn computed_keys_with_runtime_parts_stay_native() {
    // rewrite time and keeps the native receiver.
    assert_eq!(
        rw("var p = location.href; var q = window[x+'ation'];"),
        "var p = __zl.href; var q = window[x+'ation'];"
    );
    assert_eq!(
        rw("var p = location.href; var q = window['loc'+k];"),
        "var p = __zl.href; var q = window['loc'+k];"
    );
    // A substituted template literal is not constant.
    let tick = char::from_u32(0x60).unwrap();
    let js = format!("var p = location.href; var q = window[{tick}loc${{k}}{tick}];");
    assert_eq!(rw(&js), js.replace("location.href", "__zl.href"));
}

#[test]
fn fully_split_only_body_stays_behind_the_token_fast_path() {
    let js = "var q = window['loc'+'ation'].hostname;";
    assert_eq!(rw(js), js);
}

#[test]
fn optional_chaining_renames() {
    assert_eq!(rw("var p = window?.location;"), "var p = __zl;");
    assert_eq!(rw("var p = location?.pathname;"), "var p = __zl?.pathname;");
    assert_eq!(rw("var p = window?.location?.href;"), "var p = __zl?.href;");
}

#[test]
fn destructuring_nested_and_calls_rename() {
    assert_eq!(
        rw("const { pathname } = location;"),
        "const { pathname } = __zl;"
    );
    assert_eq!(
        rw("var n = location.pathname.substring(0, 1);"),
        "var n = __zl.pathname.substring(0, 1);"
    );
    assert_eq!(
        rw("var s = location.toString();"),
        "var s = __zl.toString();"
    );
    // destructuring FROM the receiver is the shorthand limit:

    assert_eq!(
        rw("const { location } = window;"),
        "const { location } = window;"
    );
}

#[test]
fn shorthand_stays_native() {
    let js = "var o = { location }; var o2 = { location, b: 1 };";
    assert_eq!(rw(js), js);
}

#[test]
fn template_substitutions_rename() {
    let tick = char::from_u32(0x60).unwrap();
    let mut js = String::from("var t = ");
    js.push(tick);
    js.push_str("a $");
    js.push_str("{location.hash} b");
    js.push(tick);
    js.push(';');
    let want = js.replace("location.hash", "__zl.hash");
    assert_eq!(rw(&js), want);
}

#[test]
fn script_only_syntax_parses() {
    assert_eq!(
        rw("with (o) { var p = location.pathname; }"),
        "with (o) { var p = __zl.pathname; }"
    );
}

#[test]
fn parse_failures_fall_back_unchanged() {
    let js = "var x = ; location.pathname";
    assert_eq!(rw(js), js);
}

#[test]
fn no_location_token_is_untouched() {
    let js = "var a = 1; var b = a + 2;";
    assert_eq!(rw(js), js);
}

#[test]
fn comments_and_strings_do_not_rename() {
    let js = "var s = 'location.pathname'; // location.href";
    assert_eq!(rw(js), js);
}

#[test]
fn regex_bodies_do_not_rename() {
    let js = "var re = /location.pathname/;";
    assert_eq!(rw(js), js);
}

#[test]
fn eval_program_strings_stay_native_in_the_renamer() {
    let js = "eval('location.pathname');";
    assert_eq!(rw(js), js);
}

#[test]
fn eval_call_sites_wrap_the_first_argument_only() {
    let e = rewrite_eval_calls;
    assert_eq!(e("eval(a);"), "eval(__zlRG(a));");
    assert_eq!(e("eval(a, b, c);"), "eval(__zlRG(a), b, c);");

    assert_eq!(e("eval(__zlRG(a));"), "eval(__zlRG(a));");
    assert_eq!(
        e(&e("eval(a, b); eval(eval(c));")),
        e("eval(a, b); eval(eval(c));")
    );
    assert_eq!(e("x = eval(y + z);"), "x = eval(__zlRG(y + z));");
    assert_eq!(
        e("function f(p) { return eval(p); }"),
        "function f(p) { return eval(__zlRG(p)); }"
    );
    // nested sites wrap independently, innermost first
    assert_eq!(e("eval(eval(x));"), "eval(__zlRG(eval(__zlRG(x))));");
}

#[test]
fn eval_wrap_routes_indirect_expressions_and_skips_non_global_receivers() {
    let e = rewrite_eval_calls;
    // window-ish member callees wrap the first argument
    assert_eq!(e("window.eval(x);"), "window.eval(__zlRG(x));");
    assert_eq!(e("self.eval(x);"), "self.eval(__zlRG(x));");
    assert_eq!(
        e("frame.contentWindow.eval(x);"),
        "frame.contentWindow.eval(__zlRG(x));"
    );
    assert_eq!(
        e("frame.contentDocument.eval(x);"),
        "frame.contentDocument.eval(__zlRG(x));"
    );
    assert_eq!(e("window.eval(__zlRG(x));"), "window.eval(__zlRG(x));");
    // arbitrary receivers stay native
    assert_eq!(e("o.eval(x);"), "o.eval(x);");
    assert_eq!(e("a.b.eval(x);"), "a.b.eval(x);");
    assert_eq!(e("a.b?.eval(x);"), "a.b?.eval(x);");
    // indirect expression references use the rewriting eval wrapper when present
    assert_eq!(e("(0, eval)(x);"), format!("(0, {ROUTED_EVAL})(x);"));
    assert_eq!(e("eval?.(x);"), format!(";{ROUTED_EVAL}?.(x);"));
    assert_eq!(e("eval(...a);"), "eval(...a);");
    assert_eq!(
        e("var v = eval; v(x);"),
        format!("var v = {ROUTED_EVAL}; v(x);")
    );
    assert_eq!(
        e("var o = { eval };"),
        format!("var o = {{ eval: {ROUTED_EVAL} }};")
    );
    for js in [
        "(0, eval)(x);",
        "eval?.(x);",
        "var v = eval; v(x);",
        "var o = { eval };",
    ] {
        let once = e(js);
        assert_eq!(e(&once), once, "{js}");
    }
    // shadowed bindings, writes, deletes, and empty direct calls stay native
    assert_eq!(
        e("function f(eval) { return eval(x); }"),
        "function f(eval) { return eval(x); }"
    );
    assert_eq!(e("var eval = g; eval(x);"), "var eval = g; eval(x);");
    assert_eq!(e("eval = g;"), "eval = g;");
    assert_eq!(e("delete eval;"), "delete eval;");
    assert_eq!(e("eval();"), "eval();");
    assert_eq!(e("window.eval(...a);"), "window.eval(...a);");
    assert_eq!(
        e("var v = window.eval; v(x);"),
        "var v = window.eval; v(x);"
    );
}

#[test]
fn eval_fallback_lookalike_is_rewritten_and_genuine_fallback_is_stable() {
    let e = rewrite_eval_calls;
    let lookalike = "var e=(typeof __zlIEval === \"x\" ? __zlIEval : eval);";
    let once = e(lookalike);
    assert_eq!(
        once,
        format!("var e=(typeof __zlIEval === \"x\" ? __zlIEval : {ROUTED_EVAL});")
    );
    assert_eq!(e(&once), once);
    let genuine = format!("var e={ROUTED_EVAL};");
    assert_eq!(e(&genuine), genuine);
}

#[test]
fn eval_wrap_preserves_parenthesized_wrapped_argument() {
    let js = "eval((__zlRG(x)));";
    assert_eq!(rewrite_eval_calls(js), js);
    assert_eq!(rewrite_globals_dynamic(js, true, true), js);
    let nested = "eval(((__zlRG(x))));";
    assert_eq!(rewrite_eval_calls(nested), nested);
}

#[test]
fn stmt_initial_fallback_preserves_asi() {
    let e = rewrite_eval_calls;
    let r = ROUTED_EVAL;
    assert_eq!(e("var g = foo\neval;"), format!("var g = foo\n;{r};"));
    assert_eq!(e("foo\neval?.(x);"), format!("foo\n;{r}?.(x);"));
    assert_eq!(
        e("foo\neval.call(null, x);"),
        format!("foo\n;{r}.call(null, x);")
    );
    assert_eq!(e("if (x)\neval;"), format!("if (x)\n{r};"));
    let once = e("var g = foo\neval;");
    assert_eq!(e(&once), once);
}

#[test]
fn eval_wrap_preserves_parenthesized_direct_calls_and_deletes() {
    let e = rewrite_eval_calls;
    assert_eq!(e("(eval)(x);"), "(eval)(__zlRG(x));");
    assert_eq!(e("((eval))(x);"), "((eval))(__zlRG(x));");
    assert_eq!(e("(window.eval)(x);"), "(window.eval)(__zlRG(x));");
    assert_eq!(e("(eval)(...a);"), "(eval)(...a);");
    assert_eq!(e("delete (eval);"), "delete (eval);");
}

#[test]
fn eval_wrap_output_still_parses_and_composes() {
    let src = "var p = location.pathname; var r = eval('location.pathname');";
    let renamed = rw(src);
    assert_eq!(
        renamed,
        "var p = __zl.pathname; var r = eval('location.pathname');"
    );
    let wrapped = rewrite_eval_calls(&renamed);
    assert_eq!(
        wrapped,
        "var p = __zl.pathname; var r = eval(__zlRG('location.pathname'));"
    );
}

#[test]
fn eval_wrap_fail_closed_on_parse_errors_and_size() {
    let js = "var x = ; eval(y)";
    assert_eq!(rewrite_eval_calls(js), js);
    let big = format!("{}eval(x);", "x".repeat(MAX_BYTES));
    assert_eq!(rewrite_eval_calls(&big), big);
}

#[test]
fn receivers_shadowed_stay_native() {
    // location, and the scope-resolved check keeps it native.
    let js = "function w(window) { return window.location.pathname; }";
    assert_eq!(rw(js), js);
}

#[test]
fn large_entry_bundles_still_rewrite_location_reads() {
    // boundary is pinned at absolute literals, never MAX_BYTES.
    let filler = "var a=1;".repeat(360_000); // 2.52 MiB
    let js = format!("{filler}var o = window.location.origin;");
    assert!(js.len() > 2 * 1024 * 1024);
    let (out, reason) = rewrite_with_reason(&js, MAX_BYTES);
    assert_eq!(reason, "rewritten");
    assert!(out.contains("__zl.origin"), "location read not renamed");

    let near = format!(
        "{}
var o = window.location.origin;",
        "x".repeat(4 * 1024 * 1024 - 80)
    );
    let (_, reason) = rewrite_with_reason(&near, MAX_BYTES);
    assert_eq!(reason, "rewritten");
    // Just outside: size-cap, body unchanged, runtime seams own it.
    let over = format!(
        "{}
var o = window.location.origin;",
        "x".repeat(4 * 1024 * 1024)
    );
    let (out2, reason) = rewrite_with_reason(&over, MAX_BYTES);
    assert_eq!(reason, "size-cap");
    assert_eq!(out2, over);
}

#[test]
fn alias_receiver_reads_dispatch() {
    assert_eq!(
        rw("var w = window; var p = w.location.pathname;"),
        "var w = window; var p = w[Symbol.for(\"__zlLocation\")].pathname;"
    );
    assert_eq!(
        rw("var h = s.location.href;"),
        "var h = s[Symbol.for(\"__zlLocation\")].href;"
    );

    // key expression only.
    assert_eq!(
        rw("var o = s['location'].origin;"),
        "var o = s[Symbol.for(\"__zlLocation\")].origin;"
    );
    assert_eq!(
        rw("var p = location.href; var o = s['loc'+'ation'].origin;"),
        "var p = __zl.href; var o = s[Symbol.for(\"__zlLocation\")].origin;"
    );
    assert_eq!(
        rewrite_globals_frame("var w = self; var p = w.location.pathname;"),
        "var w = self; var p = w[Symbol.for(\"__zlLocation\")].pathname;"
    );

    // runtime dispatch owns the receiver check.
    assert_eq!(
        rw("function f(w) { return w.location.href; }"),
        "function f(w) { return w[Symbol.for(\"__zlLocation\")].href; }"
    );
}

#[test]
fn non_identifier_receiver_location_reads_dispatch() {
    assert_eq!(
        rw("var h = (0,l.A)().location.href;"),
        "var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
    );
    assert_eq!(
        rw("var p = (0,l.A)().location.pathname;"),
        "var p = (0,l.A)()[Symbol.for(\"__zlLocation\")].pathname;"
    );
    // member-chain and parenthesized receivers, same arm.
    assert_eq!(
        rw("var h = getWin().location.href;"),
        "var h = getWin()[Symbol.for(\"__zlLocation\")].href;"
    );
    assert_eq!(
        rw("var h = (getWin()).location.href;"),
        "var h = (getWin())[Symbol.for(\"__zlLocation\")].href;"
    );
    // the folded-key bracket form on a call receiver too.
    assert_eq!(
        rw("var p = location.href; var h = (0,l.A)()['loc'+'ation'].href;"),
        "var p = __zl.href; var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
    );
    assert_eq!(
        rw("(0,l.A)().location = '/x';"),
        "(0,l.A)().location = '/x';"
    );
    assert_eq!(
        rw("delete (0,l.A)().location;"),
        "delete (0,l.A)().location;"
    );
    assert_eq!(rw("(0,l.A)().location++;"), "(0,l.A)().location++;");

    assert_eq!(
        rw("var p = (0,l.A)?.().location;"),
        "var p = (0,l.A)?.()[Symbol.for(\"__zlLocation\")];"
    );
    assert_eq!(rw("var p = f()?.location;"), "var p = f()?.location;");

    // rewrites identically there.
    assert_eq!(
        rewrite_globals_frame("var h = (0,l.A)().location.href;"),
        "var h = (0,l.A)()[Symbol.for(\"__zlLocation\")].href;"
    );
}

#[test]
fn alias_receiver_targets_and_chains_stay_native() {
    assert_eq!(rw("s.location = '/x';"), "s.location = '/x';");
    assert_eq!(rw("s['location'] = '/x';"), "s['location'] = '/x';");
    assert_eq!(rw("delete s.location;"), "delete s.location;");
    assert_eq!(rw("delete s['location'];"), "delete s['location'];");
    assert_eq!(rw("s.location++;"), "s.location++;");
    assert_eq!(rw("var p = s?.location;"), "var p = s?.location;");
    assert_eq!(rw("var p = s?.['location'];"), "var p = s?.['location'];");
    let js = "function w(window) { return window.location.pathname; }";
    assert_eq!(rw(js), js);
}

fn rws(js: &str) -> String {
    rewrite_globals_sentinel(js)
}

#[test]
fn sentinel_mode_renames_bare_ancestor_reads_to_the_stand_in() {
    assert_eq!(
        rws("var p = top.location.pathname;"),
        "var p = __zlAnc.location.pathname;"
    );
    assert_eq!(
        rws("var p = parent.location.href;"),
        "var p = __zlAnc.location.href;"
    );
    assert_eq!(rws("top['location'].origin"), "__zlAnc['location'].origin");
    assert_eq!(rws("parent['location'].href"), "__zlAnc['location'].href");
    // member reads on the global receivers rename wholesale.
    assert_eq!(rws("var t = window.top;"), "var t = __zlAnc;");
    assert_eq!(rws("var p = self.parent;"), "var p = __zlAnc;");
    assert_eq!(
        rws("var p = globalThis.top.document;"),
        "var p = __zlAnc.document;"
    );
    assert_eq!(rws("var t = window['top'];"), "var t = __zlAnc;");
    // bare comparisons rename to ONE identifier: top === parent

    assert_eq!(rws("if (top === parent) {}"), "if (__zlAnc === __zlAnc) {}");
    assert_eq!(
        rws("if (window.top !== window.self) {}"),
        "if (__zlAnc !== window.self) {}"
    );
}

#[test]
fn sentinel_mode_keeps_the_frame_detection_identity_false() {
    // THE run-16 constraint: top.location === location must stay

    // output, never the same one twice.
    assert_eq!(
        rws("if (top.location === location) {}"),
        "if (__zlAnc.location === __zl) {}"
    );
    assert_eq!(
        rws("if (parent.location === location) {}"),
        "if (__zlAnc.location === __zl) {}"
    );
    assert_eq!(
        rws("if (window.top.location === self.location) {}"),
        "if (__zlAnc[Symbol.for(\"__zlLocation\")] === __zl) {}"
    );
}

#[test]
fn sentinel_mode_writes_deletes_and_shadowed_locals_stay_native() {
    assert_eq!(rws("top.location = '/x';"), "top.location = '/x';");
    assert_eq!(rws("window.top = x;"), "window.top = x;");
    assert_eq!(rws("delete window.top;"), "delete window.top;");
    assert_eq!(rws("window.top++;"), "window.top++;");
    let js = "function f(top) { return top.location.pathname; }";
    assert_eq!(rws(js), js);
    let js2 = "function f(parent) { return parent.location.href; }";
    assert_eq!(rws(js2), js2);
    // shorthand: renaming the value would change the key.
    assert_eq!(rws("var o = { top };"), "var o = { top };");
}

#[test]
fn page_mode_renames_and_frame_mode_wraps_ancestors() {
    assert_eq!(
        rw("var p = top.location.pathname;"),
        "var p = __zl.pathname;"
    );
    assert_eq!(
        rewrite_globals_frame("var p = top.location.pathname;"),
        "var p = __zlAncLoc(top).pathname;"
    );
    assert_eq!(
        rewrite_globals_frame("var t = window.top;"),
        "var t = window.top;"
    );
    assert_eq!(rws("var p = location.pathname;"), "var p = __zl.pathname;");
    assert_eq!(rws("var u = document.URL;"), "var u = __zl.href;");
}

#[test]
fn function_bodies_with_top_level_return_rename() {
    assert_eq!(rws("return location.hostname;"), "return __zl.hostname;");
    assert_eq!(
        rewrite_globals_frame("return location.hostname;"),
        "return __zl.hostname;"
    );
    assert_eq!(
        rws("return top.location.hostname;"),
        "return __zlAnc.location.hostname;"
    );
    assert_eq!(rw("return top.location.hostname;"), "return __zl.hostname;");
    assert_eq!(
        rw("return location.ancestorOrigins.length;"),
        "return __zl.ancestorOrigins.length;"
    );
}

#[cfg(test)]
mod origin_tests {
    use super::*;

    fn rw(js: &str) -> String {
        rewrite_globals(js)
    }

    #[test]
    fn window_self_globalthis_origin_renames() {
        assert_eq!(
            rewrite_globals("var o = window.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = self.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = globalThis.origin;"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("window.origin===location.origin;"),
            "__zl.origin===__zl.origin;"
        );
    }

    #[test]
    fn bracket_and_folded_origin_keys_rename() {
        assert_eq!(
            rewrite_globals("var o = window['origin'];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = self[\"origin\"];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var o = globalThis['origin'];"),
            "var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var o = window['ori'+'gin'];"),
            "var p = __zl.href; var o = __zl.origin;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var o = window['o'+'rigin'].host;"),
            "var p = __zl.href; var o = __zl.origin.host;"
        );
        // writes, deletes and update targets stay native.
        assert_eq!(
            rewrite_globals("window['origin'] = 'x';"),
            "window['origin'] = 'x';"
        );
        assert_eq!(
            rewrite_globals("delete window['origin'];"),
            "delete window['origin'];"
        );
        assert_eq!(
            rewrite_globals("window['origin']++;"),
            "window['origin']++;"
        );
        // a shadowed receiver local never renames.
        let js = "function f(window) { return window['origin']; }";
        assert_eq!(rewrite_globals(js), js);
        // document has no own origin member: not renamed.
        let js = "var o = document['origin'];";
        assert_eq!(rewrite_globals(js), js);
    }

    #[test]
    fn bracket_and_folded_domain_keys_rename() {
        assert_eq!(
            rewrite_globals("var d = document['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = self['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = window['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var d = globalThis['domain'];"),
            "var d = __zl.hostname;"
        );
        assert_eq!(
            rewrite_globals("var p = location.href; var d = self['dom'+'ain'];"),
            "var p = __zl.href; var d = __zl.hostname;"
        );
        // writes, deletes and update targets stay native.
        assert_eq!(
            rewrite_globals("document['domain'] = 'x';"),
            "document['domain'] = 'x';"
        );
        assert_eq!(
            rewrite_globals("delete window['domain'];"),
            "delete window['domain'];"
        );
        // a shadowed receiver local never renames.
        let js = "function f(self) { return self['domain']; }";
        assert_eq!(rewrite_globals(js), js);
    }

    #[test]
    fn folded_only_origin_body_stays_behind_the_token_fast_path() {
        let js = "var o = window['ori'+'gin'];";
        assert_eq!(rewrite_globals(js), js);
    }

    #[test]
    fn msft_alias_frame_buster_folds_and_sinks() {
        let js = concat!(
            "!function(){var e=window,o=e.document,i=e.$Config||{};",
            "if(e.self===e.top){o&&o.body&&(o.body.style.display=\"block\")}",
            "else if(!i.allowFrame){try{var s=e.self.location.href;",
            "e.top.location=s}catch(t){}}}();"
        );
        let out = rw(js);
        assert!(out.contains("if(self===self)"), "guard not folded: {out}");
        assert!(!out.contains("e.self===e.top"), "guard survived: {out}");
        assert!(out.contains("self.zl_antiframe=s"), "write not sunk: {out}");
        assert!(
            out.contains("e.self[Symbol.for(\"__zlLocation\")].href"),
            "read lost dispatch: {out}"
        );
    }

    #[test]
    fn alias_frame_guards_fold_both_orders_and_ops() {
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.top!==e.self){bust()}"),
            "var t=__zl.href;var e=window;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var w=window;if(w.parent==w.self){bust()}"),
            "var t=__zl.href;var w=window;if(self==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var w=window;if(w.top!==self){bust()}"),
            "var t=__zl.href;var w=window;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;if(globalThis.self!==globalThis.top){bust()}"),
            "var t=__zl.href;if(self!==self){bust()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if((e.self)===(e.top)){bust()}"),
            "var t=__zl.href;var e=window;if(self===self){bust()}"
        );
    }

    #[test]
    fn non_alias_and_shadowed_guards_stay_native() {
        assert_eq!(
            rw("var t=location.href;var e={self:1,top:2};if(e.self===e.top){f()}"),
            "var t=__zl.href;var e={self:1,top:2};if(e.self===e.top){f()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;function g(e){return e.self===e.top}"),
            "var t=__zl.href;var e=window;function g(e){return e.self===e.top}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.name===e.top){f()}"),
            "var t=__zl.href;var e=window;if(e.name===e.top){f()}"
        );
        assert_eq!(
            rw("var t=location.href;var e=window;if(e.self===document.body){f()}"),
            "var t=__zl.href;var e=window;if(e.self===document.body){f()}"
        );
    }

    #[test]
    fn alias_cross_frame_writes_sink() {
        assert_eq!(
            rw("var w=window;w.top.location=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
        assert_eq!(
            rw("var w=window;w.parent.location.href=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
        assert_eq!(
            rw("var w=window;delete w.top.location;"),
            "var w=window;delete self.zl_antiframe;"
        );
        assert_eq!(
            rw("var w=window;var h=w.top.location.href;"),
            "var w=window;var h=w.top[Symbol.for(\"__zlLocation\")].href;"
        );
        assert_eq!(
            rw("var w=window;w.location='/x';"),
            "var w=window;w.location='/x';"
        );
    }

    #[test]
    fn frame_mode_keeps_alias_guards_honest_but_sinks_writes() {
        let rwf = rewrite_globals_frame;
        assert_eq!(
            rwf("var t=location.href;var e=window;if(e.self!==e.top){bust()}"),
            "var t=__zl.href;var e=window;if(e.self!==e.top){bust()}"
        );
        assert_eq!(
            rwf("var w=window;w.top.location=u;"),
            "var w=window;self.zl_antiframe=u;"
        );
    }

    #[test]
    fn folded_output_still_parses() {
        let src =
            "var e=window;if(e.self===e.top){eval(x)}else{e.top.location=e.self.location.href}";
        let out = rw(src);
        assert_eq!(
            rewrite_eval_calls(&out),
            out.replace("eval(x)", "eval(__zlRG(x))")
        );
    }

    #[test]
    fn dynamic_mode_wraps_computed_keys_and_static_eval_ancestors() {
        let out = rewrite_globals_dynamic(
            "var a=o[k];var b=o[0];delete o[k];var c=p.eval(x);var d=eval(y);",
            false,
            false,
        );
        assert_eq!(
        out,
        "var a=o[__zlP((k),o)];var b=o[0];delete o[k];var c=p[Symbol.for(\"__zlEval\")](x);var d=eval(__zlRG(y));"
    );
    }

    #[test]
    fn dynamic_mode_preserves_direct_eval_scope_and_routes_indirect_references() {
        let out = rewrite_globals_dynamic(
            "function f(p){var local=1;return eval(p)}var e=eval;(0,eval)(p);",
            true,
            true,
        );
        assert_eq!(
            out,
            format!("function f(p){{var local=1;return eval(__zlRG(p))}}var e={ROUTED_EVAL};(0,{ROUTED_EVAL})(p);")
        );
        assert_eq!(
            rewrite_globals_dynamic(
                "function f(p){return (eval)(p)}var s=eval(...a);",
                true,
                true
            ),
            "function f(p){return (eval)(__zlRG(p))}var s=eval(...a);"
        );
        assert_eq!(
            rewrite_globals_dynamic("window.eval(p);", true, true),
            "window[Symbol.for(\"__zlEval\")](__zlRG(p));"
        );
    }

    #[test]
    fn dynamic_mode_second_pass_is_byte_idempotent() {
        let src = "function f(p){var local=1;return eval(p)}var e=eval;(0,eval)(p);";
        let once = rewrite_globals_dynamic(src, true, true);
        assert!(once.contains(ROUTED_EVAL));
        assert_eq!(rewrite_globals_dynamic(&once, true, true), once);
    }

    #[test]
    fn dynamic_mode_skips_one_arg_zlp_on_plain_member_objects() {
        let out = rewrite_globals_dynamic(
            "var a=c.Y[b];var d=f.contentWindow[k];var e=g()[k];",
            false,
            false,
        );
        assert_eq!(
            out,
            "var a=c.Y[b];var d=f.contentWindow[__zlP((k))];var e=g()[__zlP((k))];"
        );
    }
}

#[test]
fn frame_mode_routes_direct_ancestor_post_message_receivers() {
    let rwf = rewrite_globals_frame;
    assert_eq!(
        rwf("window.top.postMessage(data, origin);"),
        "__zlAncPm(window.top).postMessage(data, origin);"
    );
    assert_eq!(
        rwf("parent.postMessage(data, origin);"),
        "__zlAncPm(parent).postMessage(data, origin);"
    );
    assert_eq!(
        rwf("self.parent.postMessage(data, origin);"),
        "__zlAncPm(self.parent).postMessage(data, origin);"
    );
    assert_eq!(
        rwf("window.parent.parent.postMessage(data, origin);"),
        "__zlAncPm(window.parent.parent).postMessage(data, origin);"
    );
    assert_eq!(
        rwf("window[\"top\"][\"postMessage\"](data, origin);"),
        "__zlAncPm(window[\"top\"])[\"postMessage\"](data, origin);"
    );
}

#[test]
fn frame_mode_post_message_preserves_native_edge_cases() {
    let rwf = rewrite_globals_frame;
    for js in [
        "var t = window.top;",
        "arbitrary.postMessage(data, origin);",
        "x.parent.postMessage(data, origin);",
        "window.top?.postMessage(data, origin);",
        "window.top.postMessage?.(data, origin);",
        "function f(top) { top.postMessage(data, origin); }",
        "function f(window) { window.top.postMessage(data, origin); }",
        "window.top.postMessage = native;",
        "delete window.top.postMessage;",
        "__zlAncPm(window.top).postMessage(data, origin);",
    ] {
        assert_eq!(rwf(js), js, "{js}");
    }
    assert_eq!(
        rw("window.top.postMessage(data, origin);"),
        "self.postMessage(data, origin);"
    );
}

#[test]
fn closure_var_window_equals_this_rewrites_location_and_origin() {
    let out = rw("(function(_){var window=this;return [window.location.href,window.location.origin,window.origin];}).call(this);");
    assert!(
        out.contains("window[Symbol.for(\"__zlLocation\")].href"),
        "got: {out}"
    );
    assert!(out.contains("__zl.origin"), "got: {out}");
    assert!(!out.contains("window.location"), "got: {out}");
    assert!(!out.contains("window.origin"), "got: {out}");
}

#[test]
fn frame_mode_routes_ancestor_alias_location_reads_through_ancloc() {
    let rwf = rewrite_globals_frame;
    assert_eq!(
        rwf("var t;var r=(null===(t=window.top)||void 0===t?void 0:t.location.search)||location.search;"),
        "var t;var r=(null===(t=window.top)||void 0===t?void 0:__zlAncLoc(t).search)||__zl.search;"
    );
    assert_eq!(
        rwf("var t=window.parent;var h=t.location.href;"),
        "var t=window.parent;var h=__zlAncLoc(t).href;"
    );
    assert_eq!(
        rwf("var t=top;var o=t[\"location\"].origin;"),
        "var t=top;var o=__zlAncLoc(t).origin;"
    );
}
