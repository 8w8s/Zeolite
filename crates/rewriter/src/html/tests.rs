use super::*;

#[test]
fn one_huge_chunk_matches_small_chunks_and_is_not_quadratic() {
    let unit = "<div class=\"c\"><a href=\"/p/1\">h\u{e9}llo \u{4e16}\u{754c}</a><img src=\"/i.png\"></div>\n";
    let doc = unit.repeat(40_000);
    let run = |chunk: usize| {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out = String::new();
        let mut i = 0;
        while i < doc.len() {
            let mut e = (i + chunk).min(doc.len());
            while !doc.is_char_boundary(e) {
                e += 1;
            }
            out.push_str(&r.process(&doc[i..e]));
            i = e;
        }
        out.push_str(&r.finish());
        out
    };
    let t = std::time::Instant::now();
    let whole = run(usize::MAX / 2);

    assert!(t.elapsed().as_secs() < 20, "{:?}", t.elapsed());
    assert_eq!(whole, run(7919));
}

#[test]
fn runs_of_literal_lt_pass_through_and_stay_chunk_invariant() {
    let doc = format!(
        "{}<a href=\"/x\">y</a>{}tail <",
        "a < b << c <<< d <3 ".repeat(40),
        "1 < 2 ".repeat(30)
    );
    let run = |chunk: usize| {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out = String::new();
        let mut i = 0;
        while i < doc.len() {
            let e = (i + chunk).min(doc.len());
            out.push_str(&r.process(&doc[i..e]));
            i = e;
        }
        out.push_str(&r.finish());
        out
    };
    let whole = run(1 << 20);
    assert!(whole.starts_with("a < b << c <<< d <3 a < b"), "{whole}");
    assert!(whole.ends_with("1 < 2 tail <"), "{whole}");
    assert!(
        whole.contains(&cfg().encode_url("https://example.com/x")),
        "{whole}"
    );
    for chunk in [1, 2, 3, 7, 9, 10, 11, 64] {
        assert_eq!(run(chunk), whole, "chunk {chunk}");
    }
}

#[test]
fn raw_element_close_search_is_chunk_invariant() {
    const V: &[&str] = &[
        "<!--",
        "-->",
        "<script>",
        "<script ",
        "</script",
        "</script>",
        "</script ",
        "</SCRIPT\n>",
        "</scripts>",
        "</style",
        "</style>",
        "</STYLE >",
        "</textarea",
        "</textarea>",
        "</",
        "<",
        ">",
        "/",
        "-",
        "!",
        "a",
        "b b",
        "var u='http://x.example/a';",
        " ",
        "\n",
        "\u{e9}",
        "url(/i.png)",
        "<a href=/x>",
    ];
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    let run = |doc: &str, chunk: usize| -> String {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let mut out = String::new();
        let mut i = 0;
        while i < doc.len() {
            let mut e = (i + chunk).min(doc.len());
            while !doc.is_char_boundary(e) {
                e += 1;
            }
            out.push_str(&r.process(&doc[i..e]));
            i = e;
        }
        out.push_str(&r.finish());
        out
    };
    for case in 0..1500 {
        let tag = ["script", "style", "textarea", "title"][(next() % 4) as usize];
        let n = (next() % 14) as usize;
        let body: String = (0..n).map(|_| V[(next() as usize) % V.len()]).collect();
        let doc = format!("<{tag}>{body}</{tag}><p>tail <a href=\"/z\">z</a>");
        let whole = run(&doc, 1 << 20);
        for chunk in [1, 2, 3, 5, 8, 13] {
            assert_eq!(
                run(&doc, chunk),
                whole,
                "case {case} chunk {chunk}: {doc:?}"
            );
        }
    }
}

use crate::config::RewriteConfig;
use crate::encode::Codec;

fn cfg() -> RewriteConfig {
    RewriteConfig {
        inject_bootstrap: false,
        ..Default::default()
    }
}

#[test]
fn trace_off_by_default_and_take_drains() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process("<a href=\"https://example.com/x\">y</a>");
    assert!(!out.is_empty());
    assert_eq!(r.take_trace(), "[]");
}

#[test]
fn eval_rewrite_wraps_direct_eval_sites_only_when_armed() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/page.html");
    let js = "function f(p) { return eval(p, 1); }";
    assert_eq!(r.rewrite_js_body(js), js);
    r.set_eval_rewrite(true);
    assert_eq!(
        r.rewrite_js_body(js),
        "function f(p) { return eval(__zlRG(p), 1); }"
    );
}

#[test]
fn eval_rewrite_covers_inline_script_bodies() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    r.set_eval_rewrite(true);
    let out = r.process("<script>eval(x);</script>");
    assert!(out.contains("eval(__zlRG(x));"));
}

#[test]
fn trace_records_fixed_vocabulary_decisions() {
    let mut c = cfg();
    c.origin = "https://engine.example".to_string();
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    r.set_trace(true);
    let route = format!(
        "https://engine.example/j/{}",
        crate::encode::b64u_encode(b"https://example.com/routed")
    );

    let bound = format!(
        "https://example.com/j/{}",
        crate::encode::b64u_encode(b"https://example.com/routed")
    );
    let doc = format!(
        "<a href=\"https://example.com/a\">1</a>\
         <a href=\"data:text/html,x\">2</a>\
         <a href=\"#frag\">3</a>\
         <a href=\"{route}\">4</a>\
         <a href=\"https://engine.example/path\">5</a>\
         <a href=\"{bound}\">6</a>\
         <script>var u = \"https://example.com/s.js\"; if (window.top != self) top.location = u;</script>\
         <style>body {{ background: url(https://example.com/i.png) }}</style>\
         <script type=\"importmap\">{{\"imports\":{{\"x\":\"https://example.com/m.js\"}}}}</script>"
    );
    r.process(&doc);
    let json = r.take_trace();
    assert!(json.contains("\"pass\":\"html-url\""), "{json}");
    assert!(json.contains("\"decision\":\"routed\""), "{json}");
    assert!(json.contains("\"decision\":\"opaque-scheme\""), "{json}");
    assert!(json.contains("\"decision\":\"fragment-only\""), "{json}");
    assert!(json.contains("\"decision\":\"already-routed\""), "{json}");
    assert!(json.contains("\"decision\":\"engine-local\""), "{json}");
    assert!(json.contains("\"pass\":\"js-literal\""), "{json}");
    assert!(json.contains("\"decision\":\"rewritten\""), "{json}");
    assert!(json.contains("\"pass\":\"antiframe\""), "{json}");
    assert!(json.contains("\"decision\":\"neutralized\""), "{json}");
    assert!(json.contains("\"pass\":\"css-block\""), "{json}");
    assert!(json.contains("\"pass\":\"importmap\""), "{json}");
    assert!(!json.contains("example.com"), "{json}");
    assert_eq!(r.take_trace(), "[]");
}

#[test]
fn trace_records_over_cap_raw_verbatim() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    r.set_trace(true);
    let big = "x".repeat(RAW_PASS_CAP + 1024);
    r.process(&format!("<script>{big}</script>"));
    let json = r.take_trace();
    assert!(json.contains("\"pass\":\"raw-block\""), "{json}");
    assert!(
        json.contains("\"decision\":\"over-cap-verbatim\""),
        "{json}"
    );
    assert!(!json.contains("xxxx"), "{json}");
}

#[test]
fn location_policy_modes_caps_and_events() {
    let mut r = Rewriter::new(cfg());
    r.set_location_policy("off", 512 * 1024);
    assert_eq!(r.rewrite_js_body("location.pathname"), "location.pathname");
    assert_eq!(r.take_location_events(), "disabled");
    r.set_location_policy("hybrid", 8);
    assert_eq!(r.rewrite_js_body("location.pathname"), "location.pathname");
    assert_eq!(r.take_location_events(), "size-cap");
    r.set_location_policy("hybrid", 512 * 1024);
    assert_eq!(r.rewrite_js_body("location.pathname"), "__zl.pathname");
    assert_eq!(r.take_location_events(), "rewritten");
    assert_eq!(
        r.rewrite_js_body("const location = 1; location;"),
        "const location = 1; location;"
    );
    assert_eq!(r.take_location_events(), "no-reads");
    assert_eq!(r.rewrite_js_body("location.["), "location.[");
    assert_eq!(r.take_location_events(), "parse-failure");
    let out = r.process("<div onclick=\"location.href\"></div><script>location.href</script>");
    assert!(out.contains("onclick=\"location.href\""), "{out}");
    assert!(out.contains("<script>__zl.href</script>"), "{out}");
    for _ in 0..100 {
        r.rewrite_js_body("location.href");
    }
    assert!(r.take_location_events().split(',').count() <= 32);
}

#[test]
fn frame_globals_routes_top_parent_through_helper() {
    let mut r = Rewriter::new(cfg());
    r.set_location_policy("hybrid", 512 * 1024);
    r.set_frame_globals(true);
    let direct = crate::js::globals::rewrite_with_reason_frame(
        "top.location.href;parent.location;self.location.href",
        512 * 1024,
        true,
        false,
    )
    .0;
    assert_eq!(
        direct, "__zlAncLoc(top).href;__zlAncLoc(parent);__zl.href",
        "pure frame pass: {direct}"
    );
    let out = r.rewrite_js_body("top.location.href;parent.location;self.location.href");
    assert_eq!(
        out, "__zlAncLoc(top).href;__zlAncLoc(parent);__zl.href",
        "rewriter path: {out}"
    );
    let out = r.rewrite_js_body("location.pathname");
    assert_eq!(out, "__zl.pathname", "{out}");

    r.set_frame_globals(false);
    let out = r.rewrite_js_body("top.location.href");
    assert!(
        out.contains("[Symbol.for(\"__zlLocation\")]") || out.contains("__zl"),
        "{out}"
    );
}

#[test]
fn origin_pinning_relaxation_rewrites_pinned_body() {
    let mut r = Rewriter::new(cfg());
    let pinned = "var va=/^https?:/;var u=\"https://plain.example.com/x\";fetch(u);";
    assert!(
        !r.rewrite_js_body(pinned).contains("/j/"),
        "default must skip"
    );
    r.set_origin_pinning_skip(false);
    let out = r.rewrite_js_body(pinned);
    let route = format!(
        "/j/{}",
        crate::encode::b64u_encode(b"https://plain.example.com/x")
    );
    assert!(out.contains(&route), "{out}");
}

#[test]
fn tag_hold_over_cap_bails_as_text() {
    let mut r = Rewriter::new(cfg());
    let head = r.process("<a href=\"");
    assert_eq!(head, "", "in-tag bytes wait for the tag end");
    let filler = "y".repeat(TAG_HOLD_CAP + 1024);
    let out = r.process(&filler);
    assert_eq!(
        out,
        format!("<a href=\"{filler}"),
        "over-cap tag retention emits verbatim as text"
    );
    let after = r.process("<script>location.href</script>");
    assert!(
        after.contains("__zl.href"),
        "stream resynchronized after the bail"
    );
    assert_eq!(r.finish(), "", "nothing retained at end of stream");
}

#[test]
fn raw_pass_style_close_needs_terminator() {
    let mut r = Rewriter::new(cfg());
    let big = "x".repeat(RAW_PASS_CAP + 1024);
    let mut joined = String::new();
    joined.push_str(&r.process(&format!("<style>{big}")));
    // The junk suffix must not close the element...
    joined.push_str(&r.process("</styleex>"));
    joined.push_str(&r.process("<a href=\"https://e.com/a\">t</a>"));
    joined.push_str(&r.process(&format!("</style>{}", "z".repeat(4096))));
    joined.push_str(&r.process(&format!(
        "<script>location.href</script>{}",
        "z".repeat(4096)
    )));
    assert!(
        joined.contains("<a href=\"https://e.com/a\">"),
        "markup inside the open element serves verbatim"
    );
    assert!(!joined.contains("/j/"), "no rewrite inside raw text");
    assert!(
        joined.contains("__zl.href"),
        "stream recovers after the real close"
    );
}

