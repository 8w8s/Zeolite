use super::*;

#[test]
fn hosts() {
    assert_eq!(url_host("https://example.com/x"), Some("example.com"));
    assert_eq!(url_host("https://EXAMPLE.com:8443/x"), Some("EXAMPLE.com"));
    assert_eq!(
        url_host("http://u:p@cdn.example.net/x"),
        Some("cdn.example.net")
    );
    assert_eq!(url_host("https://[::1]:8443/x"), Some("[::1]"));
    assert_eq!(url_host("/relative"), None);
}

#[test]
fn b64_roundtrip() {
    for s in ["", "a", "ab", "abc", "https://example.com/x?y=1", "ünïcode"] {
        assert_eq!(
            b64u_decode(&b64u_encode(s.as_bytes())).unwrap(),
            s.as_bytes()
        );
    }
}

#[test]
fn b64u_canonical_only() {
    assert_eq!(b64u_decode("Y"), None);
    assert_eq!(b64u_decode("YWJjY"), None);
    assert_eq!(b64u_decode("YWI"), Some("ab".as_bytes().to_vec()));
    assert_eq!(b64u_decode("YWJ"), None);
    assert_eq!(b64u_decode("eA"), Some("x".as_bytes().to_vec()));
    assert_eq!(b64u_decode("eB"), None);
    assert_eq!(
        b64u_decode(&b64u_encode("https://example.com/x?y=1".as_bytes())),
        Some("https://example.com/x?y=1".as_bytes().to_vec())
    );
}

#[test]
fn resolve_dot_segments_including_percent2e() {
    // %2e spellings are dot segments in path-relative refs

    let b = "https://example.com/a/b/c.html";
    assert_eq!(resolve("%2e/d.png", b), "https://example.com/a/b/d.png");
    assert_eq!(resolve("%2E%2e/up", b), "https://example.com/a/up");
    assert_eq!(resolve("x/%2e%2e/y", b), "https://example.com/a/b/y");
    assert_eq!(
        resolve("https://other.example/a/../b/./c?q=1", b),
        "https://other.example/b/c?q=1"
    );
    assert_eq!(
        resolve("https://other.example/a/%2e%2e/b", b),
        "https://other.example/b"
    );
}

#[test]
fn resolve_forms() {
    let b = "https://example.com/a/b/c.html";
    assert_eq!(resolve("d.png", b), "https://example.com/a/b/d.png");
    assert_eq!(resolve("/x", b), "https://example.com/x");
    assert_eq!(
        resolve("//cdn.example.net/x", b),
        "https://cdn.example.net/x"
    );
    assert_eq!(resolve("?q=1", b), "https://example.com/a/b/c.html?q=1");
    assert_eq!(resolve("../up", b), "https://example.com/a/up");
    assert_eq!(
        resolve("https://other.example/", b),
        "https://other.example/"
    );
    assert_eq!(resolve("#frag", b), "#frag");
    assert_eq!(
        resolve("data:image/png;base64,AAA", b),
        "data:image/png;base64,AAA"
    );
}

