use super::*;

#[test]
fn xpath_like_strings_are_not_protocol_relative_urls() {
    let out = rewrite_script(r#"x("//div/span")"#, &|u| format!("[{}]", u));
    assert_eq!(out, r#"x("//div/span")"#);
    let kept = rewrite_script(r#"f("//cdn.example.com/a.js")"#, &|u| format!("[{}]", u));
    assert_eq!(kept, r#"f("[//cdn.example.com/a.js]")"#);
}

#[test]
fn slash_after_await_and_header_parens_is_regex_not_division() {
    // treating the '/' as division corrupts the script.
    let js = r#"async function f(){await /a+/.test(s);if (x) /b+/.test(s);while (y) /c/.test(s);for (;;) /d/.test(s);with (o) /e/.test(s);var u="https://api.example.com/x";}"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    for re in ["/a+/", "/b+/", "/c/", "/d/", "/e/"] {
        assert!(out.contains(re), "regex {re} corrupted: {out}");
    }
    assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
}

#[test]
fn division_after_parens_stays_division() {
    // way, and the literal after it still routes.
    let js = r#"var q=(a+b)/c;var u="https://api.example.com/y";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("(a+b)/c"), "{}", out);
    assert!(out.contains(r#""[https://api.example.com/y]""#), "{}", out);
}

#[test]
fn w3_namespace_uris_are_identity_not_urls() {
    let js = r#"var ns="http://www.w3.org/2000/svg";var xl='http://www.w3.org/1999/xlink';var m="http://www.w3.org/1998/Math/MathML";document.createElementNS(ns,"svg");fetch("https://api.example.com/x");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""http://www.w3.org/2000/svg""#), "{}", out);
    assert!(out.contains(r#"'http://www.w3.org/1999/xlink'"#), "{}", out);
    assert!(
        out.contains(r#""http://www.w3.org/1998/Math/MathML""#),
        "{}",
        out
    );
    assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
}

#[test]
fn credential_bearing_configuration_urls_remain_parseable() {
    let js = r#"const dsn = "https://publickey@telemetry.example/42";
        const config = new URL(dsn);
        fetch("https://api.example/score");"#;
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert!(
        out.contains(r#""https://publickey@telemetry.example/42""#),
        "{out}"
    );
    assert!(
        out.contains(r#"fetch("[https://api.example/score]")"#),
        "{out}"
    );

    let other = r#"const cfg = new URL("wss://user:pass@config.example/socket");
        const target = "//name@config.example/options";"#;
    assert_eq!(rewrite_script(other, &|u| format!("[{u}]")), other);
}

#[test]
fn scheme_fragment_literals_stay_verbatim() {
    let js = r#"var base = "http://"; var u = base + "www.startpage.com/sp/afs/i.js";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""http://""#), "{}", out);
}

#[test]
fn subdomain_prefix_literals_stay_verbatim() {
    let js = r#"var a = "https://apis.".concat(d); var b = "https://assets.create." + d; var c = "//cdn." + d; var ok = "https://apis.roblox.com/v1/x";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""https://apis.""#), "{}", out);
    assert!(out.contains(r#""https://assets.create.""#), "{}", out);
    assert!(out.contains(r#""//cdn.""#), "{}", out);
    assert!(
        out.contains(r#""[https://apis.roblox.com/v1/x]""#),
        "{}",
        out
    );
}

#[test]
fn rewrites_url_literals_only() {
    let js =
        r#"var a = "https://www.example.com/x"; var b = 'hello'; fetch("//cdn.example.net/y");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://www.example.com/x]""#), "{}", out);
    assert!(out.contains("'hello'"));
    // Protocol-relative literals are rewritten as-is: absolutizing

    assert!(out.contains(r#""[//cdn.example.net/y]""#), "{}", out);
}

#[test]
fn rfc2606_documentation_hosts_stay_verbatim() {
    let js = "let t = `http://example.com`; fetch('https://example.com/sp/favicon?fqdn=x'); fetch(\"https://api.example.com/x\"); fetch('//example.net/y');";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("`http://example.com`"), "{}", out);
    assert!(
        out.contains("'https://example.com/sp/favicon?fqdn=x'"),
        "{}",
        out
    );
    assert!(out.contains(r#""[https://api.example.com/x]""#), "{}", out);
    assert!(out.contains("'//example.net/y'"), "{}", out);
    assert!(!out.contains("[http://example.com]"), "{}", out);
    assert!(!out.contains("[https://example.com"), "{}", out);
    assert!(!out.contains("[//example.net"), "{}", out);
}

#[test]
fn ignores_comments_and_nonurls() {
    let js = "// 'https://keep.example/'\nvar s = 'not a url with spaces';";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("https://keep.example/"));
    assert!(out.contains("not a url with spaces"));
}

#[test]
fn regex_bodies_are_verbatim() {
    let js = r#"{messageRegExp:/Blocked a frame with origin "https://www.youtube.com" from accessing a cross-origin frame.*/,weight:500}"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn regexes_do_not_shadow_string_rewrites() {
    let js = r#"var re = /"https:\/\/keep\.example\/"/; fetch("https://rewrite.example/x");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://rewrite.example/x]""#), "{}", out);
    assert!(out.contains(r#"/"https:\/\/keep\.example\/"/"#), "{}", out);
}

#[test]
fn regex_after_punct_and_keywords() {
    let js = "a = (/x/.test(s)); b = typeof /y/;";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn regex_after_await_keeps_its_quotes() {
    let js = "x = async () => await /'http:\\/\\/a.com'/.test(a);";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn regex_after_control_statement_header_keeps_its_quotes() {
    let js = "if (a) /\"https:\\/\\/q.com\"/.test(b); while (c) /\"https:\\/\\/q.com\"/.test(d); for (;;) /\"https:\\/\\/q.com\"/.test(e); with (o) /\"https:\\/\\/q.com\"/.test(f);";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn paren_division_and_member_keywords_stay_division() {
    let js = "x = (a + b) / 2; y = f(g) / 2; z = a.if(c) / 2; w = h((k) / 3) / 4; u = \"https://cdn.x.com/a.js\";";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("[https://cdn.x.com/a.js]"), "{}", out);
    assert!(
        out.contains("(a + b) / 2") && out.contains("f(g) / 2") && out.contains("a.if(c) / 2"),
        "{}",
        out
    );

    let js2 = "f(function () { if (a) { b = (c) / 2; } }) / 2; u = \"https://cdn.y.com/b.js\";";
    let out2 = rewrite_script(js2, &|u| format!("[{}]", u));
    assert!(out2.contains("[https://cdn.y.com/b.js]"), "{}", out2);
}

#[test]
fn member_access_keyword_names_stay_division() {
    // unrewritten.
    let js = "x = a.in / 2; u = \"https://cdn.x.com/a.js\"; z = w.do / 3; v = \"https://cdn.y.com/b.js\";";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("[https://cdn.x.com/a.js]"), "{}", out);
    assert!(out.contains("[https://cdn.y.com/b.js]"), "{}", out);
    assert!(out.contains("a.in / 2"), "division preserved: {}", out);
    assert!(out.contains("w.do / 3"), "division preserved: {}", out);
}

#[test]
fn division_stays_division() {
    let js = "var x = a / b / c; var y = (p + q) / 2;";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn regex_char_class_slash_and_escapes() {
    let js = "var re = /a[/]b\\/c/g; var s = 'https://after.example/ok';";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("/a[/]b\\/c/g"), "{}", out);
    assert!(out.contains(r#"'[https://after.example/ok]'"#), "{}", out);
}

#[test]
fn unterminated_pseudo_regex_recovers_next_line() {
    // keep rewriting literals on the next line.
    let js = "var x = a++ / b\nvar s = \"https://next.example/y\";";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://next.example/y]""#), "{}", out);
    assert!(out.contains("a++ / b"), "{}", out);
}

#[test]
fn json_escaped_url_literals_rewrite() {
    let js = r#"var a = "https:\/\/escaped.example/x";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://escaped.example/x]""#), "{}", out);
}

#[test]
fn other_escapes_still_untouched() {
    let js = "var a = \"https:\\\\nother.example/x\";";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("https:\\\\nother.example/x"), "{}", out);
}

#[test]
fn unicode_escaped_url_literal_stays_verbatim_by_default() {
    let js = r#"AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/accounts/CheckConnection?pmpo\u003dhttps://accounts.google.com\u0026v\u003d-505003611","youtube"]]});"#;
    assert_eq!(rewrite_script(js, &|u| format!("[{u}]")), js);
}

#[test]
fn unicode_escaped_url_literal_routes_with_optin() {
    let js = r#"AF_initDataCallback({key: 'ds:5', data:[["https://accounts.youtube.com/accounts/CheckConnection?pmpo\u003dhttps://accounts.google.com\u0026v\u003d-505003611","youtube"]]});"#;
    let out = rewrite_script_unescaped(js, &|u| format!("[{u}]"));
    assert!(
        out.contains(
            r#"[https://accounts.youtube.com/accounts/CheckConnection?pmpo=https://accounts.google.com&v=-505003611]"#
        ),
        "{out}"
    );
    assert!(!out.contains("\\u003d"), "{out}");
}

#[test]
fn unsafe_unicode_escapes_keep_the_verbatim_bail_even_with_optin() {
    let js = r#"var a = "https://safe.example/x\u0000y"; var b = "https://quote.example/\u0022z";"#;
    assert_eq!(rewrite_script_unescaped(js, &|u| format!("[{u}]")), js);
    // Capital-hex escapes unescape fine.
    let js2 = r#"var c = "https://caps.example/x\u0026y=1";"#;
    let out = rewrite_script_unescaped(js2, &|u| format!("[{u}]"));
    assert!(out.contains("[https://caps.example/x&y=1]"), "{out}");
}

#[test]
fn new_url_constructor_literal_rewrites() {
    let js = r#"const u = new URL("https://dyn.example/p?x=1");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://dyn.example/p?x=1]""#), "{}", out);
}

#[test]
fn module_specifiers_route() {
    let js = r#"import './a.js'; import b from "../b.js"; import("/root.js"); export {x} from 'https://cdn.example.com/m.js';"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r"'[./a.js]'"), "{}", out);
    assert!(out.contains(r#""[../b.js]""#), "{}", out);
    assert!(out.contains(r#""[/root.js]""#), "{}", out);
    assert!(out.contains(r"'[https://cdn.example.com/m.js]'"), "{}", out);
}

#[test]
fn template_literal_dynamic_import_routes() {
    let js =
        "import(`./chunk.js`); import(`https://cdn.example.com/m.js`); import(`./dyn-${{n}.js`);";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("`[./chunk.js]`"), "{out}");
    assert!(out.contains("`[https://cdn.example.com/m.js]`"), "{out}");
    assert!(out.contains("`./dyn-${{n}.js`"), "{out}");
}

#[test]
fn bare_specifiers_stay_bare() {
    // rewriter must not touch them (routeModuleSpecifier parity).
    let js = r#"import 'lodash'; import x from "react-dom/client"; import('some-pkg/x');"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn import_meta_and_property_access_untouched() {
    let js = "import.meta.url; const u = x.from('./keep'); cfg.import('pkg/x');";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn twitch_concat_shape_stays_verbatim() {
    // regression shape: the tokens around a string-concat

    let js = r#"x="No matches from ".concat(w," payloads"); import 'https://x.example/a.js';"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("No matches from "), "{}", out);
    assert!(out.contains(".concat(w,"), "{}", out);
    assert!(out.contains(r"'[https://x.example/a.js]'"), "{}", out);
}

#[test]
fn rel_asset_literals_route() {
    let js = r#"m.f||(m.f=["../nodes/0.A.js","./a.css","../b/x.mjs"]);"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[../nodes/0.A.js]""#), "{}", out);
    assert!(out.contains(r#""[./a.css]""#), "{}", out);
    assert!(out.contains(r#""[../b/x.mjs]""#), "{}", out);
}

#[test]
fn rel_asset_resolved_by_import_meta_stays_verbatim() {
    // reddit SML loader: a routed literal lands in /js/concat?chunks= and 500s
    let js = "SML.di(`./DgD.js`,import.meta.url,`DgD`);SML.di(`./Cache.js`,\"http://127.0.0.1:8080/js/concat\");new URL('./w.js', import.meta.url);f('./a.js')";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("`./DgD.js`"), "{}", out);
    assert!(out.contains("`./Cache.js`"), "{}", out);
    assert!(out.contains("'./w.js'"), "{}", out);
    assert!(out.contains("'[./a.js]'"), "{}", out);
}

#[test]
fn rel_asset_object_keys_stay_verbatim() {
    let js = r#"WebAssembly.instantiate(b,{"./libdiscore_wasm_bg.js":e});f("./a.js");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""./libdiscore_wasm_bg.js":"#), "{}", out);
    assert!(out.contains(r#""[./a.js]""#), "{}", out);
}

#[test]
fn webpack_rel_module_map_keeps_require_calls_verbatim() {
    let js = r#"var m={"./src/a.js":function(e,t,n){return n("./src/b.js")},"./src/b.js":function(){}};"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn push_rel_module_registry_keeps_chunk_ids_verbatim() {
    let js = concat!(
        r#"import {default as $lk$l} from "./preload-helper-BxJZk-H9.js";"#,
        r#"(self.$lk$??=[]).push("./shared-960-MVRuAkVJ.js",[';import"./preload-helper-BxJZk-H9.js"'],(function*($lk$){return $lk$.import("./c49550ee7-DkCaKsCr.js")}),0);"#,
        r#"$lk$.s("./shared-960-MVRuAkVJ.js",import.meta.url);"#,
    );
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert!(
        out.contains(r#"from "[./preload-helper-BxJZk-H9.js]""#),
        "{out}"
    );
    assert!(
        out.contains(r#".push("./shared-960-MVRuAkVJ.js","#),
        "{out}"
    );
    assert!(
        out.contains(r#"$lk$.import("./c49550ee7-DkCaKsCr.js")"#),
        "{out}"
    );
    assert!(
        out.contains(r#"$lk$.s("./shared-960-MVRuAkVJ.js","#),
        "{out}"
    );
}

#[test]
fn plain_array_push_rel_asset_still_routes() {
    let js = r#"urls.push("./a.js");urls.push("./b.js","./c.js");"#;
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert!(out.contains(r#""[./a.js]""#), "{out}");
    assert!(out.contains(r#""[./b.js]""#), "{out}");
    assert!(out.contains(r#""[./c.js]""#), "{out}");
}

#[test]
fn unicode_module_keys_do_not_panic() {
    let js = "var m={\"./丢.js\":function(){}};f(\"./a.js\");";
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert_eq!(out, js);
}

#[test]
fn rel_assets_in_ternary_and_case_route_consistently() {
    let js = r#"var u=c?"./a.js":"./b.js";"#;
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert!(out.contains(r#""[./a.js]""#), "{out}");
    assert!(out.contains(r#""[./b.js]""#), "{out}");

    let case = rewrite_script(r#"switch(k){case"./a.js":go()}"#, &|u| format!("[{u}]"));
    assert!(case.contains(r#""[./a.js]""#), "{case}");
}

#[test]
fn rel_asset_gates_stay_conservative() {
    let js = r#"var a="x.js",b="../api/data",c="./y\n.js",d="../z.txt",e=" ./q.js";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn template_literal_text_is_never_code() {
    let js = "var a=`${p}//${h}`;var u=\"https://t.example/x\";";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://t.example/x]""#), "{}", out);
    assert!(out.contains("//"), "template text intact: {}", out);
}

#[test]
fn template_literal_url_text_rewrites() {
    let js = "var a=`https://t.example/t`;";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains("`[https://t.example/t]`"), "{}", out);
    let js = "var b=`https://${h}/x`;";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js);
}

#[test]
fn origin_pinned_script_keeps_url_literals_verbatim() {
    let js = r#"var va=/^https?:\/\//;var u="https://a.example.com/x";if(!va.test(u))throw new Error("Bad hint: failed sanity");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(out, js, "pinned body changed at all: {}", out);
    assert!(
        !out.contains("[https://a.example.com"),
        "route token in pinned body: {}",
        out
    );
}

#[test]
fn origin_pinning_trigger_forms() {
    assert!(
        has_origin_pinning_regex(r#"new RegExp("^https?:\\/[a-z]+\\.example\\.com")"#),
        "RegExp string form not detected"
    );
    assert!(
        has_origin_pinning_regex(r#"var va=/^https?:\:\/\//;"#),
        "escaped-colon form not detected"
    );
    assert!(
        !has_origin_pinning_regex(r#"var u="https://plain.example.com/x";fetch(u);"#),
        "plain body false positive"
    );
    assert!(
        !has_origin_pinning_regex(r#"var va=new RegExp("^https://apis.google.com/");"#),
        "no-quantifier anchored regex false positive"
    );
}

#[test]
fn forced_pass_rewrites_pinned_body() {
    let pinned = "var va=/^https?:/;var u=\"https://plain.example.com/x\";fetch(u);";
    let enc = |u: &str| format!("/j/{}", u);
    assert!(
        !rewrite_script(pinned, &enc).contains("/j/"),
        "default must skip"
    );
    let forced = rewrite_script_forced(pinned, &enc);
    assert!(
        forced.contains("/j/https://plain.example.com/x"),
        "{forced}"
    );
}

#[test]
fn pinned_skip_is_script_level() {
    let js = r#"var va=/^https?:\/\//;fetch("https://other.example.com/b");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert_eq!(
        out, js,
        "ordinary literal rewritten inside a pinned body: {}",
        out
    );
}

#[test]
fn unpinned_script_rewrites_as_before() {
    let js = r#"var u="https://plain.example.com/x";fetch(u);"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(
        out.contains(r#""[https://plain.example.com/x]""#),
        "plain literal not rewritten: {}",
        out
    );
}

#[test]
fn postfix_increment_slash_is_division() {
    let js = "a++ / b; var u=\"https://t.example/x\"; c / d;";
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://t.example/x]""#), "{}", out);
    assert!(out.contains("a++ / b"), "{}", out);
}

#[test]
fn hostile_unterminated_literals_stay_linear() {
    let enc = |u: &str| format!("/r/{u}");
    let n = 100_000;
    for src in ["`${".repeat(n), "`${{".repeat(n), "'\\".repeat(n)] {
        let t = std::time::Instant::now();
        let out = rewrite_script_forced(&src, &enc);
        assert_eq!(out, src);
        assert!(t.elapsed().as_secs() < 2, "quadratic scan: {}", &src[..6]);
    }
}

#[test]
fn nested_templates_and_big_regexes_still_scan() {
    let enc = |u: &str| format!("[{u}]");
    let src = "a = `${`${`${`${`x`}`}`}`}`; b = \"https://cdn.x.com/a.js\";";
    let out = rewrite_script_forced(src, &enc);
    assert!(out.contains("[https://cdn.x.com/a.js]"), "{out}");
    let re = format!(
        "/{}/.test(x); c = \"https://cdn.y.com/b.js\";",
        "a".repeat(3000)
    );
    assert!(rewrite_script_forced(&re, &enc).contains("[https://cdn.y.com/b.js]"));
}

#[test]
fn origin_only_literal_stays_verbatim() {
    let enc = |u: &str| format!("/r/{u}");
    let js = "var b='https://jf.x.com'; var v='https://cdn.example.com/a.js';";
    let out = rewrite_script_forced_bases(js, &enc);
    assert!(out.contains("'https://jf.x.com'"), "base was minted: {out}");
    assert!(
        out.contains("/r/https://cdn.example.com/a.js"),
        "full URL not minted: {out}"
    );
}

#[test]
fn origin_only_variants_stay_verbatim() {
    let enc = |u: &str| format!("/r/{u}");
    let js = "a='https://jf.x.com/'; b='//cdn.example.com'; c='https://host.example/path';";
    let out = rewrite_script_forced_bases(js, &enc);
    assert!(out.contains("'https://jf.x.com/'"), "{out}");
    assert!(out.contains("'//cdn.example.com'"), "{out}");
    assert!(out.contains("/r/https://host.example/path"), "{out}");
}

#[test]
fn origin_only_detection_units() {
    assert!(is_origin_only_url("https://jf.x.com"));
    assert!(is_origin_only_url("https://jf.x.com/"));
    assert!(is_origin_only_url("http://localhost:3000"));
    assert!(is_origin_only_url("http://localhost:3000/"));
    assert!(is_origin_only_url("//cdn.example.com"));
    assert!(!is_origin_only_url("https://jf.x.com/path"));
    assert!(!is_origin_only_url("https://"));
    assert!(!is_origin_only_url("https://host/p?q=1"));
    assert!(!is_origin_only_url("/relative/path"));
    assert!(!is_origin_only_url("https://user@host"));
}
#[test]
fn origin_only_literal_still_mints_in_split_mode() {
    let enc = |u: &str| format!("/r/{u}");
    let js = "var b='https://jf.x.com';";
    let out = rewrite_script(js, &enc);
    assert!(out.contains("/r/https://jf.x.com"), "{out}");
}

#[test]
fn turnstile_challenge_script_literals_stay_verbatim() {
    let enc = |u: &str| format!("/r/{u}");
    let js = r#"s.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";"#;
    let out = rewrite_script(js, &enc);
    assert_eq!(out, js);
}

#[test]
fn post_message_origin_literals_stay_verbatim() {
    let js = r#"window.top.postMessage("hello", "https://outer.example"); window.parent.postMessage("legacy", [port], "https://legacy.example"); window.parent.postMessage("options", { targetOrigin: "https://options.example", transfer: [port] }); fetch("https://api.example/x");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""https://outer.example""#), "{out}");
    assert!(out.contains(r#""https://legacy.example""#), "{out}");
    assert!(out.contains(r#""https://options.example""#), "{out}");
    assert!(out.contains(r#"fetch("[https://api.example/x]")"#), "{out}");
}

#[test]
fn post_message_helper_origin_literals_stay_verbatim() {
    let js = r#"post(window.top, "hello", "https://helper.example"); function post(t, d, o, p) { if (p) t.postMessage(d, o, p); else t.postMessage(d, o); } fetch("https://api.example/y");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""https://helper.example""#), "{out}");
    assert!(out.contains(r#"fetch("[https://api.example/y]")"#), "{out}");
}

#[test]
fn post_message_helper_resolution_honors_shadowing() {
    let js = r#"function post(t, d, o) { t.postMessage(d, o); } function f(post) { post(window.top, "hello", "https://shadowed.example"); } post(window.top, "hello", "https://resolved.example");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://shadowed.example]""#), "{out}");
    assert!(out.contains(r#""https://resolved.example""#), "{out}");
}

#[test]
fn unrelated_post_message_names_do_not_protect_fetch_urls() {
    let js = r#"object.notpostMessage("https://api.example/a"); postMessage("https://api.example/b"); function helper(o) { return o; } helper("https://api.example/c");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://api.example/a]""#), "{out}");
    assert!(out.contains(r#""[https://api.example/b]""#), "{out}");
    assert!(out.contains(r#""[https://api.example/c]""#), "{out}");
}

#[test]
fn post_message_computed_and_template_origins_stay_verbatim() {
    let js = r#"window.top["postMessage"]("direct", "https://computed.example"); window.top[("postMessage")]("parenthesized", "https://parenthesized.example");"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""https://computed.example""#), "{out}");
    assert!(out.contains(r#""https://parenthesized.example""#), "{out}");

    let template = format!(
        "window.top.postMessage(\"template\", {}https://template.example{});",
        96 as char, 96 as char
    );
    assert_eq!(rewrite_script(&template, &|u| format!("[{}]", u)), template);
}

#[test]
fn post_message_helper_legacy_options_and_message_positions() {
    let js = r#"legacy(window.top, "https://message.example/", [port], "https://legacy-helper.example"); options(window.top, "https://options-message.example/", "https://options-helper.example"); function legacy(t, d, p, o) { t.postMessage(d, p, o); } function options(t, d, o) { t.postMessage(d, { targetOrigin: o }); }"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""[https://message.example/]""#), "{out}");
    assert!(
        out.contains(r#""[https://options-message.example/]""#),
        "{out}"
    );
    assert!(out.contains(r#""https://legacy-helper.example""#), "{out}");
    assert!(out.contains(r#""https://options-helper.example""#), "{out}");
}

#[test]
fn post_message_options_protect_only_the_origin_property() {
    let js = r#"window.top.postMessage("hello", { targetOrigin: "https://options.example", returnValue: "https://return.example/" });"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""https://options.example""#), "{out}");
    assert!(out.contains(r#""[https://return.example/]""#), "{out}");
}

#[test]
fn skips_rfc2606_invalid_sentinel_origin() {
    let js = r#"const base = "http://invalid"; const sub = "https://router.invalid/check"; const real = "https://login.nvidia.com/auth";"#;
    let out = rewrite_script(js, &|u| format!("[{}]", u));
    assert!(out.contains(r#""http://invalid""#), "{out}");
    assert!(out.contains(r#""https://router.invalid/check""#), "{out}");
    assert!(
        out.contains(r#""[https://login.nvidia.com/auth]""#),
        "{out}"
    );
}

#[test]
fn skips_dotless_synthetic_origin_literals() {
    let js = r#"const pE = "http://fake"; const u = new URL("/v1/login", pE); const real = "https://login.nvgs.nvidia.com/v1/login";"#;
    let out = rewrite_script(js, &|u| format!("[{u}]"));
    assert!(out.contains(r#""http://fake""#), "{out}");
    assert!(
        out.contains(r#""[https://login.nvgs.nvidia.com/v1/login]""#),
        "{out}"
    );
}