#[test]
fn legacy_no_semicolon_refs_decode_in_attrs() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    // Named legacy, unguarded suffix decodes.
    let a = format!(
        "{}{}",
        r.process("<td title=\"&copy Acme\">x</td>"),
        r.finish()
    );
    assert!(a.contains("title=\"\u{a9} Acme\""), "decoded copy: {}", a);
    let b = format!(
        "{}{}",
        r.process("<td title=\"&copy2x\">x</td>"),
        r.finish()
    );
    assert!(b.contains("title=\"&amp;copy2x\""), "guarded: {}", b);
    let c = format!("{}{}", r.process("<td title=\"&lt=5\">x</td>"), r.finish());
    assert!(c.contains("title=\"&amp;lt=5\""), "guarded eq: {}", c);
    let d = format!(
        "{}{}",
        r.process("<a href=\"/x?a&#38b=1\">n</a>"),
        r.finish()
    );
    assert_eq!(
        decoded_attr(&d, "href"),
        "https://example.com/x?a&b=1",
        "got: {}",
        d
    );
    // Decoder unit level.
    assert_eq!(decode_entities("&copy x"), "\u{a9} x");
    assert_eq!(decode_entities("&amp;"), "&");
    assert_eq!(decode_entities("&amp"), "&");
    assert_eq!(decode_entities("&ampx"), "&ampx");
    assert_eq!(decode_entities("&#38;"), "&");
    assert_eq!(decode_entities("&#38x"), "&x");
    assert_eq!(decode_entities("&#38"), "&");
}

#[test]
fn raw_pass_over_cap_serves_verbatim() {
    let mut r = Rewriter::new(cfg());
    let big = "x".repeat(RAW_PASS_CAP + 1024);
    let out = r.process(&format!(
        "<script>var u = \"https://e.com/a.js\"; {big}</script><script>location.href</script>"
    ));
    assert!(out.contains(&big), "over-cap body must serve verbatim");
    assert!(
        out.contains("https://e.com/a.js"),
        "no rewrite past the cap"
    );
    assert!(out.contains("__zl.href"), "later elements still rewrite");
}

#[test]
fn raw_pass_close_token_split_across_chunks() {
    let mut r = Rewriter::new(cfg());
    let big = "y".repeat(RAW_PASS_CAP + 40);
    let mut out = String::new();
    out.push_str(&r.process(&format!("<script>{big}")));
    out.push_str(&r.process("</scr"));
    out.push_str(&r.process("ipt>tail<script>location.href</script>"));
    out.push_str(&r.finish());
    assert!(out.contains(&big));
    assert!(out.contains("ipt>tail"), "split close found via the carry");
    assert!(
        out.contains("__zl.href"),
        "markup after the close still rewrites"
    );
}

#[test]
fn raw_pass_double_escaped_close_parity() {
    let mut r = Rewriter::new(cfg());
    let big = "z".repeat(RAW_PASS_CAP + 10);
    let esc = "<!-- <script> a </script> b -->";
    let mut out = String::new();
    out.push_str(&r.process(&format!("<script>{big}")));
    out.push_str(&r.process(esc));
    out.push_str(&r.process("</script>tail<script>location.href</script>"));
    out.push_str(&r.finish());
    assert!(out.contains(&big));
    assert!(out.contains(esc));
    assert!(out.contains("__zl.href"));
}

#[test]
fn raw_pass_generic_tag_close() {
    let mut r = Rewriter::new(cfg());
    let big = "w".repeat(RAW_PASS_CAP + 10);
    let mut out = String::new();
    out.push_str(&r.process(&format!("<style>{big}")));
    out.push_str(&r.process("</sty"));
    out.push_str(&r.process("le>tail<script>location.href</script>"));
    out.push_str(&r.finish());
    assert!(out.contains(&big));
    assert!(out.contains("le>tail"));
    assert!(out.contains("__zl.href"));
}

#[test]
fn script_type_ignores_other_attribute_values() {
    for (tag, executable) in [
        (
            r#"<script title="the type of data" type="application/ld+json">"#,
            false,
        ),
        (
            r#"<script data-x="a type=application/json" type="module">"#,
            true,
        ),
        (r#"<script type="application/ld+json">"#, false),
        (r#"<script type="module">"#, true),
        (
            r#"<script data-x=' type="application/json"' TYPE=module>"#,
            true,
        ),
        (r#"<script/type=module>"#, true),
        (r#"<script type type="application/json">"#, true),
        (r#"<script type="application/json" type="module">"#, false),
        (r#"<script type="text&#47;javascript">"#, true),
    ] {
        assert_eq!(script_type_is_js(tag), executable, "{tag}");
        let body = r#"const u = "https://api.example/v1";"#;
        let html = format!("{tag}{body}</script>");
        // Every split includes splits inside quotes and attribute names.
        for split in 0..=html.len() {
            let mut r = Rewriter::new(cfg());
            let out = format!(
                "{}{}{}",
                r.process(&html[..split]),
                r.process(&html[split..]),
                r.finish()
            );
            assert_eq!(out.contains(body), !executable, "split {split}: {out}");
        }
    }
}

#[test]
fn script_escape_transitions_match_html_tokenizer() {
    for (body, close) in [
        ("<!-- <script> </script> </script>REST", 24),
        ("<!-- <scripts> </script>REST", 15),
        ("<!-- <SCRIPT\t> </ScRiPt > </SCRIPT>REST", 26),
        ("<!-- <script> --> <script> </script>REST", 27),
    ] {
        assert_eq!(
            find_script_close(body).map(|(start, _)| start),
            Some(close),
            "{body}"
        );
    }
    assert_eq!(find_script_close("<!-- <script> </script>REST"), None);
}

#[test]
fn double_escape_end_does_not_swallow_following_markup() {
    let html = r#"<html><body><script><!--
document.write('<script src=x></script>');
</script><a href="https://other.example/p">L</a><img src="/i.png"></body></html>"#;
    for split in 0..=html.len() {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/page.html");
        let out = format!(
            "{}{}{}",
            r.process(&html[..split]),
            r.process(&html[split..]),
            r.finish()
        );
        assert!(
            out.contains(&cfg().encode_url("https://other.example/p")),
            "split {split}: {out}"
        );
        assert!(
            out.contains(&cfg().encode_url("https://example.com/i.png")),
            "split {split}: {out}"
        );
        assert!(
            !out.contains("https://other.example/p"),
            "split {split}: {out}"
        );
    }
}

#[test]
fn json_script_body_is_not_rewritten() {
    // a data script is passed through byte-for-byte.
    let base = "https://demo.example/app.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let json = r#"{"api":"https://api.example/v1"}"#;
    let html = format!(
        r#"<html><head><script type="application/json">{}</script></head></html>"#,
        json
    );
    let out = r.process(&html);
    assert!(out.contains(json), "JSON body changed: {}", out);
}

#[test]
fn uppercase_script_close_ends_the_script() {
    let base = "https://demo.example/app.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let html = r#"<script>x</SCRIPT><script src="https://cdn.x.com/b.js"></script>"#;
    let out = r.process(html);
    let routed = cfg().encode_url("https://cdn.x.com/b.js");
    assert!(out.contains(&routed), "src not routed: {}", out);
}

#[test]
fn module_script_body_still_rewritten() {
    let base = "https://demo.example/app.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let html = r#"<html><head><script type="module">const a = "https://api.example/v1";</script></head></html>"#;
    let out = r.process(html);
    assert!(
        !out.contains(r#""https://api.example/v1""#),
        "module literal not rewritten: {}",
        out
    );
}

#[test]
fn turnstile_script_src_stays_provider_direct() {
    let base = "https://demo.example/login.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let html = r#"<html><head><script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script><script src="https://www.google.com/recaptcha/api.js"></script><iframe src="https://challenges.cloudflare.com/x"></iframe></head></html>"#;
    let out = r.process(html);
    let enc = |u: &str| {
        let abs = resolve(u, base);
        cfg().encode_url(&abs)
    };
    // The Turnstile src is untouched, provider-direct.
    assert!(
        out.contains(r#"src="https://challenges.cloudflare.com/turnstile/v0/api.js""#),
        "got: {}",
        out
    );
    assert!(
        out.contains(&format!(
            r#"src="{}#api.js""#,
            enc("https://www.google.com/recaptcha/api.js")
        )),
        "got: {}",
        out
    );
    assert!(
        out.contains(&format!(
            r#"src="{}""#,
            enc("https://challenges.cloudflare.com/x")
        )),
        "got: {}",
        out
    );
}

#[test]
fn rewrites_attrs_streaming() {
    let base = "https://example.com/a/page.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    // Split mid-tag to prove streaming across chunk boundaries.
    let a = r.process("<html><head></head><body><a href='foo");
    let b = r.process(".html'>x</a><img src=\"/a.png\"></body></html>");
    assert_eq!(a, "<html><head></head><body>");
    let full = format!("{}{}", a, b);
    let enc = |u: &str| {
        let abs = resolve(u, base);
        cfg().encode_url(&abs)
    };
    assert!(
        full.contains(&format!("href='{}'", enc("foo.html"))),
        "got: {}",
        full
    );
    assert!(
        full.contains(&format!("src=\"{}\"", enc("/a.png"))),
        "got: {}",
        full
    );
}

#[test]
fn brs_preload_link_href_stays_provider_direct() {
    let base = "https://signup.live.com/signup?lic=1";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let full = format!(
        "{}{}",
        r.process("<link rel=\"preload\" href=\"https://logincdn.msftauth.net/shared/5/brs/r3/brs_5.395.446.json\" as=\"fetch\" data-bundle=\"brs\" crossorigin=\"anonymous\">"),
        r.finish()
    );
    assert!(
        full.contains("href=\"https://logincdn.msftauth.net/shared/5/brs/r3/brs_5.395.446.json\""),
        "brs preload href must stay absolute, got: {}",
        full
    );
    // An ordinary preload (different data-bundle) is still routed.
    let mut r2 = Rewriter::new(cfg());
    r2.set_base(base);
    let full2 = format!(
        "{}{}",
        r2.process("<link rel=\"preload\" href=\"https://logincdn.msftauth.net/shared/5/js/main.js\" as=\"script\" data-bundle=\"main\" crossorigin=\"anonymous\">"),
        r2.finish()
    );
    assert!(
        !full2.contains("href=\"https://logincdn.msftauth.net"),
        "non-brs preload must be routed, got: {}",
        full2
    );
    // Script preload must emit the exact same split route as <script src>.
    let mut r_pre = Rewriter::new(keyed_cfg());
    r_pre.set_base("https://www.icloud.com/");
    let pre_html = format!(
        "{}{}",
        r_pre.process(
            "<link rel=\"preload\" as=\"script\" href=\"/system/main.js\">\
             <script src=\"/system/main.js\"></script>"
        ),
        r_pre.finish()
    );
    let urls: Vec<&str> = pre_html
        .split('"')
        .filter(|s| s.starts_with("/zl/"))
        .collect();
    assert_eq!(urls.len(), 2, "expected 2 routed script URLs: {}", pre_html);
    assert_eq!(urls[0], urls[1], "preload as=script must match script src");
    // A stylesheet link (no data-bundle) is still routed.
    let mut r3 = Rewriter::new(cfg());
    r3.set_base(base);
    let full3 = format!(
        "{}{}",
        r3.process("<link rel=\"stylesheet\" href=\"/s.css\">"),
        r3.finish()
    );
    assert!(
        !full3.contains("href=\"/s.css\""),
        "stylesheet must be routed, got: {}",
        full3
    );
}

#[test]
fn integrity_stripped_but_cors_and_urls_survive() {
    let base = "https://example.com/page.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let full = format!(
        "{}{}{}",
        r.process(
            "<script src=\"/app.js\" integrity=\"sha384-X\" crossorigin=\"anonymous\"></script>"
        ),
        r.process(
            "<link rel=\"stylesheet\" href=\"/s.css\" integrity=\"sha384-Y\" crossorigin=\"anonymous\">"
        ),
        r.finish()
    );
    let low = full.to_ascii_lowercase();
    assert!(!low.contains("integrity"), "got: {}", full);
    assert!(low.contains("crossorigin"), "got: {}", full);
    let enc = |u: &str| {
        let abs = resolve(u, base);
        cfg().encode_url(&abs)
    };
    assert!(full.contains(&enc("/app.js")), "got: {}", full);
    assert!(full.contains(&enc("/s.css")), "got: {}", full);
}

#[test]
fn svg_use_refs_rewrite_and_fragments_stay_client_side() {
    // external sprite refs must rewrite or the icons disappear
    let base = "https://example.com/app/page.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = format!(
        "{}{}",
        r.process("<svg><use href=\"https://cdn.example.net/sprites.svg#sidebar\"></use></svg>"),
        r.finish()
    );
    let enc_bare = cfg().encode_url("https://cdn.example.net/sprites.svg");

    // browser still selects the symbol client-side...
    assert!(
        out.contains(&format!("href=\"{}#sidebar\"", enc_bare)),
        "got: {}",
        out
    );
    // ...and the fragment never inside the encoded request target.
    let decoded = out
        .split("href=\"")
        .nth(1)
        .and_then(|s| s.split('#').next())
        .and_then(|route| route.rsplit('/').next())
        .and_then(crate::encode::b64u_decode)
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default();
    assert_eq!(decoded, "https://cdn.example.net/sprites.svg");
}

#[test]
fn fragment_only_hrefs_pass_through() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let out = format!(
        "{}{}",
        r.process("<a href=\"#nav\">skip</a><a href=\"\">empty</a>"),
        r.finish()
    );
    assert!(out.contains("<a href=\"#nav\">"), "got: {}", out);
    assert!(out.contains("<a href=\"\">"), "got: {}", out);
}

#[test]
fn text_flushes_without_lt() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let a = r.process("plain text, no markup here at all");
    assert_eq!(a, "plain text, no markup here at all");
    let b = r.process(" and more text");
    assert_eq!(b, " and more text");
}

#[test]
fn injects_bootstrap_once() {
    let c = RewriteConfig::default();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://example.com/");
    let out = r.process("<html><head><title>t</title></head>");
    assert_eq!(out.matches("bootstrap.js").count(), 1);
    assert!(out.starts_with("<html>"));
}

#[test]
fn injects_hooks_after_head() {
    let c = RewriteConfig::default();
    let mut r = Rewriter::new(c);
    r.add_injection("/hooks/youtube.js");
    r.set_base("https://example.com/");
    let out = r.process("<html><head><title>t</title></head><body></body>");
    let bi = out.find("bootstrap.js").unwrap();
    let hi = out.find("youtube.js").unwrap();
    assert!(bi < hi, "hooks must come after bootstrap: {}", out);
    assert_eq!(out.matches("youtube.js").count(), 1);
}

#[test]
fn style_urls() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process("<style>a{background:url(x.png)}</style>");
    assert!(out.contains("/j/"), "got: {}", out);
}

#[test]
fn image_set_strings_in_style_blocks_and_attributes() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process("<style>a{background:image-set('a.png' 1x)}</style><div style=\"background:image-set('b.png' 1x)\"></div>");
    assert!(!out.contains("'a.png'"), "got: {out}");
    assert!(!out.contains("'b.png'"), "got: {out}");
    assert!(out.matches("/j/").count() >= 2, "got: {out}");
}

#[test]
fn comments_pass_through() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process("<!-- <a href='x'> --><p>hi</p>");
    assert!(out.contains("<!-- <a href='x'> -->"));
    assert!(out.contains("<p>hi</p>"));
}

#[test]
fn chunked_text() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let mut out = String::new();
    out.push_str(&r.process("hello world, 1 < 2 and <p"));
    out.push_str(&r.process(">ok</p>"));
    out.push_str(&r.finish());
    assert!(
        out.contains("hello world, 1 < 2 and <p>ok</p>"),
        "got: {}",
        out
    );
}