#[test]
fn resolve_whatwg_table() {
    let b = "https://example.com/a/b/c.html";
    let table: &[(&str, &str, &str)] = &[
        // (input, base, expected)
        ("d.png", b, "https://example.com/a/b/d.png"),
        ("../up", b, "https://example.com/a/up"),
        (".", b, "https://example.com/a/b/"),
        ("..", b, "https://example.com/a/"),
        ("./", b, "https://example.com/a/b/"),
        ("../../x", b, "https://example.com/x"),
        ("../../../../x", b, "https://example.com/x"),
        // Empty segments from "//" are preserved.
        ("a//b", b, "https://example.com/a/b/a//b"),
        (
            "..",
            "https://example.com/a//b/c.html",
            "https://example.com/a//",
        ),
        (
            "../up",
            "https://example.com/a//b/c.html",
            "https://example.com/a//up",
        ),
        ("y", "https://example.com//x", "https://example.com//y"),
        ("y", "https://example.com//x/", "https://example.com//x/y"),
        (
            "g",
            "https://example.com:8443/a/b/c.html",
            "https://example.com:8443/a/b/g",
        ),
        ("g", "https://example.com", "https://example.com/g"),
        ("/x", b, "https://example.com/x"),
        ("/a/../b", b, "https://example.com/b"),
        ("/a/./b", b, "https://example.com/a/b"),
        ("//cdn.example.net/a/../b", b, "https://cdn.example.net/b"),
        (
            "//cdn.example.net/a/../b?q=1",
            b,
            "https://cdn.example.net/b?q=1",
        ),
        ("https://h/a/../b", b, "https://h/b"),
        // special-scheme slash leniency; origin-only gains "/".
        ("https:/example.com/x", b, "https://example.com/x"),
        ("https:\\example.com\\x", b, "https://example.com/x"),
        ("http:/example.com", b, "http://example.com/"),
        ("https://example.com", b, "https://example.com/"),
        ("https://example.com?q=1", b, "https://example.com/?q=1"),
        ("//cdn.example.net", b, "https://cdn.example.net/"),
        ("//cdn.example.net/x", b, "https://cdn.example.net/x"),
        // Backslash is slash for special-scheme bases.
        ("\\x", b, "https://example.com/x"),
        ("a\\b.html", b, "https://example.com/a/b/a/b.html"),
        ("\\\\cdn.example.net\\x", b, "https://cdn.example.net/x"),
        // Query-only replaces the query and drops the fragment.
        ("?q=1", b, "https://example.com/a/b/c.html?q=1"),
        ("?", b, "https://example.com/a/b/c.html?"),
        (
            "?z=2",
            "https://example.com/a/b/c.html#top",
            "https://example.com/a/b/c.html?z=2",
        ),
        // Scheme and host lowercase; userinfo and path do not.
        ("HTTPS://EXAMPLE.COM/x", b, "https://example.com/x"),
        (
            "HtTp://User:Pw@EXAMPLE.com:8080/PaTh",
            b,
            "http://User:Pw@example.com:8080/PaTh",
        ),
        // Percent-sequences pass through untouched.
        ("a%20b.png", b, "https://example.com/a/b/a%20b.png"),
        ("/%7Euser", b, "https://example.com/%7Euser"),
        ("%41", b, "https://example.com/a/b/%41"),
        // Opaque schemes stay untouched.
        ("data:image/png;base64,AAA", b, "data:image/png;base64,AAA"),
        (
            "blob:https://example.com/x",
            b,
            "blob:https://example.com/x",
        ),
        ("javascript:void(0)", b, "javascript:void(0)"),
        ("mailto:a@b.c", b, "mailto:a@b.c"),
        ("tel:+15551234", b, "tel:+15551234"),
        ("about:blank", b, "about:blank"),
        // Documented deviations: kept client-side by the caller.
        ("#frag", b, "#frag"),
        ("#frag", "https://example.com/a/b/c.html?q=1", "#frag"),
        ("", b, ""),
        ("#", b, "#"),
    ];
    for (input, base, expected) in table {
        assert_eq!(
            resolve(input, base),
            *expected,
            "resolve({input:?}, {base:?})"
        );
    }
}

#[test]
fn codec_roundtrip() {
    let c = Codec::Base64Url {
        prefix: "/j/".into(),
    };
    let dest = "https://example.com/page";
    let path = format!("/j/{}", b64u_encode(dest.as_bytes()));
    assert_eq!(decode_path(&c, "", &path).unwrap(), dest);
    assert!(decode_path(&c, "", "/other").is_none());
}

#[test]
fn keyed_split_tail_recovers_path_732() {
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    let c = Codec::Keyed {
        prefix: "/j/".into(),
        key,
    };
    let origin = "https://www.tiktok.com";
    let dest = "https://www.tiktok.com/module_meta/common-login/vmok-manifest.json";
    let token = b64u_encode(&keyed_token(&key, origin.as_bytes()));
    // The minted split route (origin token + verbatim path).
    let path = format!("/j/{token}/module_meta/common-login/vmok-manifest.json");
    let decoded = decode_path(&c, "", &path).expect("split tail must recover");
    assert_eq!(decoded, dest);
    let resolved = format!("/j/{token}/module_meta/common-login/vmok-remote-entry.dcc1391a.js");
    let decoded2 = decode_path(&c, "", &resolved).expect("resolved sibling must recover");
    assert_eq!(
        decoded2,
        "https://www.tiktok.com/module_meta/common-login/vmok-remote-entry.dcc1391a.js"
    );

    // closed, remainder notwithstanding.
    let bad_key: [u8; 16] = core::array::from_fn(|i| i as u8 ^ 0xff);
    let bad = format!(
        "/j/{}/x.js",
        b64u_encode(&keyed_token(&bad_key, origin.as_bytes()))
    );
    assert!(decode_path(&c, "", &bad).is_none());
}