#[test]
fn torture_doc_chunk_invariance() {
    // URL-resolve browser-direct while the served attribute

    let doc = concat!(
        "<!doctype html><html><head><title>zl torture</title>\n",
        "<link rel=\"stylesheet\" href=\"torture.css\">\n",
        "<style>.tl-inl{background:url(\"img.png\")}</style>\n",
        "</head><body>\n",
        "<p id=\"zl-marker\">zl-torture-page</p>\n",
        "<img id=\"crlf\"\r\n src=\"img.png\" alt=\"c\">\n",
        "<img id=\"unq\" src=img.png alt=\"u\">\n",
        "<img id=\"spaced\"    src   =   \"img.png\" alt=\"s\">\n",
        "<img id=\"uni\" src=\"unicode/\u{e5}.png\" alt=\"n\">\n",
        "<img id=\"ss\" srcset=\"img.png 1x, img.png 2x\" alt=\"x\">\n",
        "<iframe id=\"fru\" src=\"inner.html\"></iframe>\n",
        "<a id=\"relimg\" href=\"./img.png\">m</a>\n",
        "<script>\n",
        "var im2 = new Image(); im2.id = \"tlit\"; im2.src = \"/dir/img.png\"; document.body.appendChild(im2);\n",
        "</script>\n",
        "</body></html>"
    );
    let base = "http://127.0.0.1:7101/dir/torture.html";
    let run = |chunks: &[&str]| -> String {
        let mut r = Rewriter::new(cfg());
        r.set_base(base);
        let mut out = String::new();
        for c in chunks {
            out.push_str(&r.process(c));
        }
        out.push_str(&r.finish());
        out
    };
    let reference = run(&[doc]);
    let chars: Vec<char> = doc.chars().collect();
    for k in 1..chars.len() {
        let a: String = chars[..k].iter().collect();
        let b: String = chars[k..].iter().collect();
        let out = run(&[&a, &b]);
        if out != reference {
            let pos = out
                .bytes()
                .zip(reference.bytes())
                .position(|(x, y)| x != y)
                .unwrap_or(out.len());
            let w = |s: &str| {
                String::from_utf8_lossy(
                    &s.as_bytes()[pos.saturating_sub(30)..(pos + 30).min(s.len())],
                )
                .into_owned()
            };
            panic!(
                "split at char {} diverges at byte {}: got {:?} want {:?}",
                k,
                pos,
                w(&out),
                w(&reference)
            );
        }
    }
    // The finest legal stream: one char per chunk.
    let singles: Vec<String> = chars.iter().map(|c| c.to_string()).collect();
    let refs: Vec<&str> = singles.iter().map(|s| s.as_str()).collect();
    let out = run(&refs);
    assert_eq!(
        out, reference,
        "single-char streaming diverges from the whole-document pass"
    );
}

#[test]
fn partial_tag_retained() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let a = r.process("before <div");
    assert_eq!(a, "before ");
    let b = r.process(" class='x'>after");
    assert!(b.starts_with("<div class='x'>"), "got: {}", b);
    assert!(b.ends_with("after"));
}

#[test]
fn blocks_ad_script_and_img() {
    let c = RewriteConfig {
        block_hosts: vec!["ads.example.net".into(), "tracker.io".into()],
        ..cfg()
    };
    let expected_kept = c.encode_url("https://img.example.com/ok.png");
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    let out = r.process(
        "<html><head></head><body><script src=\"https://cdn.ads.example.net/x.js\"></script>\
         <img src=\"https://tracker.io/pixel.gif\">\
         <img src=\"https://img.example.com/ok.png\">\
         <a href=\"https://tracker.io/ad\">link text stays</a></body></html>",
    );
    assert!(
        !out.contains("ads.example.net"),
        "blocked script dropped: {}",
        out
    );
    assert!(!out.contains("pixel.gif"), "blocked img dropped: {}", out);
    assert!(
        out.contains(&expected_kept) || out.contains("/j/"),
        "kept img rewritten: {}",
        out
    );
    assert!(
        out.contains("link text stays"),
        "anchor text survives: {}",
        out
    );

    assert!(out.contains("<a "), "anchor kept: {}", out);
}

#[test]
fn lazy_images_opt_in() {
    // Off by default: nothing is invented.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!("{}{}", r.process("<img src=\"x.png\">"), r.finish());
    assert!(!out.contains("loading"), "off by default: {}", out);

    // explicit author choice is kept; non-img tags untouched.
    let mut r = Rewriter::new(cfg());
    r.set_lazy_images();
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<img src=\"x.png\"><img src=\"y.png\" loading=\"eager\"><div class=\"loading\">d</div>"),
        r.finish()
    );
    assert!(out.contains(" loading=\"lazy\""), "injected: {}", out);
    assert_eq!(
        out.matches("loading=\"").count(),
        2,
        "one added, one kept: {}",
        out
    );
    assert!(
        out.contains("loading=\"eager\""),
        "author choice kept: {}",
        out
    );
    assert!(
        out.contains("class=\"loading\""),
        "non-img untouched: {}",
        out
    );
}

#[test]
fn lazy_images_chunked_and_bare_forms() {
    // A bare loading attribute (no value) counts as present.
    let bare = {
        let mut r = Rewriter::new(cfg());
        r.set_lazy_images();
        r.set_base("https://example.com/");
        format!("{}{}", r.process("<img loading src=\"x.png\">"), r.finish())
    };
    assert!(!bare.contains("lazy"), "bare loading counts: {}", bare);
    // The tag split mid-attribute across chunks still injects once.
    let chunked = {
        let mut r = Rewriter::new(cfg());
        r.set_lazy_images();
        r.set_base("https://example.com/");
        let a = r.process("<img src=\"x");
        let b = r.process(".png\">");
        format!("{}{}{}", a, b, r.finish())
    };
    assert!(
        chunked.contains(" loading=\"lazy\""),
        "chunked injection: {}",
        chunked
    );
}
#[test]
fn blocked_subdomain_matches() {
    let c = RewriteConfig {
        block_hosts: vec!["doubleclick.net".into()],
        ..cfg()
    };
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    let out = r.process("<img src=\"https://ad.doubleclick.net/x.gif\">");
    assert!(out.trim().is_empty(), "got: {:?}", out);
}

#[test]
fn engine_routes_never_rewrap_or_bind_to_target() {
    // document must survive rewriting unchanged. The old path

    let c = RewriteConfig {
        origin: "https://proxy.example".into(),
        codec: Codec::Base64Url {
            prefix: "/zl/".into(),
        },
        ..cfg()
    };
    let dest = "https://chatgpt.com/foo?prompt=1";
    let route = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
    let mut r = Rewriter::new(c);
    r.set_base("https://chatgpt.com/");
    let doc = format!("<a href=\"{}\">x</a><img src=\"{}\">", route, route);
    let out = format!("{}{}", r.process(&doc), r.finish());
    assert_eq!(out.matches(&route).count(), 2, "routes unchanged: {}", out);
    assert!(
        !out.contains("https://chatgpt.com/zl/"),
        "no target-host binding: {}",
        out
    );
    assert!(
        !out.contains("https://chatgpt.com/zl/"),
        "no target-host binding: {}",
        out
    );
}

#[test]
fn target_host_bound_routes_unwrap_instead_of_rewrapping() {
    // target-host-bound routes unwrap to the innermost destination
    let c = RewriteConfig {
        origin: "https://proxy.example".into(),
        codec: Codec::Base64Url {
            prefix: "/zl/".into(),
        },
        ..cfg()
    };
    let dest = "https://www.google.com/search?q=hi";
    let route = format!("/zl/{}", crate::encode::b64u_encode(dest.as_bytes()));
    let bound = format!("https://www.google.com{}", route);
    let nested = format!("/zl/{}", crate::encode::b64u_encode(bound.as_bytes()));
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://www.google.com/");
    let out = format!(
        "{}{}",
        r.process(&format!("<a href=\"{}\">x</a>", nested)),
        r.finish()
    );
    let want = c.encode_url(dest);
    assert!(
        out.contains(&format!("href=\"{}\"", want)),
        "unwrapped to one route: {}",
        out
    );
    // Zero surviving layers: neither bound form appears at all.
    assert!(!out.contains(&bound), "no target-host-bound route: {}", out);
    assert!(!out.contains(&nested), "no nested route: {}", out);
}

#[test]
fn entity_decoding_basics() {
    assert_eq!(decode_entities("plain"), "plain");
    assert_eq!(decode_entities("a&amp;b&#38;c&#x26;d"), "a&b&c&d");
    assert_eq!(decode_entities("&lt;tag&gt;"), "<tag>");
    assert_eq!(decode_entities("&nbsp;&unknown;&#"), "\u{a0}&unknown;&#");
}

#[test]
fn decodes_html4_named_entities() {
    assert_eq!(decode_entities("&nbsp;"), "\u{a0}");
    assert_eq!(decode_entities("&copy;&deg;&euro;"), "\u{a9}\u{b0}\u{20ac}");
    // Named and numeric forms of the same character agree.
    assert_eq!(decode_entities("&copy;"), decode_entities("&#169;"));
    // Unknown references still pass through untouched.
    assert_eq!(decode_entities("&notanentity;"), "&notanentity;");
}

#[test]
fn full_table_keeps_pass_through_values_stable() {
    let src = "a&nbsp;b &copy; c &amp; d &#38; e";
    let once = decode_entities(src);
    let emitted = format_attr("title", &once, Some('"'));
    let value = emitted
        .split("title=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .unwrap_or_default();
    assert_eq!(decode_entities(value), once);
    assert_eq!(once, "a\u{a0}b \u{a9} c & d & e");
}

#[test]
fn engine_origin_prefix_requires_a_boundary() {
    // URL boundary: end of URL, '/', '?' or '#'.
    let c = RewriteConfig {
        origin: "https://proxy.example".into(),
        codec: Codec::Base64Url {
            prefix: "/zl/".into(),
        },
        ..cfg()
    };
    let mut r = Rewriter::new(c);
    r.set_base("https://target.com/");
    assert_eq!(r.enc("https://proxy.example"), "https://proxy.example");
    assert_eq!(
        r.enc("https://proxy.example/zl/abc"),
        "https://proxy.example/zl/abc"
    );
    assert_eq!(
        r.enc("https://proxy.example?q=1"),
        "https://proxy.example?q=1"
    );
    let out = r.enc("https://proxy.example.evil.com/x");
    assert_ne!(out, "https://proxy.example.evil.com/x");
    let expected = format!(
        "https://proxy.example/zl/{}",
        crate::encode::b64u_encode(b"https://proxy.example.evil.com/x")
    );
    assert_eq!(out, expected, "rewritten to a route: {}", out);
}

#[test]
fn entity_encoded_urls_decode_before_encoding() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://en.wikipedia.org/wiki/Zeolite");
    let out = format!(
        "{}{}",
        r.process(
            "<link rel=\"stylesheet\" href=\"/w/load.php?lang=en&amp;modules=site.styles&amp;only=styles\">"
        ),
        r.finish()
    );
    let decoded = out
        .split("href=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .and_then(|route| route.rsplit('/').next())
        .and_then(crate::encode::b64u_decode)
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default();
    assert_eq!(
        decoded,
        "https://en.wikipedia.org/w/load.php?lang=en&modules=site.styles&only=styles"
    );
}

#[test]
fn numeric_entities_decode_in_urls() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page");
    let out = format!(
        "{}{}",
        r.process("<a href=\"/x?q=1&#38;p=2\">l</a>"),
        r.finish()
    );
    let decoded = out
        .split("href=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .and_then(|route| route.rsplit('/').next())
        .and_then(crate::encode::b64u_decode)
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default();
    assert_eq!(decoded, "https://example.com/x?q=1&p=2");
}

#[test]
fn pass_through_values_not_double_escaped() {
    // escape on the raw source text.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<span title=\"Rock &amp; Roll\">t</span>"),
        r.finish()
    );
    assert!(out.contains("title=\"Rock &amp; Roll\""), "got: {}", out);
    assert!(!out.contains("&amp;amp;"), "got: {}", out);
}

fn decoded_attr(out: &str, name: &str) -> String {
    for q in ['"', '\''] {
        let needle = format!("{}={}", name, q);
        if let Some(seg) = out.split(&needle).nth(1) {
            let raw = seg.split(q).next().unwrap_or("");
            let route = raw.trim_end_matches(['\'', '"']);
            return route
                .rsplit('/')
                .next()
                .and_then(crate::encode::b64u_decode)
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_default();
        }
    }
    String::new()
}

#[test]
fn meta_csp_tags_dropped_report_only_too() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/page.html");
    let full = format!(
        "{}{}",
        r.process(
            "<head><meta http-equiv='Content-Security-Policy' content='script-src https://cdn.x.com'><meta http-equiv='content-security-policy-report-only' content='default-src self'><meta charset='utf-8'><meta http-equiv='content-type' content='text/html; charset=utf-8'></head>",
        ),
        r.finish()
    );
    let low = full.to_ascii_lowercase();
    assert!(!low.contains("content-security"), "got: {}", full);
    assert!(full.contains("charset"), "got: {}", full);
    assert!(full.contains("content-type"), "got: {}", full);
}

#[test]
fn meta_refresh_content_url_rewritten() {
    // rewrite the meta refresh escapes the engine entirely.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let out = format!(
        "{}{}",
        r.process("<meta http-equiv=\"refresh\" content=\"5; url=next.html\">"),
        r.finish()
    );
    assert_eq!(
        decoded_attr(&out, "content"),
        "https://example.com/dir/next.html",
        "got: {}",
        out
    );
    assert!(out.contains("5; url="), "delay preserved: {}", out);
}

#[test]
fn meta_refresh_shapes() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    // Quoted target, either quote char; quoted absolute URL.
    let out = format!(
        "{}{}",
        r.process("<meta http-equiv=\"refresh\" content=\"0; url='top.html'\">"),
        r.finish()
    );
    assert_eq!(
        decoded_attr(&out, "content"),
        "https://example.com/dir/top.html",
        "got: {}",
        out
    );
    // Plain delay: no url= part, nothing to rewrite.
    let out = format!(
        "{}{}",
        r.process("<meta http-equiv=\"refresh\" content=\"5\">"),
        r.finish()
    );
    assert!(out.contains("content=\"5\""), "got: {}", out);
    // http-equiv (not refresh) content stays untouched.
    let out = format!(
        "{}{}",
        r.process("<meta http-equiv=\"content-type\" content=\"5; url=x.html\">"),
        r.finish()
    );
    assert!(out.contains("content=\"5; url=x.html\""), "got: {}", out);
    // Attribute order: content BEFORE http-equiv still rewrites.
    let out = format!(
        "{}{}",
        r.process("<meta content=\"2;url=up.html\" http-equiv=\"REFRESH\">"),
        r.finish()
    );
    assert_eq!(
        decoded_attr(&out, "content"),
        "https://example.com/dir/up.html",
        "got: {}",
        out
    );
}

#[test]
fn meta_refresh_bare_url_forms_route() {
    // `url=` is optional, and `;` `,` or plain whitespace may separate.
    for c in [
        "5; a.html",
        "5;a.html",
        "5 a.html",
        "5, a.html",
        "0.5 ; A.html",
    ] {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process(&format!("<meta http-equiv=\"Refresh\" content=\"{}\">", c)),
            r.finish()
        );
        let want = if c.ends_with("A.html") {
            "A.html"
        } else {
            "a.html"
        };
        assert_eq!(
            decoded_attr(&out, "content"),
            format!("https://example.com/dir/{}", want),
            "{}: {}",
            c,
            out
        );
    }
    // A multibyte char where `url` would end must not panic.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let _ = r.process("<meta http-equiv=\"refresh\" content=\"5; uré.html\">");
    // No target, or a `url` word with no `=`, is left alone.
    for c in ["5", "5;", "5; url", "x; a.html"] {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!(
            "{}{}",
            r.process(&format!("<meta http-equiv=\"refresh\" content=\"{}\">", c)),
            r.finish()
        );
        assert!(
            out.contains(&format!("content=\"{}\"", c)),
            "{}: {}",
            c,
            out
        );
    }
}

#[test]
fn meta_refresh_survives_chunk_boundaries() {
    let one_shot = {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        format!(
            "{}{}",
            r.process("<meta http-equiv=\"refresh\" content=\"5; url=next.html\">tail"),
            r.finish()
        )
    };
    let chunked = {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let a = r.process("<meta http-equiv=\"ref");
        let b = r.process("resh\" content=\"5; url=ne");
        let c = r.process("xt.html\">tail");
        format!("{}{}{}{}", a, b, c, r.finish())
    };
    assert_eq!(chunked, one_shot);
}

#[test]
fn frameset_frame_src_routes_like_iframe_src() {
    let route = |html: &str| {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let out = format!("{}{}", r.process(html), r.finish());
        decoded_attr(&out, "src")
    };
    let want = route("<iframe src=\"menu.html\"></iframe>");
    assert_ne!(want, "menu.html", "iframe src must be routed");
    assert_eq!(
        route("<frameset><frame src=\"menu.html\"></frameset>"),
        want
    );
}

#[test]
fn iframe_srcdoc_rewritten_as_nested_document() {
    // its URLs must be routed like any other markup.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let out = format!(
        "{}{}",
        r.process("<iframe srcdoc=\"<p><img src='x.png'></p>\"></iframe>"),
        r.finish()
    );
    let srcdoc_val = out
        .split("srcdoc=\"")
        .nth(1)
        .and_then(|s| s.split("\">").next())
        .unwrap_or_default();
    // format_attr re-escaped the nested quotes as &quot;: decode

    assert_eq!(
        decoded_attr(&decode_entities(srcdoc_val), "src"),
        "https://example.com/dir/x.png",
        "got: {}",
        out
    );
}

#[test]
fn iframe_srcdoc_entity_roundtrip_is_dom_stable() {
    // The srcdoc value arrives entity-decoded; after the nested

    // value (byte shape may differ, the document must not).
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<iframe srcdoc=\"&lt;p&gt;hi &amp; bye&lt;/p&gt;\"></iframe>"),
        r.finish()
    );
    let srcdoc_val = out
        .split("srcdoc=\"")
        .nth(1)
        .and_then(|s| s.split("\">").next())
        .unwrap_or_default();
    assert_eq!(
        decode_entities(srcdoc_val),
        decode_entities("&lt;p&gt;hi &amp; bye&lt;/p&gt;"),
        "got: {}",
        out
    );
    assert_eq!(decode_entities(srcdoc_val), "<p>hi & bye</p>");
}

#[test]
fn effective_base_tracks_the_first_base_only() {
    // effective_base reports the folded absolute upstream

    // base element appeared, and only the FIRST base counts.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    assert_eq!(r.effective_base(), None);
    let mut r2 = Rewriter::new(cfg());
    r2.set_base("https://example.com/dir/page.html");
    let out = r2.process(
        "<head><base href=\"assets/\"><base href=\"https://ignored.example.com/\"></head>",
    );
    assert!(out.contains("base href="));
    assert_eq!(
        r2.effective_base().as_deref(),
        Some("https://example.com/dir/assets/")
    );
    assert!(!r2.effective_base().unwrap().contains("ignored"));
}