#[test]
fn keyed_token_roundtrip() {
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    let c = Codec::Keyed {
        prefix: "/j/".into(),
        key,
    };
    let dest = "https://example.com/path?q=1";
    let path = format!("/j/{}", b64u_encode(&keyed_token(&key, dest.as_bytes())));
    assert_eq!(
        path,
        "/j/AfhHzGwm0S7HzQm7oCo2BuN_M9rWothiobfdMNe-Tw2pTYP-gQpzwm3EC7Hy"
    );
    assert_eq!(decode_path(&c, "", &path).unwrap(), dest);
    assert!(!path.contains("example.com"));
    // Wrong key fails closed.
    let wrong = Codec::Keyed {
        prefix: "/j/".into(),
        key: core::array::from_fn(|i| (i * 7 + 3) as u8),
    };
    assert_eq!(decode_path(&wrong, "", &path), None);
    // Without the key a token fails closed, not legacy-decoded.
    let plain = Codec::Base64Url {
        prefix: "/j/".into(),
    };
    assert_eq!(decode_path(&plain, "", &path), None);
}

#[test]
fn keyed_token_long_dest_vector() {
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    let dest = format!("https://example.com/long/destination?q={}", "x".repeat(600));
    let path = format!("/j/{}", b64u_encode(&keyed_token(&key, dest.as_bytes())));
    assert_eq!(
        path,
        "/j/AS47tiqdnePs_GuktV3gabh1I7dgEuqPlNhBH2GbcqRVSbUAW5xQdtP-xoivMUG6t52dR9qQS9O_1DU52m5JAGevWIl1h2p82C3qjVN8DLdNdIANyUymea-ciGVtap50cm71MWS1rj6cP6lM33DONceehugrf61FZrkKk4xZ1AvEOM_HPp3mWvxoanyvBG60PHJfmvx7HG-PirksflE1r7EFl9vIpuuED7X57F-cjQgQmoBjmcQpOFL1KT6tEWV3SYKFwwKmu4UoG8D-b3kDL_SMR9Q2DQ8ViVAgULUxX-SZBnIfNTaFWJk2VZbh3KyoU41_4p_fjp71mNZ4phFRXfRLF9YihudeW7BDdIoECUkRyAdR4JssfOO_zcMQYjOE9XTbUiTL0Koc5SUYCO7XuyGUD_iwz7obIyh2W7eiF-nngmgISslYXaWqaJwquGg_g_1vrrJvcXiZgMP5IuJIzHNjmDD7-7-Bck5ECq4SPHJHtRvbNS4CLRdCuy_LMpGZfb6-Tzjx6HkHUeh4A8PZRyeJ9D9Tz-i7Y7atU0NF3s3Kd6bAlcCDR-TqbzQrl9wum7NYjC2_eRcSeGhuV8AaN4HoPhnTBeh9O7t7UmAGDaeL_swqj4NGdv8WjWznS9g6yfBSBZTxCZahs9snd0SHrZnSWSJI6jjADBb3ymamSBy5VLndWtTWolmJUn9DNFHIfu3utyVROmJsyTJ3YBaKqG94iIaNT9xyqvIhGKF0ODGMKIuA-Zfeoblzz7WAyHQHK2N0e5IMnovtIc19IfYyjxK4HhKrX_hGDmK3u-UFO8qbxz8EC_Sk613Ju_sOH9aurBB8L0a5sxM1NW0mpjfSbAsFypSkY_kE7FPIaAgWuEc"
    );
    let c = Codec::Keyed {
        prefix: "/j/".into(),
        key,
    };
    assert_eq!(decode_path(&c, "", &path).unwrap(), dest);
}

#[test]
fn keyed_codec_decodes_legacy_tails() {
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    let c = Codec::Keyed {
        prefix: "/j/".into(),
        key,
    };
    let dest = "https://example.com/x";
    let legacy = format!("/j/{}", b64u_encode(dest.as_bytes()));
    assert_eq!(decode_path(&c, "", &legacy).unwrap(), dest);
}

#[test]
fn siphash_reference_vectors() {
    let key: [u8; 16] = core::array::from_fn(|i| i as u8);
    assert_eq!(siphash24(&key, &[]), 0x726fdb47dd0e0e31);
    assert_eq!(siphash24(&key, &[0x00]), 0x74f839c593dc67fd);
    assert_eq!(siphash24(&key, &[0x00, 0x01]), 0x0d6c8009d9a94f5a);
}

#[test]
fn whatwg_normalization_strips_tabs_and_newlines() {
    let b = "https://example.com/a/b/c.html";
    assert_eq!(
        resolve("https://ex\nample.com/p", b),
        "https://example.com/p"
    );
    assert_eq!(
        resolve("https://ex\tample.com/p.png", b),
        "https://example.com/p.png"
    );
    assert_eq!(
        resolve(" https://example.com/x ", b),
        "https://example.com/x"
    );
    assert_eq!(
        resolve("\u{0}\u{1}https://example.com/y", b),
        "https://example.com/y"
    );
}