#[test]
fn base_href_switches_the_folding_base() {
    // <base href> switches the folding base; first base wins
    let base = "https://example.com/dir/page.html";
    let enc = |u: &str| cfg().encode_url(&resolve(u, "https://cdn.example.com/assets/"));
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = format!(
        "{}{}",
        r.process(
            "<head><base href=\"https://cdn.example.com/assets/\"><base href=\"https://ignored.example.com/\"></head><img src=\"x.png\">"
        ),
        r.finish()
    );
    assert!(
        out.contains(&format!(
            "href=\"{}\"",
            enc("https://cdn.example.com/assets/")
        )),
        "base href rewritten: {}",
        out
    );
    assert!(
        out.contains(&format!("src=\"{}\"", enc("x.png"))),
        "x.png folds against the base: {}",
        out
    );

    // would have been encoded against ignored.example.com instead.
}

#[test]
fn base_href_folds_across_chunk_boundaries() {
    // folding base must survive the boundary.
    let one_shot = {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        format!(
            "{}{}",
            r.process("<base href=\"https://cdn.example.com/assets/\"><img src=\"x.png\">"),
            r.finish()
        )
    };
    let chunked = {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/dir/page.html");
        let a = r.process("<base href=\"https://cdn.example.com/as");
        let b = r.process("sets/\"><img src=\"x.png\">");
        format!("{}{}{}", a, b, r.finish())
    };
    assert_eq!(chunked, one_shot);
}

#[test]
fn base_href_fragment_and_empty_ignored() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let out = format!(
        "{}{}",
        r.process("<base href=\"#frag\"><base href=\"\"><img src=\"x.png\">"),
        r.finish()
    );
    assert_eq!(
        decoded_attr(&out, "src"),
        "https://example.com/dir/x.png",
        "folding base unchanged: {}",
        out
    );
}

#[test]
fn svg_paint_attributes_routed() {
    let base = "https://example.com/app/page.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = format!(
        "{}{}",
        r.process(
            "<svg><path fill=\"url(#grad)\"><path fill=\"url(sprites.svg#icon)\"><path filter=\"url(https://cdn.example.net/f.svg#f)\"><path fill=\"url(#a) #333\"></svg>"
        ),
        r.finish()
    );
    assert!(out.contains("fill=\"url(#grad)\""), "got: {}", out);
    assert!(out.contains("fill=\"url(#a) #333\""), "got: {}", out);
    assert!(
        out.contains(&format!(
            "fill=\"url('{}#icon')\"",
            cfg().encode_url("https://example.com/app/sprites.svg")
        )),
        "sprite reference routed: {}",
        out
    );
    assert!(
        out.contains(&format!(
            "filter=\"url('{}#f')\"",
            cfg().encode_url("https://cdn.example.net/f.svg")
        )),
        "external filter routed: {}",
        out
    );
}

#[test]
fn ping_attribute_urls_routed() {
    let base = "https://example.com/a.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = format!(
        "{}{}",
        r.process("<a href=\"next.html\" ping=\"/px1 https://other.example/px2\">x</a>"),
        r.finish()
    );
    let ping = out
        .split("ping=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .unwrap_or_default();
    let urls: Vec<String> = ping
        .split_whitespace()
        .map(|route| {
            route
                .rsplit('/')
                .next()
                .and_then(crate::encode::b64u_decode)
                .and_then(|b| String::from_utf8(b).ok())
                .unwrap_or_default()
        })
        .collect();
    assert_eq!(
        urls,
        vec![
            "https://example.com/px1".to_string(),
            "https://other.example/px2".to_string()
        ],
        "got: {}",
        out
    );
}

#[test]
fn opaque_urls_pass_through_unwrapped() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process(
            "<img src=\"data:image/png;base64,iVBORw0KGgoAAA,foo\"><iframe src=\"about:blank\"></iframe><a href=\"javascript:void(0)\">j</a><a href=\"mailto:a@b.c\">m</a>"
        ),
        r.finish()
    );
    assert!(
        out.contains("src=\"data:image/png;base64,iVBORw0KGgoAAA,foo\""),
        "got: {}",
        out
    );
    assert!(out.contains("src=\"about:blank\""), "got: {}", out);
    assert!(out.contains("href=\"javascript:void(0)\""), "got: {}", out);
    assert!(out.contains("href=\"mailto:a@b.c\""), "got: {}", out);
}

#[test]
fn srcset_data_url_intact() {
    // comma split destroyed both candidates; the WHATWG parser

    // normal one.
    let base = "https://example.com/dir/page.html";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = format!(
        "{}{}",
        r.process("<img srcset=\"data:image/png;base64,iVBORw0KGgoAAA 1x, b.png 2x\">"),
        r.finish()
    );
    assert!(
        out.contains("data:image/png;base64,iVBORw0KGgoAAA 1x"),
        "data URL candidate intact: {}",
        out
    );
    assert!(out.contains(" 2x"), "descriptor kept: {}", out);
    let routed = cfg().encode_url("https://example.com/dir/b.png");
    assert!(out.contains(&routed), "b.png routed: {}", out);
}

#[test]
fn rewrites_external_script_body() {
    let base = "https://cdn.example.com/lib/app.js";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = r.rewrite_js_body(
        r#"if (top != self) top.location = "https://example.com/"; el.src = "https://img.example.net/a.png"; var s = "hello";"#,
    );
    assert!(out.contains("if (self != self)"), "folded guard: {}", out);
    assert!(!out.contains("top.location"), "navigation sunk: {}", out);
    assert!(
        out.contains("self.zl_antiframe"),
        "sunk to antiframe prop: {}",
        out
    );
    let enc = |u: &str| {
        let abs = resolve(u, base);
        cfg().encode_url(&abs)
    };
    assert!(
        out.contains(&format!(r#""{}""#, enc("https://img.example.net/a.png"))),
        "literal URL routed: {}",
        out
    );
    assert!(
        out.contains(r#""hello""#),
        "non-URL literal intact: {}",
        out
    );
}

#[test]
fn js_body_module_specifiers_route() {
    let base = "https://cdn.example.com/lib/app.js";
    let mut r = Rewriter::new(cfg());
    r.set_base(base);
    let out = r.rewrite_js_body(
        "import './mod.js'; import('https://cdn.example.com/other.js'); import 'lodash';",
    );
    let enc = |u: &str| {
        let abs = resolve(u, base);
        cfg().encode_url(&abs)
    };
    assert!(
        out.contains(&format!("'{}'", enc("./mod.js"))),
        "relative specifier routed: {}",
        out
    );
    assert!(
        out.contains(&format!("'{}'", enc("https://cdn.example.com/other.js"))),
        "dynamic specifier routed: {}",
        out
    );
    assert!(out.contains("'lodash'"), "bare specifier intact: {}", out);
}

#[test]
fn js_body_routed_specifier_stays_single() {
    let base = "https://cdn.example.com/lib/app.js";
    let c = cfg();
    let mut r0 = Rewriter::new(c.clone());
    r0.set_base(base);
    let once = r0.rewrite_js_body("import './mod.js';");
    let route = once.trim_start_matches("import '").trim_end_matches("';");
    assert!(
        !route.contains("import"),
        "route extraction failed: {}",
        once
    );
    let mut r = Rewriter::new(c.clone());
    r.set_base(base);
    let twice = r.rewrite_js_body(&format!("import '{}';", route));
    assert_eq!(twice, once, "second pass must re-emit one route, not wrap");
}

#[test]
fn js_literal_directory_keeps_last_segment_visible() {
    let mut c = cfg();
    c.codec = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    let base = "https://www.google.com/sorry/index";
    let mut r = Rewriter::new(c.clone());
    r.set_base(base);
    let js = "var api='https://www.google.com/recaptcha/enterprise/';var page='https://www.google.com/';var file='https://www.google.com/x.js';";
    let out = r.rewrite_js_body(js);
    let oroot = c.encode_url("https://www.google.com");
    let dir_route = format!("{oroot}/recaptcha/enterprise/");
    assert!(
        out.contains(&format!("'{dir_route}'")),
        "directory literal split: {out}",
    );
    // Not the single token for the whole directory.
    assert!(
        !out.contains(&c.encode_url("https://www.google.com/recaptcha/enterprise/")),
        "whole-directory token absent: {}",
        out
    );
    // Root-only literals keep the plain single-token form.
    assert!(
        out.contains(&format!("'{}'", c.encode_url("https://www.google.com/"))),
        "root-only literal unchanged: {}",
        out
    );

    // decodable route.
    let oroot = c.encode_url("https://www.google.com");
    assert!(
        out.contains(&format!("'{oroot}/x.js'")),
        "file literal split with visible path: {}",
        out
    );
    assert!(
        !out.contains(&format!(
            "'{}'",
            c.encode_url("https://www.google.com/x.js")
        )),
        "opaque whole-file token must be gone: {}",
        out
    );
}

#[test]
fn js_literal_file_keeps_path_visible_732() {
    let mut c = cfg();
    c.origin = "https://engine.example".to_string();
    c.codec = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://www.tiktok.com/");
    let js = "var m='https://www.tiktok.com/module_meta/common-login/vmok-manifest.json';";
    let out = r.rewrite_js_body(js);
    let key = core::array::from_fn(|i| i as u8);
    let token =
        crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://www.tiktok.com"));
    let want =
        format!("https://engine.example/j/{token}/module_meta/common-login/vmok-manifest.json");
    assert!(
        out.contains(&format!("'{want}'")),
        "file literal must be split-routed with the path visible: {out}"
    );
    assert!(
        !out.contains(
            &c.encode_url("https://www.tiktok.com/module_meta/common-login/vmok-manifest.json")
        ),
        "opaque whole-file token must be gone: {out}"
    );
}

#[test]
fn js_literal_base_matches_attribute_route_743() {
    let mut c = cfg();
    c.origin = "https://engine.example".to_string();
    c.codec = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    let base_url = "https://cdn.example/z-ai/frontend/prod-fe/assets/";
    let file_url = "https://cdn.example/z-ai/frontend/prod-fe/assets/index-abc.js";
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://chat.z.ai/");
    let js = format!("var base='{base_url}';var u=base+'index-abc.js';");
    let js_out = r.rewrite_js_body(&js);
    let mut r2 = Rewriter::new(c.clone());
    r2.set_base("https://chat.z.ai/");
    let doc =
        format!("<html><head><script src=\"{file_url}\"></script></head><body></body></html>");
    let html_out = format!("{}{}", r2.process(&doc), r2.finish());
    let attr = html_out
        .split("src=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    let lit = js_out
        .split("var base='")
        .nth(1)
        .unwrap()
        .split('\'')
        .next()
        .unwrap();
    assert_eq!(
        format!("{lit}index-abc.js"),
        attr,
        "base literal + relative file must equal the attribute route: js={js_out} html={html_out}"
    );

    let key = core::array::from_fn(|i| i as u8);
    let token =
        crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example"));
    assert!(
        attr.contains(&format!(
            "/j/{token}/z-ai/frontend/prod-fe/assets/index-abc.js"
        )),
        "canonical origin-token + full path split: {attr}"
    );
}

#[test]
fn literal_split_off_matches_html_attribute_route_745() {
    let mut c = cfg();
    c.origin = "https://engine.example".to_string();
    c.codec = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    let css = "https://abs.twimg.com/x-web/x-web/assets/styles-X.css";
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://x.com/i/flow/login");
    r.set_literal_split(false);
    let doc = format!(
        "<html><head><link rel=\"stylesheet\" href=\"{css}\"><script>var h=\"{css}\";</script></head><body></body></html>"
    );
    let out = format!("{}{}", r.process(&doc), r.finish());
    let attr = out
        .split("href=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    let lit = out
        .split("var h=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    assert_eq!(attr, lit, "href and literal must be identical: {out}");
    assert_eq!(
        attr,
        c.encode_url(css),
        "both must be the whole-token route: {out}"
    );
}

#[test]
fn literal_split_default_stays_split_745() {
    let mut c = cfg();
    c.origin = "https://engine.example".to_string();
    c.codec = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    let mut r = Rewriter::new(c);
    r.set_base("https://x.com/");
    let out = r.rewrite_js_body("var h=\"https://abs.twimg.com/x-web/x-web/assets/styles-X.css\";");
    let key = core::array::from_fn(|i| i as u8);
    let token =
        crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://abs.twimg.com"));
    assert!(
        out.contains(&format!("/j/{token}/x-web/x-web/assets/styles-X.css")),
        "default keeps the split form: {out}"
    );
}

#[test]
fn external_script_body_routes_pass_through() {
    let base = "https://cdn.example.com/lib/app.js";
    let origin = "https://engine.example.org";
    let mut c = cfg();
    c.origin = origin.to_string();
    let token = c.encode_url("https://keep.example/ok");
    let mut r = Rewriter::new(c);
    r.set_base(base);
    let out = r.rewrite_js_body(&format!(
        "import({token:?}); fetch(\"https://engine.example.org/j/d29ybGQ\");"
    ));
    assert!(
        out.contains(&format!("{token:?}")),
        "decodable route stays single: {}",
        out
    );
    assert!(
        out.contains(r#"fetch("https://engine.example.org/j/d29ybGQ")"#),
        "engine-origin URL stays local: {}",
        out
    );
}

#[test]
fn vite_mapdeps_relative_assets_route_against_module_base() {
    // no referrer recovery can resolve correctly.
    let base = "https://cdn.example.com/serp/_app/immutable/entry/app.js";
    let mut c = cfg();
    c.origin = "https://engine.example.org".to_string();
    let mut r = Rewriter::new(c.clone());
    r.set_base(base);
    let js = r#"m.f=["../chunks/aB12.js","../nodes/0.Cd.js","../assets/app.css"];"#;
    let out = r.rewrite_js_body(js);
    for (dep, abs) in [
        (
            "../chunks/aB12.js",
            "https://cdn.example.com/serp/_app/immutable/chunks/aB12.js",
        ),
        (
            "../nodes/0.Cd.js",
            "https://cdn.example.com/serp/_app/immutable/nodes/0.Cd.js",
        ),
        (
            "../assets/app.css",
            "https://cdn.example.com/serp/_app/immutable/assets/app.css",
        ),
    ] {
        assert!(
            out.contains(&format!("{}{}{}", '"', c.encode_url(abs), '"')),
            "dep {} routed: {}",
            dep,
            out
        );
        assert!(!out.contains(dep), "raw dep {} gone: {}", dep, out);
    }
    let mut r2 = Rewriter::new(c);
    r2.set_base(base);
    let twice = r2.rewrite_js_body(&out);
    assert_eq!(twice, out);
}

#[test]
fn script_src_keeps_filename_fragment_for_self_location() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://site.example/dir/page.html");
    let out = format!(
        "{}{}",
        r.process("<script src=\"https://cdn.cmp.example/sdk/otBannerSdk.js\"></script>"),
        r.finish()
    );
    let route = cfg().encode_url("https://cdn.cmp.example/sdk/otBannerSdk.js");
    assert!(
        out.contains(&format!("src=\"{}#otBannerSdk.js\"", route)),
        "filename rides as a route fragment: {}",
        out
    );

    // decode - the bare destination.
    let val = out
        .split("src=\"")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .unwrap_or_default();
    let decoded = val
        .split('#')
        .next()
        .and_then(|tok| tok.rsplit('/').next())
        .and_then(crate::encode::b64u_decode)
        .and_then(|b| String::from_utf8(b).ok())
        .unwrap_or_default();
    assert_eq!(decoded, "https://cdn.cmp.example/sdk/otBannerSdk.js");
}

fn keyed_cfg() -> RewriteConfig {
    let mut c = cfg();
    c.codec = Codec::Keyed {
        prefix: "/zl/".into(),
        key: core::array::from_fn(|i| i as u8),
    };
    c
}

#[test]
fn js_literal_origin_only_token_stays_slash_free() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://www.startpage.com/");
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    let js = r#"var a="https://cdn.startpage.com";var b=a+"/sp/cdn/images/x.svg";"#;
    let out = r.rewrite_js_body(js);
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &key,
        b"https://cdn.startpage.com",
    ));
    let route = format!("/zl/{}", token);
    assert!(
        out.contains(&route),
        "origin-only literal routes slash-free: {}",
        out
    );
    assert!(
        !out.contains("cdn.startpage.com"),
        "dest stays opaque: {}",
        out
    );
    let split = format!("{}/sp/cdn/images/x.svg", route);
    assert_eq!(
        crate::encode::decode_path(&c.codec, "", &split).as_deref(),
        Some("https://cdn.startpage.com/sp/cdn/images/x.svg")
    );
    // a source trailing slash is kept (browser concat semantics)
    let js2 = r#"var a="https://cdn.example/";"#;
    let out2 = r.rewrite_js_body(js2);
    let token2 =
        crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example/"));
    assert!(
        out2.contains(&format!("/zl/{}", token2)),
        "source slash kept: {}",
        out2
    );
    // protocol-relative origin-only literal
    let js3 = r#"var a="//cdn.example";"#;
    let out3 = r.rewrite_js_body(js3);
    let token3 =
        crate::encode::b64u_encode(&crate::encode::keyed_token(&key, b"https://cdn.example"));
    assert!(
        out3.contains(&format!("/zl/{}", token3)),
        "protocol-relative origin routes slash-free: {}",
        out3
    );
}
#[test]
fn keyed_script_src_mints_path_preserving_route() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://www.youtube.com/embed/aqz-KE-bpKQ");
    let html = "<script src=\"https://www.youtube.com/s/_/ytembeds/_/js/k=ytembeds.base.en_US.x.2021.O/am=A/d=1/rs=R/m=root,base?cb=42\" id=\"base-js\"></script>";
    let out = format!("{}{}", r.process(html), r.finish());
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://www.youtube.com",
    ));
    let expected = format!(
        "/zl/{}{}",
        token, "/s/_/ytembeds/_/js/k=ytembeds.base.en_US.x.2021.O/am=A/d=1/rs=R/m=root,base?cb=42"
    );
    assert!(
        out.contains(&expected),
        "origin-only token + visible path/query: {}",
        out
    );
}

#[test]
fn opaque_script_src_short_filename_gains_fragment() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://site.example/");
    let out = format!(
        "{}{}",
        r.process(r#"<script src="https://cdn.example/a"></script>"#),
        r.finish()
    );
    let qa = cfg().encode_url("https://cdn.example/a");
    assert!(
        out.contains(&format!("src=\"{}#a\"", qa)),
        "short filename over an opaque route: {}",
        out
    );
}

#[test]
fn route_visible_tail_units() {
    let c = keyed_cfg();
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://cdn.example",
    ));
    let split = format!("/zl/{token}/a/b.js");
    assert_eq!(route_visible_tail(&c, &split), "/a/b.js");
    let opaque = format!("/zl/{token}");
    assert_eq!(route_visible_tail(&c, &opaque), "");
}

#[test]
fn keyed_split_script_src_gains_no_fragment() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://duckduckgo.com/");
    let doc = r#"<script src="/static-pages/home-desktop/_next/static/chunks/x.js"></script>"#;
    let out = format!("{}{}", r.process(doc), r.finish());
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://duckduckgo.com",
    ));
    let expected = format!(
        "/zl/{}/static-pages/home-desktop/_next/static/chunks/x.js",
        token
    );
    assert!(
        out.contains(&expected),
        "split route with visible path: {}",
        out
    );
    assert!(
        !out.contains("#x.js"),
        "no fragment on a split route: {}",
        out
    );
}

#[test]
fn turbopack_fallback_base_routes_to_split_form() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base(
        "https://duckduckgo.com/static-pages/home-desktop/_next/static/chunks/turbopack-26asm.js",
    );
    let runtime = r#"var w="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"/static-pages/home-desktop/_next/";"#;
    let out = r.rewrite_js_body(runtime);
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://duckduckgo.com",
    ));
    let expected = format!("/zl/{}/static-pages/home-desktop/_next/", token);
    assert!(out.contains(&expected), "routed chunk base: {}", out);
    assert!(
        !out.contains(r#""/static-pages/home-desktop/_next/""#),
        "no verbatim fallback: {}",
        out
    );
}

#[test]
fn turbopack_chunk_key_protocol_holds_through_engine() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://duckduckgo.com/");
    let doc = r#"<script src="/static-pages/home-desktop/_next/static/chunks/x.js"></script>"#;
    let out = format!("{}{}", r.process(doc), r.finish());
    let src_attr = out
        .split("src=")
        .nth(1)
        .and_then(|s| s.split('"').nth(1))
        .unwrap_or_default();
    let mut r2 = Rewriter::new(c.clone());
    r2.set_base(
        "https://duckduckgo.com/static-pages/home-desktop/_next/static/chunks/turbopack-26asm.js",
    );
    let runtime = r#"var w="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"/static-pages/home-desktop/_next/";"#;
    let w = r2.rewrite_js_body(runtime);
    let base_val = w.rsplit('"').nth(1).unwrap_or_default();
    assert_eq!(
        format!("{}{}", base_val, "static/chunks/x.js"),
        src_attr,
        "raw src key equality: base={} src={}",
        base_val,
        src_attr
    );
}

#[test]
fn legacy_script_src_keeps_opaque_route() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://site.example/page.html");
    let out = format!(
        "{}{}",
        r.process("<script src=\"https://cdn.example/sdk/app.js\"></script>"),
        r.finish()
    );
    let route = cfg().encode_url("https://cdn.example/sdk/app.js");
    assert!(
        out.contains(&format!("src=\"{}#app.js\"", route)),
        "legacy stays opaque + fragment: {}",
        out
    );
}

#[test]
fn keyed_script_src_long_path_keeps_opaque_route() {
    let c = keyed_cfg();
    let long_seg = "a".repeat(2100);
    let src = format!("https://cdn.example/{}/x.js", long_seg);
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://site.example/");
    let out = format!(
        "{}{}",
        r.process(&format!("<script src=\"{}\"></script>", src)),
        r.finish()
    );
    let opaque = c.encode_url(&src);
    assert!(
        out.contains(&opaque),
        "long path falls back to the opaque route: {}",
        out
    );
    assert!(
        !out.contains(&long_seg),
        "no visible tail beyond the recoverPath cap: {}",
        out
    );
}

#[test]
fn keyed_script_src_with_own_fragment_keeps_it() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://site.example/");
    let out = format!(
        "{}{}",
        r.process("<script src=\"https://cdn.example/b.js#own\"></script>"),
        r.finish()
    );
    assert!(
        out.contains("/b.js#own"),
        "visible path and own fragment: {}",
        out
    );
    assert!(!out.contains("#own#"), "no doubled fragment: {}", out);
}

#[test]
fn script_src_fragment_shapes() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://site.example/page.html");
    let out = format!(
        "{}{}",
        r.process(
            "<script src=\"https://cdn.example/a.js?v=2\"></script><script src=\"https://cdn.example/b.js#own\"></script><script src=\"https://cdn.example/\"></script><a href=\"https://cdn.example/c.js\">x</a><img src=\"https://cdn.example/d.png\">"
        ),
        r.finish()
    );
    // Query is stripped from the filename fragment.
    let qa = cfg().encode_url("https://cdn.example/a.js?v=2");
    assert!(
        out.contains(&format!("src=\"{}#a.js\"", qa)),
        "query stripped from the fragment: {}",
        out
    );

    let qb = cfg().encode_url("https://cdn.example/b.js");
    assert!(
        out.contains(&format!("src=\"{}#own\"", qb)),
        "own fragment kept, no second one: {}",
        out
    );
    // Root-only path: no filename to expose, no fragment.
    let qc = cfg().encode_url("https://cdn.example/");
    assert!(
        out.contains(&format!("src=\"{}\"", qc)),
        "root-only src untouched: {}",
        out
    );
    assert!(
        !out.contains("#c.js"),
        "anchor href gains no fragment: {}",
        out
    );
    assert!(
        !out.contains("#d.png"),
        "img src gains no fragment: {}",
        out
    );
}

#[test]
fn importmap_script_routes_through_the_engine() {
    let c = keyed_cfg();
    let mut r = Rewriter::new(c.clone());
    r.set_base("https://site.example/dir/page.html");
    let html = "<script type=\"importmap\">{\"imports\":{\"lodash\":\"https://cdn.example/l.js\"},\"scopes\":{\"https://site.example/app/\":{\"widget\":\"https://cdn.example/w.js\"}}}</script>";
    let out = format!("{}{}", r.process(html), r.finish());
    assert!(
        out.contains(&format!(
            "\"lodash\":\"{}\"",
            c.encode_url("https://cdn.example/l.js")
        )),
        "bare key intact, value routed: {}",
        out
    );
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://site.example",
    ));
    let split_scope = format!("/zl/{}/app/", token);
    assert!(
        out.contains(&split_scope),
        "scope prefix key rides the split form: {}",
        out
    );
    assert!(
        out.contains(&format!(
            "\"widget\":\"{}\"",
            c.encode_url("https://cdn.example/w.js")
        )),
        "scope value routed: {}",
        out
    );
}

#[test]
fn importmap_invalid_json_stays_verbatim() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://site.example/");
    let html = "<script type=\"importmap\">{not json at all</script>";
    let out = format!("{}{}", r.process(html), r.finish());
    assert!(out.contains("{not json at all"), "verbatim: {}", out);
}

#[test]
fn format_attr_quotes_values_that_need_it() {
    assert_eq!(format_attr("title", "plain", None), "title=plain");
    assert_eq!(format_attr("title", "a=b", None), "title=\"a=b\"");
    assert_eq!(format_attr("title", "a`b", None), "title=\"a`b\"");
    assert_eq!(format_attr("title", "a<b", None), "title=\"a&lt;b\"");
    // An explicit quote style is preserved.
    assert_eq!(format_attr("title", "a<b", Some('\'')), "title='a&lt;b'");
}

#[test]
fn entity_decoded_gt_cannot_break_out_of_attrs() {
    // img as real, script-bearing markup.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<span title=x&gt;<img src=x onerror=alert(1)>>hi</span>"),
        r.finish()
    );
    assert!(
        out.contains("title=\"x&gt;&lt;img\""),
        "quoted and escaped: {}",
        out
    );
    assert!(!out.contains("title=x"), "unquoted again: {}", out);
    assert!(!out.contains("<img src=x"), "breakout: {}", out);
}

#[test]
fn unquoted_entity_value_round_trips() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<p title=a&amp;lt;b>x</p><img src=\"https://t.example/i.png\">"),
        r.finish()
    );
    assert!(
        out.contains("title=\"a&amp;lt;b\""),
        "quoted and escaped re-emit: {}",
        out
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/i.png")),
        "later markup rewritten: {}",
        out
    );
}

#[test]
fn apostrophe_in_unquoted_attr_does_not_eat_document() {
    // that swallows the rest of the document.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<p class=it's>hi</p><img src=\"https://t.example/i.png\">"),
        r.finish()
    );
    assert!(out.contains("class=\"it's\""), "quoted re-emit: {}", out);
    assert!(out.contains("hi</p>"), "closed at '>': {}", out);
    assert!(
        out.contains(&cfg().encode_url("https://t.example/i.png")),
        "later markup rewritten: {}",
        out
    );
}

#[test]
fn slash_separated_attributes_still_rewrite() {
    // part of the name.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}{}",
        r.process("<img/src=\"https://t.example/x.gif\">"),
        r.process("<a/href=\"https://t.example/p\">x</a>"),
        r.finish()
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/x.gif")),
        "img src rewritten: {}",
        out
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/p")),
        "a href rewritten: {}",
        out
    );
    // The folded '/' still separates: no `<imgsrc=` / `<ahref=`.
    assert!(out.contains("<img src="), "img tag name intact: {}", out);
    assert!(out.contains("<a href="), "a tag name intact: {}", out);

    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process("<a/b/href=\"https://t.example/p\">x</a>");
    assert!(
        out.contains(&cfg().encode_url("https://t.example/p")),
        "href after a second slash rewritten: {}",
        out
    );
}

#[test]
fn absolute_urls_get_the_same_normalization_as_relative_ones() {
    let enc = |s: &str| {
        let mut r = Rewriter::new(cfg());
        r.set_base("https://example.com/");
        let out = format!("{}{}", r.process(s), r.finish());
        out
    };
    for (src, want) in [
        (
            "<img src=\"https://EXAMPLE.com/P\">",
            "https://example.com/P",
        ),
        (
            "<img src=\"https://ex\tample.com/p\">",
            "https://example.com/p",
        ),
        ("<a href=\"https://ex.com/a\nb\">", "https://ex.com/ab"),
        ("<a href=\"https://ex.com\\a\\b\">", "https://ex.com/a/b"),
    ] {
        let out = enc(src);
        assert!(
            out.contains(&cfg().encode_url(want)),
            "{:?} should route {:?}: {}",
            src,
            want,
            out
        );
    }
}

#[test]
fn comment_ends_at_incorrect_close_form() {
    // must not sleep until the next "-->".
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<!-- x --!><img src=\"https://t.example/p.gif\"><!-- y -->"),
        r.finish()
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/p.gif")),
        "img after --!> rewritten: {}",
        out
    );
    assert!(out.contains("--!>"), "marker kept: {}", out);
}

#[test]
fn multibyte_comment_tail_does_not_panic() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let a = r.process("<!-- €");
    let b = r.process(" mid");
    let c = r.process("dle --> tail");
    let out = format!("{}{}{}", a, b, c);
    assert_eq!(out, "<!-- € middle --> tail");
}

#[test]
fn split_script_tag_still_rewrites_body() {
    // tag split across chunks still classifies as script.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let a = r.process("<scr");
    let b = r.process("ipt>var u='https://t.example/x';</script>");
    let out = format!("{}{}", a, b);
    assert!(
        out.contains(&cfg().encode_url("https://t.example/x")),
        "script body literal rewritten: {}",
        out
    );
}

#[test]
fn split_head_tag_injects_bootstrap_before_scripts() {
    // split head tag: bootstrap lands before the page's scripts
    let mut r = Rewriter::new(RewriteConfig::default());
    r.set_base("https://example.com/");
    let a = r.process("<he");
    let b = r.process("ad><script>var s=1;</script>");
    let out = format!("{}{}", a, b);
    let bi = out.find("bootstrap.js").unwrap();
    let si = out.find("var s=1").unwrap();
    assert!(bi < si, "bootstrap before page scripts: {}", out);
}

#[test]
fn close_tag_prefix_in_string_does_not_end_script() {
    // string "</scripts" inside a script body never ends it.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process("<script>var s=\"</scripts\";var u='https://t.example/x';</script>"),
        r.finish()
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/x")),
        "literal after the string rewritten: {}",
        out
    );
    assert!(out.contains("</scripts"), "string intact: {}", out);
}

#[test]
fn antiframe_computed_arm_folds_castle_frame_check() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://x.com/");
    r.set_antiframe_computed(true);
    let out = r.rewrite_js_body(
        "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}",
    );
    assert!(out.contains("self===self"), "frame check folds: {out}");
    assert!(!out.contains("window[Ez]"), "frame check folds: {out}");
    let mut off = Rewriter::new(cfg());
    off.set_base("https://x.com/");
    let plain = off.rewrite_js_body(
        "Ez=`top`;Iae=function(){try{return d(v,typeof window,J,B,N,T)&&window.self===window[Ez]}catch{return DE}}",
    );
    assert!(
        plain.contains("window[Ez]"),
        "default keeps the read: {plain}"
    );
}

#[test]
fn double_escaped_script_closes_at_the_real_end() {
    // as markup: URL literals unrewritten, antiframe skipped.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process(
            "<script><!--\ndocument.write('<script>a</script>');\nvar u = \"https://cdn.x.com/a.js\";\nif (top.location != self.location) top.location = location;\n//--></script><img src=\"https://t.example/z.gif\">"
        ),
        r.finish()
    );
    assert!(
        out.contains(&cfg().encode_url("https://cdn.x.com/a.js")),
        "literal after the double-escaped close rewritten: {}",
        out
    );
    assert!(out.contains("document.write"), "body intact: {}", out);

    // real close tag is rewritten as markup, not swallowed.
    assert!(
        out.contains(&cfg().encode_url("https://t.example/z.gif")),
        "markup after the real close rewritten: {}",
        out
    );
}

#[test]
fn escaped_comment_script_still_closes_normally() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = format!(
        "{}{}",
        r.process(
            "<script><!-- guard\nvar u = \"https://cdn.x.com/a.js\";\n//--></script><img src=\"https://t.example/z.gif\">"
        ),
        r.finish()
    );
    assert!(
        out.contains(&cfg().encode_url("https://cdn.x.com/a.js")),
        "literal inside the escaped block rewritten: {}",
        out
    );
    assert!(
        out.contains(&cfg().encode_url("https://t.example/z.gif")),
        "markup after the close rewritten: {}",
        out
    );
}

#[test]
fn partial_comment_open_waits_for_more_input() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let a = r.process("<!");
    let b = r.process("-- a > <script> never closed -->");
    let c = r.process("<img src=\"https://t.example/z.gif\">");
    let out = format!("{}{}{}", a, b, c);
    assert!(
        out.contains(&cfg().encode_url("https://t.example/z.gif")),
        "img after the comment rewritten: {}",
        out
    );
}

#[test]
fn rcdata_rawtext_content_not_rewritten_as_markup() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let html = r#"<textarea><a href="https://t.example/p">x</a></textarea><noembed><a href="https://t.example/n">z</a></noembed><xmp><a href="https://t.example/x">w</a></xmp>"#;
    let out = format!("{}{}", r.process(html), r.finish());
    assert_eq!(out, html, "raw text verbatim");
}

#[test]
fn html5_colon_entity_decodes_in_urls() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/dir/page.html");
    let a = format!(
        "{}{}",
        r.process("<a href=\"https&colon;//t.example/a\">c</a>"),
        r.finish()
    );
    assert_eq!(decoded_attr(&a, "href"), "https://t.example/a", "{}", a);
    let b = format!(
        "{}{}",
        r.process("<a href=\"/x&num;frag\">n</a>"),
        r.finish()
    );
    assert!(b.contains("#frag"), "fragment client-side: {}", b);
    assert!(
        b.contains(&cfg().encode_url("https://example.com/x")),
        "{}",
        b
    );
    let c = format!("{}{}", r.process("<a href=\"/y&sol;z\">s</a>"), r.finish());
    assert!(
        c.contains(&cfg().encode_url("https://example.com/y/z")),
        "{}",
        c
    );
}

#[test]
fn blocked_raw_swallows_close_tagless_body_bounded() {
    let c = RewriteConfig {
        block_hosts: vec!["ads.example.net".into()],
        ..cfg()
    };
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    let mut out = r.process("<script src=\"https://cdn.ads.example.net/x.js\">");
    out.push_str(&r.process(&"x".repeat(DROP_RAW_CAP * 4)));
    assert!(
        r.buf.len() <= DROP_RAW_CAP,
        "swallow buffer bounded without a close tag: {}",
        r.buf.len()
    );
    out.push_str(&r.process("</script>after"));
    out.push_str(&r.finish());
    assert!(!out.contains("ads.example.net"), "blocked: {}", out);
    assert!(out.contains("after"), "post-close text survives: {}", out);
}

#[test]
fn svg_self_closed_blocked_script_keeps_document() {
    let c = RewriteConfig {
        block_hosts: vec!["ads.example".into()],
        ..cfg()
    };
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    let mut out = r.process(r#"<svg><script href="https://ads.example/t.js"/></svg><p>before</p>"#);
    out.push_str(&r.process(&"<p>fill</p>".repeat(90000)));
    out.push_str(&r.process("<p>after</p>"));
    out.push_str(&r.finish());
    assert!(!out.contains("ads.example"), "blocked: {}", out);
    assert!(out.contains("before"), "early content: {}", out);
    assert!(out.contains("after"), "late content: {}", out);
}

#[test]
fn svg_self_closed_script_returns_to_markup() {
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process(
        r#"<svg><script href="https://cdn.example.com/t.js"/></svg><a href="https://example.com/next">n</a>"#,
    );
    let out = out + &r.finish();
    assert!(
        out.contains(&cfg().encode_url("https://example.com/next")),
        "post-svg anchor routed: {}",
        out
    );
}

#[test]
fn math_self_closed_style_keeps_document() {
    // MathML arm: same shape as the svg one.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let mut out = r.process("<math><style href='x.css'/></math><p>keep</p>");
    out.push_str(&r.process(&"<p>fill</p>".repeat(90000)));
    out.push_str(&r.process("<p>after</p>"));
    out.push_str(&r.finish());
    assert!(out.contains("keep"), "early content: {}", out);
    assert!(out.contains("after"), "late content: {}", out);
}

#[test]
fn plain_self_closed_script_stays_raw() {
    // scope guard: OUTSIDE foreign content browsers ignore

    // its body still gets the JS-literal pass.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let out = r.process(r#"<script/>var u = "https://cdn.example.net/a.js";</script>tail"#);
    let out = out + &r.finish();
    assert!(
        out.contains(&cfg().encode_url("https://cdn.example.net/a.js")),
        "script body rewritten: {}",
        out
    );
    assert!(out.contains("tail"), "post-script text: {}", out);
}

#[test]
fn svg_open_style_keeps_css_pass() {
    // <style> body inside svg keeps the css-block pass.
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let mut out =
        r.process("<svg><style>a{background:url(https://example.com/i.png)}</style></svg>");
    out.push_str(&r.finish());
    assert!(
        out.contains(&cfg().encode_url("https://example.com/i.png")),
        "css pass ran: {}",
        out
    );
}

#[test]
fn normal_raw_block_stays_untrimmed() {
    // buffers whole until its close tag (browser raw-text parity).
    let mut r = Rewriter::new(cfg());
    r.set_base("https://example.com/");
    let big = "var x = 1;".repeat(60000);
    let _ = r.process("<script>");
    let _ = r.process(&big);
    assert!(
        r.buf.len() >= big.len(),
        "normal raw buffer untouched: {}",
        r.buf.len()
    );
    let mut out = r.process("</script>done");
    out.push_str(&r.finish());
    assert!(out.contains("var x = 1;"), "script body survives");
    assert!(out.contains("done"));
}
#[test]
fn userinfo_url_literals_stay_verbatim() {
    // userinfo URLs are config, not requests; real fetch URLs route
    let r = Rewriter::new(cfg());
    let dsn = "https://abc123@o456.ingest.sentry.io/42";
    let js = format!(
        "Sentry.init({{ dsn: '{}' }}); fetch('https://www.example.com/api');",
        dsn
    );
    let out = r.rewrite_js_body(&js);
    assert!(out.contains(dsn), "DSN literal must stay verbatim: {out}");
    let route = format!(
        "/j/{}",
        crate::encode::b64u_encode(b"https://www.example.com/api")
    );
    assert!(
        out.contains(&route),
        "browser-owned fetch URL must still route: {out}"
    );
}
#[test]
fn userinfo_gate_is_authority_only() {
    let r = Rewriter::new(cfg());

    let out = r.rewrite_js_body("fetch('https://www.example.com/mail?to=a@b.com')");
    let route = format!(
        "/j/{}",
        crate::encode::b64u_encode(b"https://www.example.com/mail?to=a@b.com")
    );
    assert!(out.contains(&route), "query @ must not gate: {out}");
    // The inline handler path uses the same literal gate.
    let mut r2 = Rewriter::new(cfg());
    let html = r#"<a onclick="send('https://key@host.example/42')">u</a>"#;
    let out2 = r2.process(html);
    assert!(
        out2.contains("https://key@host.example/42"),
        "inline handler literal keeps verbatim value: {out2}"
    );
}
#[test]
fn userinfo_html_attributes_still_route() {
    let mut r = Rewriter::new(cfg());
    let out = r.process(r#"<a href="https://user:pw@example.com/x">u</a>"#);
    let route = format!(
        "/j/{}",
        crate::encode::b64u_encode(b"https://user:pw@example.com/x")
    );
    assert!(out.contains(&route), "href routing must not change: {out}");
}

#[test]
fn prefetch_collects_routed_subresources_and_skips_blocked_hosts() {
    let mut c = cfg();
    c.origin = "https://jet.example.com".to_string();
    c.block_hosts = vec!["ads.example.net".to_string()];
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/page/");
    r.set_prefetch_collect(true);
    r.process(
        r#"<html><head><link rel="stylesheet" href="/s.css"><link rel="preload" href="/f.woff2" as="font"><link rel="icon" href="/i.png"></head><body><script src="https://example.com/app.js"></script><script src="https://ads.example.net/t.js"></script><img src="/pic.png"></body></html>"#,
    );
    r.finish();
    let drained = r.take_prefetch_urls();
    assert_ne!(drained, "[]", "routes must collect");
    assert!(drained.contains("\"script\""), "{drained}");
    assert!(drained.contains("\"style\""), "{drained}");
    assert!(drained.contains("\"font\""), "{drained}");
    assert!(drained.contains("\"image\""), "{drained}");

    assert!(!drained.contains("ads.example.net"), "{drained}");
    assert!(!drained.contains("pic.png"), "{drained}");
    assert_eq!(r.take_prefetch_urls(), "[]");
}

#[test]
fn prefetch_dedups_ignores_non_routes_and_stays_off_by_default() {
    let mut c = cfg();
    c.origin = "https://jet.example.com".to_string();
    let mut r = Rewriter::new(c);
    r.set_base("https://example.com/");
    r.set_prefetch_collect(true);
    r.process(r#"<script src="/a.js"></script><script src="/a.js"></script><a href="/page">x</a>"#);
    r.finish();
    let drained = r.take_prefetch_urls();

    assert_eq!(drained.matches("\"script\"").count(), 1, "{drained}");
    let mut r2 = Rewriter::new(cfg());
    r2.set_base("https://example.com/");
    r2.process(r#"<script src="/a.js"></script>"#);
    r2.finish();
    assert_eq!(r2.take_prefetch_urls(), "[]");
}

#[test]
fn ancestor_strings_cover_body_stream_and_event_paths() {
    let source = "top.location.origin;top.document.title";
    let mut off = Rewriter::new(cfg());
    off.set_frame_globals(true);
    off.set_base("https://example.com/");
    assert!(!off.rewrite_js_body(source).contains("__zlAncStr("));

    let mut on = Rewriter::new(cfg());
    on.set_frame_globals(true);
    on.set_ancestor_strings(true);
    on.set_base("https://example.com/");
    let body = on.rewrite_js_body(source);
    assert!(body.contains("__zlAncStr(\"topOrigin\")"), "{body}");
    assert!(body.contains("__zlAncStr(\"topTitle\")"), "{body}");

    let mut streaming = Rewriter::new(cfg());
    streaming.set_frame_globals(true);
    streaming.set_ancestor_strings(true);
    streaming.set_base("https://example.com/");
    let mut out = streaming.process("<script>top.document.title</script>");
    out.push_str(&streaming.finish());
    assert!(out.contains("__zlAncStr(\"topTitle\")"), "{out}");

    let mut event = Rewriter::new(cfg());
    event.set_frame_globals(true);
    event.set_ancestor_strings(true);
    event.set_base("https://example.com/");
    let out = event.process("<button onclick=\"top.location.origin\">x</button>");
    assert!(out.contains("__zlAncStr("), "{out}");
    assert!(out.contains("topOrigin"), "{out}");
}

#[test]
fn ancestor_strings_stay_default_off_and_respect_generic_gates() {
    assert!(!cfg().ancestor_strings);
    let source = "top.document.title";
    let mut generic_off = Rewriter::new(cfg());
    generic_off.set_frame_globals(true);
    generic_off.set_ancestor_strings(true);
    generic_off.cfg.rewrite_globals = false;
    assert!(!generic_off.rewrite_js_body(source).contains("__zlAncStr("));

    let mut page_mode = Rewriter::new(cfg());
    page_mode.set_ancestor_strings(true);
    assert!(!page_mode.rewrite_js_body(source).contains("__zlAncStr("));
}

#[test]
fn ancestor_mode_preserves_unapproved_legacy_event_behavior() {
    let source = "<button onclick=\"parent.location.href='https://example.com/x'\">x</button>";
    let mut off = Rewriter::new(cfg());
    off.set_frame_globals(true);
    off.set_base("https://example.com/");
    let expected = off.process(source);
    let mut on = Rewriter::new(cfg());
    on.set_frame_globals(true);
    on.set_ancestor_strings(true);
    on.set_base("https://example.com/");
    assert_eq!(on.process(source), expected);
}

#[test]
fn ancestor_title_only_paths_do_not_enable_dynamic_or_eval_passes() {
    let mut body = Rewriter::new(cfg());
    body.set_frame_globals(true);
    body.set_ancestor_strings(true);
    body.set_base("https://example.com/");
    let out = body.rewrite_js_body("eval(top.document.title)");
    assert!(out.contains("__zlAncStr(\"topTitle\")"), "{out}");
    assert!(!out.contains("__zlRG("), "{out}");
    assert!(!out.contains("__zlP(("), "{out}");

    let mut event = Rewriter::new(cfg());
    event.set_frame_globals(true);
    event.set_ancestor_strings(true);
    event.set_base("https://example.com/");
    let out = event.process("<button onclick=\"top.document.title\">x</button>");
    assert!(out.contains("__zlAncStr("), "{out}");
    assert!(out.contains("topTitle"), "{out}");
    assert!(!out.contains("__zlRG("), "{out}");
}

#[test]
fn keyed_import_meta_url_keeps_cross_origin_route() {
    let mut c = keyed_cfg();
    c.origin = "https://engine.example".to_string();
    let mut r = Rewriter::new(c);
    r.set_base(
        "https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/preload-helper-BxJZk-H9.js",
    );
    let out = r.rewrite_js_body("const c = new URL('./', import.meta.url).href;");
    let token = crate::encode::b64u_encode(&crate::encode::keyed_token(
        &core::array::from_fn(|i| i as u8),
        b"https://assets-proxy.anthropic.com",
    ));
    let want = format!(
        "https://engine.example/zl/{token}/claude-ai/v2/assets/v1/preload-helper-BxJZk-H9.js"
    );
    assert!(out.contains(&want), "cross-origin route kept: {out}");
}

#[test]
fn import_meta_dest_override_keeps_plain_path() {
    let mut c = keyed_cfg();
    c.origin = "https://engine.example".to_string();
    let mut r = Rewriter::new(c);
    r.set_base("https://www.gstatic.com/dir/m.js");
    crate::js::meta::set_import_meta_dest(Some("https://accounts.google.com".into()));
    let out = r.rewrite_js_body("const u = import.meta.url;");
    crate::js::meta::set_import_meta_dest(None);
    assert!(
        out.contains("\"https://accounts.google.com/dir/m.js\""),
        "dest override keeps plain path: {out}"
    );
}
