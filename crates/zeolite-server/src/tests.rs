use super::*;
use sha2::Digest;

#[test]
fn b64url_roundtrip_and_rejects() {
    assert_eq!(
        b64url_decode("L2Rpci9sYW5kaW5nLmh0bWw").unwrap(),
        b"/dir/landing.html"
    );
    assert_eq!(b64url_decode("").unwrap(), b"");
    assert!(b64url_decode("a").is_none()); // dangling partial byte
    assert!(b64url_decode("a b").is_none());
    assert!(b64url_decode("a===").is_none());
}

#[test]
fn sensitive_paths_refused() {
    assert!(sensitive_path("/.git/config"));
    assert!(sensitive_path("/.env"));
    assert!(sensitive_path("/%2Eenv"));
    assert!(sensitive_path("/assets/Cargo.toml"));
    assert!(sensitive_path("/Cargo.lock"));
    assert!(sensitive_path("/target/debug/x"));
    assert!(!sensitive_path("/"));
    assert!(!sensitive_path("/index.html"));
    assert!(!sensitive_path("/sw.js"));
    assert!(!sensitive_path("/zlsw/app.js"));
}

#[test]
fn percent_decode_catches_encoded_dotfiles() {
    assert_eq!(percent_decode("/%2Eenv"), "/.env");
    assert_eq!(percent_decode("/a%2Fb"), "/a/b");
    assert_eq!(percent_decode("/plain"), "/plain");
}

#[test]
fn keyauth_identity_is_configurable() {
    use ed25519_dalek::{Signature, Signer, SigningKey};
    let sk = SigningKey::generate(&mut rand::rng());
    let vk = ed25519_dalek::VerifyingKey::from(&sk);
    let cfg = Config {
        key_user: "ada".into(),
        key_hex: Some(vk.as_bytes().iter().map(|b| format!("{b:02x}")).collect()),
        ..Default::default()
    };
    let sh = Shared::new(cfg);
    let ka = KeyAuth::new(true, vec![(sh.cfg.key_user.clone(), vk)]);
    let mut chal = ka.info_metadata();
    let challenge = chal.split_off(2); // [required][algorithms][challenge]
    let sig: Signature = sk.sign(&challenge);
    let mut h = sha2::Sha256::new();
    sha2::Digest::update(&mut h, vk.as_bytes());
    let key_hash = sha2::Digest::finalize(h);
    let payload_for = |user: &str| {
        let mut p = Vec::new();
        p.push(user.len() as u8);
        p.extend_from_slice(user.as_bytes());
        p.push(0b0000_0001); // ED25519
        p.extend_from_slice(&key_hash);
        p.extend_from_slice(&sig.to_bytes());
        p
    };
    assert!(matches!(
        check_auth(
            &sh,
            Some(&ka),
            &[(ExtensionId::KeyAuth, payload_for("ada"))]
        ),
        AuthState::Ok
    ));
    // The old hard-coded identity no longer satisfies the policy.
    assert!(matches!(
        check_auth(
            &sh,
            Some(&ka),
            &[(ExtensionId::KeyAuth, payload_for("user"))]
        ),
        AuthState::Reject(CloseReason::AuthBadSignature)
    ));
}

#[test]
fn hex_decode_basics() {
    assert_eq!(hex_decode("00ff").unwrap(), vec![0u8, 255u8]);
    assert_eq!(hex_decode("0f").unwrap(), vec![15u8]);
    assert!(hex_decode("f").is_none()); // odd length
    assert!(hex_decode("zz").is_none());

    // old str-sliced version panicked on a split UTF-8 sequence.
    assert!(hex_decode("££").is_none());
    assert!(hex_decode("🦀").is_none());
}

#[test]
fn keyauth_flow_end_to_end() {
    use ed25519_dalek::{Signature, Signer, SigningKey};
    let sk = SigningKey::generate(&mut rand::rng());
    let vk = ed25519_dalek::VerifyingKey::from(&sk);
    // Verifying key as hex, exactly as ZL_WISP_ED25519_HEX expects.
    let cfg = Config {
        key_hex: Some(vk.as_bytes().iter().map(|b| format!("{:02x}", b)).collect()),
        ..Default::default()
    };
    let sh = Shared::new(cfg);
    // Missing key-auth extension: AuthRequired.
    match check_auth(&sh, None, &[]) {
        AuthState::Reject(CloseReason::AuthRequired) => {}
        other => panic!("expected AuthRequired, got {other:?}"),
    }
    // Build the same KeyAuth the session would (fresh challenge).
    let ka = KeyAuth::new(true, vec![("user".into(), vk)]);
    // Client signs the challenge from the INFO metadata.
    let mut chal = ka.info_metadata();
    let challenge = chal.split_off(2); // [required][algorithms][challenge]
    let sig: Signature = sk.sign(&challenge);
    let mut payload = Vec::new();
    payload.push(4); // "user".len()
    payload.extend_from_slice(b"user");
    payload.push(0b0000_0001); // ED25519
    let mut h = sha2::Sha256::new();
    sha2::Digest::update(&mut h, vk.as_bytes());
    payload.extend_from_slice(&sha2::Digest::finalize(h));
    payload.extend_from_slice(&sig.to_bytes());
    assert!(matches!(
        check_auth(&sh, Some(&ka), &[(ExtensionId::KeyAuth, payload.clone())]),
        AuthState::Ok
    ));
    // Tampered signature: AuthBadSignature.
    let mut bad = payload;
    let last = bad.len() - 1;
    bad[last] ^= 0xFF;
    match check_auth(&sh, Some(&ka), &[(ExtensionId::KeyAuth, bad)]) {
        AuthState::Reject(CloseReason::AuthBadSignature) => {}
        other => panic!("expected AuthBadSignature, got {other:?}"),
    }
}

#[test]
fn connect_failure_reasons() {
    assert_eq!(ConnectFailure::Blocked.reason(), CloseReason::Blocked);
    assert_eq!(ConnectFailure::Dns.reason(), CloseReason::UnreachableHost);
    assert_eq!(
        ConnectFailure::DnsNotFound.reason(),
        CloseReason::UnreachableHost
    );
    assert_eq!(
        ConnectFailure::Timeout.reason(),
        CloseReason::ConnectTimedOut
    );
    assert_eq!(
        ConnectFailure::Refused.reason(),
        CloseReason::ConnectionRefused
    );
    assert_eq!(ConnectFailure::Network.reason(), CloseReason::NetworkError);
}

#[tokio::test]
async fn connect_races_past_a_dead_first_address() {
    use socket2::{Domain, Socket, Type};

    let dead = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
    dead.bind(
        &"127.0.0.1:0"
            .parse::<std::net::SocketAddr>()
            .unwrap()
            .into(),
    )
    .unwrap();
    dead.listen(1).unwrap();
    let dead_addr = dead.local_addr().unwrap().as_socket().unwrap();
    let _fills_queue = std::net::TcpStream::connect(dead_addr).unwrap();
    let good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let good_port = good.local_addr().unwrap().port();
    let accept_one = tokio::spawn(async move {
        let _ = good.accept().await;
    });
    crate::dns::set_test_lookup(Some(vec![(
        "deadfirst.example.org",
        vec![dead_addr, SocketAddr::new([127, 0, 0, 1].into(), good_port)],
    )]));
    let dest = policy::DestinationPolicy {
        block_local_names: false,
        block_private_ips: false,
    };
    let t0 = Instant::now();
    let res = connect_validated(
        &dest,
        "deadfirst.example.org",
        good_port,
        Duration::from_secs(3),
    )
    .await;
    let elapsed = t0.elapsed();
    crate::dns::remove_test_lookup("deadfirst.example.org");
    accept_one.abort();
    assert!(
        res.is_ok(),
        "race must reach the good address, took {elapsed:?}"
    );

    // (~250ms); the sequential behavior was a full 3s Timeout.
    assert!(
        elapsed < Duration::from_millis(1500),
        "dead first address starved the good one: {elapsed:?}"
    );
}

#[tokio::test]
async fn connect_race_good_first_is_immediate() {
    use socket2::{Domain, Socket, Type};
    // control: good address first; the first hop answers directly
    let dead = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
    dead.bind(
        &"127.0.0.1:0"
            .parse::<std::net::SocketAddr>()
            .unwrap()
            .into(),
    )
    .unwrap();
    dead.listen(1).unwrap();
    let dead_addr = dead.local_addr().unwrap().as_socket().unwrap();
    let _fills_queue = std::net::TcpStream::connect(dead_addr).unwrap();
    let good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let good_port = good.local_addr().unwrap().port();
    let accept_one = tokio::spawn(async move {
        let _ = good.accept().await;
    });
    crate::dns::set_test_lookup(Some(vec![(
        "goodfirst.example.org",
        vec![SocketAddr::new([127, 0, 0, 1].into(), good_port), dead_addr],
    )]));
    let dest = policy::DestinationPolicy {
        block_local_names: false,
        block_private_ips: false,
    };
    let t0 = Instant::now();
    let res = connect_validated(
        &dest,
        "goodfirst.example.org",
        good_port,
        Duration::from_secs(3),
    )
    .await;
    let elapsed = t0.elapsed();
    crate::dns::remove_test_lookup("goodfirst.example.org");
    accept_one.abort();
    assert!(res.is_ok(), "good first address must win: {elapsed:?}");
    assert!(
        elapsed < Duration::from_millis(500),
        "good-first race should be near-immediate: {elapsed:?}"
    );
}

#[test]
fn window_grant_take() {
    let w = Window::default();
    assert_eq!(w.get(), 0);
    assert!(!w.take());
    w.grant(2);
    assert!(w.take());
    assert!(w.take());
    assert!(!w.take());
    w.grant(5);
    assert_eq!(w.get(), 5);
}

#[test]
fn auth_verdicts() {
    let mut cfg = Config::default();
    assert!(!auth_required_for(&cfg));
    cfg.password = Some(("ada".into(), "hunter2".into()));
    assert!(auth_required_for(&cfg));
    let sh = Shared::new(cfg);
    // No password extension declared: required.
    match check_auth(&sh, None, &[]) {
        AuthState::Reject(CloseReason::AuthRequired) => {}
        other => panic!("expected AuthRequired, got {other:?}"),
    }
    // Wrong credentials: bad credentials.
    let bad = wisp_core::extension::password_auth_client("ada", "wrong").unwrap();
    match check_auth(&sh, None, &[(ExtensionId::PasswordAuth, bad)]) {
        AuthState::Reject(CloseReason::AuthBadCredentials) => {}
        other => panic!("expected AuthBadCredentials, got {other:?}"),
    }
    // Right credentials: ok.
    let good = wisp_core::extension::password_auth_client("ada", "hunter2").unwrap();
    assert!(matches!(
        check_auth(&sh, None, &[(ExtensionId::PasswordAuth, good)]),
        AuthState::Ok
    ));
}

fn auth_required_for(cfg: &Config) -> bool {
    cfg.password.is_some() || cfg.key_hex.is_some()
}

#[test]
fn config_clamps_bad_values() {
    assert_eq!(env_num("ZL_TEST_NOPE", 5usize, 2), 5);
    assert_eq!(env_num::<usize>("ZL_TEST_X", 5, 2), 5);
    assert_eq!(env_secs("ZL_TEST_NOPE", 7).as_secs(), 7);
}

#[tokio::test]
async fn tcp_relay_roundtrip_with_window() {
    // local echo server; the relay loop runs directly
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let echo = tokio::spawn(async move {
        if let Ok((mut s, _)) = lst.accept().await {
            let (mut r, mut w) = s.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let window = Arc::new(Window::default());
    window.grant(8);
    let last_active = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let stream_id = 7u32;
    let w = window.clone();
    let la = last_active.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(
            rd,
            wr,
            input_rx,
            &ws_tx,
            stream_id,
            &w,
            &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
            true,
            &la,
        )
        .await;
    });

    // Outbound data through the input channel.
    input_tx.send(b"hello".to_vec().into()).await.unwrap();

    let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
        .await
        .expect("timeout waiting for echo")
        .expect("ws channel closed");
    let bin = match msg {
        Message::Binary(b) => b,
        other => panic!("expected binary, got {other:?}"),
    };
    let mut buf = BytesMut::from(&bin[..]);
    let frame = Frame::decode(&mut buf).unwrap().unwrap();
    match frame.parse_packet().unwrap() {
        Packet::Data {
            stream_id: sid,
            payload,
        } => {
            assert_eq!(sid, 7);
            assert_eq!(payload.as_ref(), b"hello");
        }
        other => panic!("expected DATA, got {other:?}"),
    }
    // Window was spent.
    assert_eq!(window.get(), 7);
    relay.abort();
    echo.abort();
}

#[tokio::test]
async fn tcp_relay_starved_window_keeps_draining_input() {
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let echo = tokio::spawn(async move {
        if let Ok((mut s, _)) = lst.accept().await {
            let (mut r, mut w) = s.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let window = Arc::new(Window::default());
    // Deliberately starved: no initial grant.
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let stream_id = 9u32;
    let w = window.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(
            rd,
            wr,
            input_rx,
            &ws_tx,
            stream_id,
            &w,
            &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
            true,
            &la,
        )
        .await;
    });

    for i in 0..10u8 {
        tokio::time::timeout(Duration::from_secs(5), input_tx.send((vec![i; 64]).into()))
            .await
            .expect("input send wedged: starved relay not draining")
            .unwrap();
    }

    window.grant(1000);
    let mut got = 0usize;
    while got < 10 * 64 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for echo after grant")
            .expect("ws channel closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Data {
                stream_id: sid,
                payload,
            } => {
                assert_eq!(sid, 9);
                got += payload.len();
            }
            other => panic!("expected DATA, got {other:?}"),
        }
    }
    assert_eq!(got, 640);
    relay.abort();
    echo.abort();
}

#[tokio::test]
async fn failed_connect_closes_without_continue_and_is_reaped() {
    // max_streams_per_conn.
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let mut sess = Session {
        shared: Shared::new(Config::default()),
        ws_tx,
        streams: std::collections::HashMap::new(),
        next_sweep: Instant::now(),
    };

    // connect failures, both must Close without CONTINUE.
    spawn_tcp_relay(&mut sess, 7, 61999, "127.0.0.1".into(), true).await;
    let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
        .await
        .expect("timeout waiting for Close")
        .expect("ws channel closed");
    let bin = match msg {
        Message::Binary(b) => b,
        other => panic!("expected binary, got {other:?}"),
    };
    let mut buf = BytesMut::from(&bin[..]);
    let frame = Frame::decode(&mut buf).unwrap().unwrap();
    match frame.parse_packet().unwrap() {
        Packet::Close { stream_id, reason } => {
            assert_eq!(stream_id, 7);
            assert!(
                matches!(
                    reason,
                    CloseReason::Blocked | CloseReason::ConnectionRefused
                ),
                "unexpected close reason {reason:?}"
            );
        }
        Packet::Continue { .. } => panic!("CONTINUE granted for a failed connect"),
        other => panic!("expected Close, got {other:?}"),
    }

    // failed-connect slots must not count toward the stream cap
    let mut finished = false;
    for _ in 0..200 {
        finished = sess
            .streams
            .get(&7)
            .map(|e| e.task.is_finished())
            .unwrap_or(false);
        if finished {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(finished, "relay task must finish after a failed connect");
    sess.reap_finished();
    assert!(
        sess.streams.is_empty(),
        "finished relay entry must be reaped"
    );
}

#[test]
fn reserve_slot_caps_global_and_per_ip() {
    let cfg = Config {
        max_connections: 2,
        ..Default::default()
    };
    let sh = Shared::new(cfg);
    let a: std::net::IpAddr = "1.2.3.4".parse().unwrap();
    assert!(reserve_slot(&sh, &a));
    assert!(reserve_slot(&sh, &a));
    assert!(!reserve_slot(&sh, &a), "global cap overshot");
    assert_eq!(sh.active.load(Ordering::SeqCst), 2);

    let cfg = Config {
        max_connections: 10,
        max_connections_per_ip: 1,
        ..Default::default()
    };
    let sh = Shared::new(cfg);
    let a: std::net::IpAddr = "1.2.3.4".parse().unwrap();
    let b: std::net::IpAddr = "5.6.7.8".parse().unwrap();
    assert!(reserve_slot(&sh, &a));
    assert!(!reserve_slot(&sh, &a), "per-IP cap overshot");
    assert!(reserve_slot(&sh, &b));
    assert_eq!(sh.active.load(Ordering::SeqCst), 2);
}

#[test]
fn auth_penalty_threshold_and_clear() {
    let sh = Shared::new(Config::default());
    let ip: std::net::IpAddr = "1.2.3.4".parse().unwrap();
    for _ in 0..AUTH_FAIL_THRESHOLD - 1 {
        sh.auth_fail(&ip);
    }
    assert!(!sh.auth_refused(&ip), "below threshold: not boxed");
    sh.auth_fail(&ip);
    assert!(sh.auth_refused(&ip), "at threshold: boxed");
    sh.auth_ok(&ip);
    assert!(!sh.auth_refused(&ip), "success clears the box");
}

#[test]
fn stream_budget_charge_discharge_settle() {
    let conn = Arc::new(AtomicU64::new(0));
    let b = StreamBudget::new(conn.clone());
    assert!(b.charge(2048));
    assert_eq!(b.queued.load(Ordering::Relaxed), 2048);
    assert_eq!(conn.load(Ordering::Relaxed), 2048);
    b.discharge(1024);
    assert_eq!(b.queued.load(Ordering::Relaxed), 1024);
    assert_eq!(conn.load(Ordering::Relaxed), 1024);
    b.settle();
    assert_eq!(b.queued.load(Ordering::Relaxed), 0);
    assert_eq!(conn.load(Ordering::Relaxed), 0);
    assert!(b.charge(STREAM_QUEUE_BYTES as usize));
    assert!(!b.charge(1), "per-stream cap must refuse");
    assert_eq!(b.queued.load(Ordering::Relaxed), STREAM_QUEUE_BYTES);
    b.settle();
    assert_eq!(conn.load(Ordering::Relaxed), 0);
}

#[test]
fn budget_never_wraps_on_double_discharge() {
    let conn = Arc::new(AtomicU64::new(0));
    let b = StreamBudget::new(conn.clone());
    assert!(b.charge(100));
    b.settle();
    // The stray discharge after settle is the race window.
    b.discharge(100);
    assert_eq!(b.queued.load(Ordering::Relaxed), 0);
    assert_eq!(conn.load(Ordering::Relaxed), 0);
    assert!(b.charge(64), "budget must still be usable after the race");
    b.settle();
    assert_eq!(conn.load(Ordering::Relaxed), 0);
}

#[test]
fn stream_slot_cap_reserves_and_releases() {
    let sh = Shared::new(Config::default());
    for _ in 0..MAX_OPEN_STREAMS {
        assert!(sh.reserve_stream_slot());
    }
    assert!(
        !sh.reserve_stream_slot(),
        "server-wide stream cap must refuse"
    );
    sh.release_stream_slot();
    assert!(sh.reserve_stream_slot());
    // Clamp: releases beyond the live count must not wrap.
    for _ in 0..3 {
        sh.release_stream_slot();
    }
    assert_eq!(sh.live_streams.load(Ordering::SeqCst), MAX_OPEN_STREAMS - 3);
}

#[test]
fn grant_due_at_half_window() {
    let b = StreamBudget::new(Arc::new(AtomicU64::new(0)));
    assert!(!b.grant_due());
    for _ in 0..(wisp_core::handshake::INITIAL_BUFFER_SIZE / 2 - 1) {
        b.discharge(1);
    }
    assert!(!b.grant_due());
    b.discharge(1);
    assert!(b.grant_due());
    assert!(!b.grant_due());
}

#[tokio::test]
async fn tcp_relay_replenishes_client_window() {
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let echo = tokio::spawn(async move {
        if let Ok((mut s, _)) = lst.accept().await {
            let (mut r, mut w) = s.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
    let window = Arc::new(Window::default());
    window.grant(wisp_core::handshake::INITIAL_BUFFER_SIZE);
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(1024);
    let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
    let stream_id = 5u32;
    let w = window.clone();
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, true, &la).await;
    });
    for i in 0..200u8 {
        input_tx.send((vec![i; 64]).into()).await.unwrap();
    }
    let mut continues = 0usize;
    let mut frames = 0usize;
    while frames < 200 && continues < 2 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for relay output")
            .expect("ws channel closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Continue {
                stream_id,
                buffer_remaining,
            } => {
                assert_eq!(stream_id, 5);
                assert_eq!(buffer_remaining, wisp_core::handshake::INITIAL_BUFFER_SIZE);
                continues += 1;
            }
            Packet::Data { stream_id, payload } => {
                assert_eq!(stream_id, 5);
                frames += payload.len() / 64;
            }
            other => panic!("unexpected packet {other:?}"),
        }
    }
    assert!(
        continues >= 2,
        "sustained upload never earned a window replenish ({continues} grants)"
    );
    relay.abort();
    echo.abort();
}

#[tokio::test]
async fn tcp_relay_replenishes_client_window_v1() {
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let echo = tokio::spawn(async move {
        if let Ok((mut s, _)) = lst.accept().await {
            let (mut r, mut w) = s.split();
            let _ = tokio::io::copy(&mut r, &mut w).await;
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
    let window = Arc::new(Window::default());
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(1024);
    let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
    let stream_id = 6u32;
    let w = window.clone();
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, false, &la).await;
    });
    for i in 0..200u8 {
        input_tx.send((vec![i; 64]).into()).await.unwrap();
    }
    let mut continues = 0usize;
    let mut frames = 0usize;
    while frames < 200 && continues < 2 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for relay output")
            .expect("ws channel closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Continue {
                stream_id,
                buffer_remaining,
            } => {
                assert_eq!(stream_id, 6);
                assert_eq!(buffer_remaining, wisp_core::handshake::INITIAL_BUFFER_SIZE);
                continues += 1;
            }
            Packet::Data { stream_id, payload } => {
                assert_eq!(stream_id, 6);
                frames += payload.len() / 64;
            }
            other => panic!("unexpected packet {other:?}"),
        }
    }
    assert!(
        continues >= 2,
        "v1 sustained upload never earned a window replenish ({continues} grants)"
    );
    relay.abort();
    echo.abort();
}

#[tokio::test]
async fn wedged_upstream_write_times_out_and_closes() {
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let sink = tokio::spawn(async move {
        if let Ok((s, _)) = lst.accept().await {
            // Hold the socket open and never read.
            tokio::time::sleep(Duration::from_secs(60)).await;
            drop(s);
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(64);
    let window = Arc::new(Window::default());
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(1024);
    let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
    let stream_id = 3u32;
    let w = window.clone();
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, false, &la).await;
    });

    // fill and one write stalls into the bounded timeout.
    for _ in 0..128u32 {
        let _ = input_tx.try_send((vec![0u8; 64 * 1024]).into());
    }
    let mut closed = false;
    for _ in 0..40 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for Close")
            .expect("ws channel closed without Close");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        if let Packet::Close { stream_id, .. } = frame.parse_packet().unwrap() {
            assert_eq!(stream_id, 3);
            closed = true;
            break;
        }
    }
    assert!(closed, "wedged upstream write never closed the stream");
    relay.abort();
    sink.abort();
}

#[test]
fn handshake_timeout_default_and_kdl() {
    assert_eq!(Config::default().handshake_timeout, Duration::from_secs(10));
    let cfg = Config::from_kdl("handshake_timeout 25").unwrap();
    assert_eq!(cfg.handshake_timeout, Duration::from_secs(25));
}

#[tokio::test]
async fn udp_relay_datagram_boundaries() {
    // Local UDP echo.
    let echo = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let eaddr = echo.local_addr().unwrap();
    let echo_task = tokio::spawn(async move {
        let mut buf = vec![0u8; 4096];
        loop {
            let (n, from) = match echo.recv_from(&mut buf).await {
                Ok(x) => x,
                Err(_) => break,
            };
            if echo.send_to(&buf[..n], from).await.is_err() {
                break;
            }
        }
    });
    let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    sock.connect(eaddr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let stream_id = 3u32;
    let bytes_ctr = Arc::new(AtomicU64::new(0));
    let pkt_ctr = Arc::new(AtomicU64::new(0));
    let la = Arc::new(AtomicU64::new(now_ms()));
    let bc = bytes_ctr.clone();
    let pc = pkt_ctr.clone();
    let relay = tokio::spawn(async move {
        // in udp_relay_loop and must stay under test.
        udp_relay_loop(
            sock,
            ws_tx,
            input_rx,
            stream_id,
            bc,
            pc,
            &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
            la,
            4096,
            16 * 1024 * 1024,
            50_000,
        )
        .await
    });

    input_tx.send(Vec::new().into()).await.unwrap();
    input_tx.send((vec![1, 2, 3]).into()).await.unwrap();
    input_tx.send((vec![4]).into()).await.unwrap();
    let mut got: Vec<Vec<u8>> = Vec::new();
    for _ in 0..3 {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout")
            .expect("closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Data { payload, .. } => got.push(payload.to_vec()),
            other => panic!("expected DATA, got {other:?}"),
        }
    }
    assert_eq!(got, vec![Vec::new(), vec![1, 2, 3], vec![4]]);
    // bidirectional counter: 3 upstream + 3 echo datagrams
    assert_eq!(pkt_ctr.load(Ordering::Relaxed), 6);
    relay.abort();
    echo_task.abort();
}

#[tokio::test]
async fn udp_relay_survives_econnrefused() {
    // A loopback port that is closed right now.
    let probe = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let closed = probe.local_addr().unwrap();
    drop(probe);
    let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    sock.connect(closed).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let relay = tokio::spawn(async move {
        udp_relay_loop(
            sock,
            ws_tx,
            input_rx,
            7,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
            Arc::new(AtomicU64::new(now_ms())),
            4096,
            16 * 1024 * 1024,
            50_000,
        )
        .await
    });

    input_tx.send((vec![1, 2, 3]).into()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !relay.is_finished(),
        "ECONNREFUSED must be datagram loss, not stream death"
    );
    assert!(ws_rx.try_recv().is_err(), "nothing was echoed");
    relay.abort();
}

#[tokio::test]
async fn udp_relay_releases_budget_on_econnrefused() {
    // dropped datagrams must not hold queue budget until Throttled
    let probe = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let closed = probe.local_addr().unwrap();
    drop(probe);
    let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    sock.connect(closed).await.unwrap();
    let (ws_tx, _ws_rx) = mpsc::channel::<Message>(16);
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let conn = Arc::new(AtomicU64::new(0));
    let budget = Arc::new(StreamBudget::new(conn.clone()));
    for _ in 0..4 {
        assert!(budget.charge(3));
    }
    assert_eq!(budget.queued.load(Ordering::Relaxed), 12);
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        udp_relay_loop(
            sock,
            ws_tx,
            input_rx,
            7,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            &b,
            Arc::new(AtomicU64::new(now_ms())),
            4096,
            16 * 1024 * 1024,
            50_000,
        )
        .await
    });
    for _ in 0..4 {
        input_tx.send((vec![1, 2, 3]).into()).await.unwrap();
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        budget.queued.load(Ordering::Relaxed),
        0,
        "ECONNREFUSED leaked stream budget"
    );
    assert_eq!(
        conn.load(Ordering::Relaxed),
        0,
        "ECONNREFUSED leaked server budget"
    );
    relay.abort();
}

#[tokio::test]
async fn udp_relay_enforces_budget_in_recv_arm() {
    // Echoes every datagram twice.
    let echo = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let eaddr = echo.local_addr().unwrap();
    let echo_task = tokio::spawn(async move {
        let mut buf = vec![0u8; 4096];
        loop {
            let (n, from) = match echo.recv_from(&mut buf).await {
                Ok(x) => x,
                Err(_) => break,
            };
            if echo.send_to(&buf[..n], from).await.is_err() {
                break;
            }
            if echo.send_to(&buf[..n], from).await.is_err() {
                break;
            }
        }
    });
    let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    sock.connect(eaddr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let relay = tokio::spawn(async move {
        udp_relay_loop(
            sock,
            ws_tx,
            input_rx,
            9,
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
            Arc::new(AtomicU64::new(now_ms())),
            4096,
            16 * 1024 * 1024,
            2, // 1 outbound + 1 inbound datagram, then over budget
        )
        .await
    });
    input_tx.send((vec![7]).into()).await.unwrap();
    let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
        .await
        .expect("timeout")
        .expect("closed");
    let bin = match msg {
        Message::Binary(b) => b,
        other => panic!("expected binary, got {other:?}"),
    };
    let mut buf = BytesMut::from(&bin[..]);
    let frame = Frame::decode(&mut buf).unwrap().unwrap();
    match frame.parse_packet().unwrap() {
        Packet::Data { payload, .. } => assert_eq!(payload, vec![7]),
        other => panic!("expected DATA, got {other:?}"),
    }

    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        ws_rx.try_recv().is_err(),
        "over-budget datagram must be dropped, not relayed"
    );
    assert!(
        relay.is_finished(),
        "over-budget stream terminates cleanly instead of spinning"
    );
    relay.abort();
    echo_task.abort();
}

#[tokio::test]
async fn engine_route_bypass_serves_notice() {
    let addr = serve_app(Config::default()).await;
    async fn get_path(addr: SocketAddr, path: &str) -> String {
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).await.unwrap();
        String::from_utf8_lossy(&buf).into_owned()
    }
    for path in [
        "/j/sometoken",
        "/__zl_nav__/eHl6",
        "/__zl_navh__/tok/p",
        "/__zl_prel__/tail",
    ] {
        let text = get_path(addr, path).await;
        let head = text.lines().next().unwrap_or_default().to_string();
        assert!(head.contains("404"), "{path}: {head}");
        assert!(
            text.contains("Zeolite engine route"),
            "{path}: notice body missing"
        );
    }
    let text = get_path(addr, "/definitely-not-a-file").await;
    let head = text.lines().next().unwrap_or_default().to_string();
    assert!(head.contains("404"), "{head}");
    assert!(
        !text.contains("Zeolite engine route"),
        "a static miss must keep its bare 404"
    );
}

async fn serve_app(cfg: Config) -> SocketAddr {
    let shared = Shared::new(cfg);
    let app = build_app(shared);
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(lst, app.into_make_service_with_connect_info::<SocketAddr>())
            .await
            .unwrap();
    });
    addr
}

fn upgrade_request(addr: &SocketAddr, origin: Option<&str>, protocol: bool) -> Vec<u8> {
    let mut req = format!(
        "GET /menura/ HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n",
        addr
    );
    if protocol {
        req.push_str("Sec-WebSocket-Protocol: wisp\r\n");
    }
    if let Some(o) = origin {
        req.push_str(&format!("Origin: {o}\r\n"));
    }
    req.push_str("\r\n");
    req.into_bytes()
}

async fn http_upgrade(
    addr: &SocketAddr,
    origin: Option<&str>,
    protocol: bool,
) -> (String, tokio::net::TcpStream) {
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(&upgrade_request(addr, origin, protocol))
        .await
        .unwrap();

    // a data packet may follow the 101 immediately
    let mut buf = Vec::new();
    let mut one = [0u8; 1];
    while s.read_exact(&mut one).await.is_ok() {
        buf.push(one[0]);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    (String::from_utf8_lossy(&buf).into_owned(), s)
}

async fn ws_send(s: &mut tokio::net::TcpStream, payload: &[u8]) {
    assert!(
        payload.len() <= 125,
        "test helper handles short frames only"
    );
    let mask = [0x37u8, 0xfa, 0x21, 0x3d];
    let mut frame = vec![0x82u8, 0x80 | payload.len() as u8];
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    s.write_all(&frame).await.unwrap();
}

async fn ws_recv(s: &mut tokio::net::TcpStream) -> Option<Vec<u8>> {
    let mut hdr = [0u8; 2];
    s.read_exact(&mut hdr).await.ok()?;
    let opcode = hdr[0] & 0x0f;
    let len = hdr[1] & 0x7f;
    if opcode != 0x02 {
        return None;
    }
    let plen = match len {
        126 => {
            let mut ext = [0u8; 2];
            s.read_exact(&mut ext).await.ok()?;
            u16::from_be_bytes(ext) as usize
        }
        127 => {
            let mut ext = [0u8; 8];
            s.read_exact(&mut ext).await.ok()?;
            usize::try_from(u64::from_be_bytes(ext)).ok()?
        }
        n => n as usize,
    };
    let mut payload = vec![0u8; plen];
    s.read_exact(&mut payload).await.ok()?;
    Some(payload)
}

fn encode_pkt(pkt: &Packet) -> Vec<u8> {
    let frame = encode_packet(pkt).expect("connect hostname exceeds the u8 length prefix");
    let mut buf = BytesMut::new();
    frame.encode_into(&mut buf);
    buf.to_vec()
}

fn decode_pkt(payload: &[u8]) -> Packet {
    let mut buf = BytesMut::from(payload);
    let frame = Frame::decode(&mut buf).unwrap().unwrap();
    frame.parse_packet().unwrap()
}

async fn recv_pkt(s: &mut tokio::net::TcpStream) -> Packet {
    let payload = tokio::time::timeout(Duration::from_secs(5), ws_recv(s))
        .await
        .expect("timeout waiting for a wisp packet")
        .expect("socket closed waiting for a wisp packet");
    decode_pkt(&payload)
}

fn auth_cfg() -> Config {
    Config {
        password: Some(("ada".into(), "hunter2".into())),
        ..Default::default()
    }
}

#[tokio::test]
async fn auth_continue_first_bypass_is_closed() {
    let addr = serve_app(auth_cfg()).await;
    let (head, mut sock) = http_upgrade(&addr, None, true).await;
    assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Continue {
            stream_id: 0,
            buffer_remaining: 16,
        }),
    )
    .await;
    match recv_pkt(&mut sock).await {
        Packet::Close { stream_id, reason } => {
            assert_eq!(stream_id, 0);
            assert_eq!(reason, CloseReason::AuthRequired);
        }
        other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
    }
}

#[tokio::test]
async fn auth_info_without_extension_rejected() {
    let addr = serve_app(auth_cfg()).await;
    let (head, mut sock) = http_upgrade(&addr, None, true).await;
    assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Info {
            stream_id: 0,
            major: 2,
            minor: 1,
            extensions: vec![],
        }),
    )
    .await;
    match recv_pkt(&mut sock).await {
        Packet::Close { stream_id, reason } => {
            assert_eq!(stream_id, 0);
            assert_eq!(reason, CloseReason::AuthRequired);
        }
        other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
    }
}

#[tokio::test]
async fn auth_v1_rejected_when_configured() {
    // authenticate; the rejection follows the opening packet.
    let addr = serve_app(auth_cfg()).await;
    let (head, mut sock) = http_upgrade(&addr, None, false).await;
    assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
    match recv_pkt(&mut sock).await {
        Packet::Close { stream_id, reason } => {
            assert_eq!(stream_id, 0);
            assert_eq!(reason, CloseReason::AuthRequired);
        }
        other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
    }
}

#[tokio::test]
async fn auth_valid_password_session_opens_streams() {
    let addr = serve_app(auth_cfg()).await;
    let (head, mut sock) = http_upgrade(&addr, None, true).await;
    assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
    let payload = wisp_core::extension::password_auth_client("ada", "hunter2").unwrap();
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Info {
            stream_id: 0,
            major: 2,
            minor: 1,
            extensions: vec![(ExtensionId::PasswordAuth as u8, payload)],
        }),
    )
    .await;
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Continue {
            stream_id: 0,
            buffer_remaining: 16,
        }),
    )
    .await;
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Connect {
            stream_id: 1,
            kind: StreamKind::Tcp,
            port: 61999,
            hostname: "127.0.0.1".into(),
        }),
    )
    .await;
    match recv_pkt(&mut sock).await {
        Packet::Close { stream_id, reason } => {
            assert_eq!(stream_id, 1);
            assert!(
                matches!(
                    reason,
                    CloseReason::Blocked | CloseReason::ConnectionRefused
                ),
                "unexpected close reason {reason:?}"
            );
        }
        other => panic!("expected CLOSE(1, Blocked|Refused), got {other:?}"),
    }
}

async fn open_v2(addr: &SocketAddr) -> tokio::net::TcpStream {
    let (head, mut sock) = http_upgrade(addr, None, true).await;
    assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Info {
            stream_id: 0,
            major: 2,
            minor: 1,
            extensions: vec![],
        }),
    )
    .await;
    assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
    sock
}

#[tokio::test]
async fn invalid_connect_is_answered_with_a_close() {
    let addr = serve_app(Config::default()).await;
    let mut sock = open_v2(&addr).await;
    ws_send(
        &mut sock,
        &encode_pkt(&Packet::Connect {
            stream_id: 7,
            kind: StreamKind::Tcp,
            port: 0,
            hostname: "example.com".into(),
        }),
    )
    .await;
    match tokio::time::timeout(Duration::from_secs(2), ws_recv(&mut sock)).await {
        Ok(Some(p)) => match decode_pkt(&p) {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 7);
                assert_eq!(reason, CloseReason::InvalidInfo);
            }
            other => panic!("expected CLOSE(7, InvalidInfo), got {other:?}"),
        },
        other => panic!("the client heard nothing about a refused CONNECT: {other:?}"),
    }
}

#[tokio::test]
async fn cross_site_wisp_origin_refused() {
    let addr = serve_app(Config::default()).await;
    // A browser origin from another site: refused.
    let (head, _s) = http_upgrade(&addr, Some("https://evil.example"), true).await;
    assert!(
        head.starts_with("HTTP/1.1 403"),
        "expected 403, got: {head}"
    );
    // Same-origin: allowed.
    let origin = format!("http://{addr}");
    let (head, _s) = http_upgrade(&addr, Some(&origin), true).await;
    assert!(
        head.starts_with("HTTP/1.1 101"),
        "same-origin refused: {head}"
    );
    // No Origin header (non-browser client): allowed.
    let (head, _s) = http_upgrade(&addr, None, true).await;
    assert!(
        head.starts_with("HTTP/1.1 101"),
        "origin-less refused: {head}"
    );
    // Explicitly allowlisted cross-origin: allowed, others refused.
    let addr2 = serve_app(Config {
        allowed_origins: vec!["https://partner.example".into()],
        ..Default::default()
    })
    .await;
    let (head, _s) = http_upgrade(&addr2, Some("https://partner.example"), true).await;
    assert!(
        head.starts_with("HTTP/1.1 101"),
        "allowlisted origin refused: {head}"
    );
    let (head, _s) = http_upgrade(&addr2, Some("https://evil.example"), true).await;
    assert!(
        head.starts_with("HTTP/1.1 403"),
        "expected 403, got: {head}"
    );
}

#[tokio::test]
async fn static_responses_carry_security_headers() {
    let addr = serve_app(Config {
        frame_ancestors: Some("https://host.example".into()),
        ..Default::default()
    })
    .await;
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    let req = format!("GET /no-such-file HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = match s.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf).into_owned().to_lowercase();
    assert!(
        head.contains("x-content-type-options: nosniff"),
        "nosniff missing: {head}"
    );
    assert!(
        head.contains("content-security-policy: frame-ancestors https://host.example"),
        "frame-ancestors missing: {head}"
    );
}

#[tokio::test]
async fn worker_static_response_has_scope_and_revalidation_headers() {
    let addr = serve_app(Config::default()).await;
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    let req = format!("HEAD /sw.js HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = match s.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf).into_owned().to_lowercase();
    assert!(
        head.contains("service-worker-allowed: /"),
        "worker root-scope header missing: {head}"
    );
    assert!(
        head.contains("cache-control: no-cache"),
        "worker revalidation policy missing: {head}"
    );
    assert!(
        head.contains("x-content-type-options: nosniff"),
        "worker nosniff missing: {head}"
    );
}

#[test]
fn auth_config_fails_closed() {
    assert!(auth_config(Some("ada".into()), None, None).is_err());
    assert!(auth_config(None, Some("hunter2".into()), None).is_err());

    assert!(auth_config(None, None, Some("zz".into())).is_err());
    assert!(auth_config(None, None, Some("g".repeat(64))).is_err());

    // error too: from_bytes must run at startup.
    let mut bad = [0xffu8; 32];
    while ed25519_dalek::VerifyingKey::from_bytes(&bad).is_ok() {
        bad[0] = bad[0].wrapping_add(1);
    }
    let bad_hex: String = bad.iter().map(|b| format!("{b:02x}")).collect();
    assert!(auth_config(None, None, Some(bad_hex)).is_err());
    // Valid shapes.
    let (pw, key) = auth_config(
        Some("ada".into()),
        Some("hunter2".into()),
        Some("00".repeat(32)),
    )
    .unwrap();
    assert_eq!(pw.unwrap().0, "ada");
    assert_eq!(key.unwrap().len(), 64);
    let (pw, key) = auth_config(None, None, None).unwrap();
    assert!(pw.is_none() && key.is_none());
}

#[test]
fn kdl_config_parses_every_field() {
    let text = format!(
        "bind \"10.0.0.1\"\n\
         port 6003\n\
         static \"/srv\"\n\
         max_connections 5\n\
         max_connections_per_ip 2\n\
         max_streams_per_connection 3\n\
         connect_timeout 7\n\
         stream_idle_timeout 60\n\
         max_connection_duration 120\n\
         max_udp_datagram_size 128\n\
         max_udp_bytes 4096\n\
         max_udp_packets 9\n\
         max_ws_message 2048\n\
         motd \"hi\"\n\
         allowed_origins \"https://a.example\" \"https://b.example\"\n\
         frame_ancestors \"https://host.example\"\n\
         auth user=\"ada\" password=\"pw\" key_hex=\"{key}\" key_user=\"ada\"\n",
        key = "00".repeat(32)
    );
    let cfg = Config::from_kdl(&text).unwrap();
    assert_eq!(cfg.bind, "10.0.0.1");
    assert_eq!(cfg.port, 6003);
    assert_eq!(cfg.static_dir, "/srv");
    assert_eq!(cfg.max_connections, 5);
    assert_eq!(cfg.max_connections_per_ip, 2);
    assert_eq!(cfg.max_streams_per_conn, 3);
    assert_eq!(cfg.connect_timeout, Duration::from_secs(7));
    assert_eq!(cfg.stream_idle_timeout, Duration::from_secs(60));
    assert_eq!(cfg.max_conn_duration, Duration::from_secs(120));
    assert_eq!(cfg.max_udp_datagram, 128);
    assert_eq!(cfg.max_udp_bytes, 4096);
    assert_eq!(cfg.max_udp_packets, 9);
    assert_eq!(cfg.max_ws_message, 2048);
    assert_eq!(cfg.motd.as_deref(), Some("hi"));
    assert_eq!(
        cfg.allowed_origins,
        vec!["https://a.example", "https://b.example"]
    );
    assert_eq!(cfg.frame_ancestors.as_deref(), Some("https://host.example"));
    assert_eq!(cfg.password.unwrap().0, "ada");
    assert_eq!(cfg.key_hex, Some("00".repeat(32)));
    assert_eq!(cfg.key_user, "ada");
}

#[test]
fn kdl_config_rejects_unknown_nodes_and_bad_values() {
    // leave a setting at its default.
    assert!(Config::from_kdl("nonsense \"x\"").is_err());
    // Below-minimum and malformed values fail like env_num.
    assert!(Config::from_kdl("max_connections 0").is_err());
    assert!(Config::from_kdl("port \"sixty\"").is_err());
    assert!(Config::from_kdl("port 0").is_err());
    assert!(Config::from_kdl("connect_timeout 0").is_err());
    assert!(Config::from_kdl("bind 5").is_err());
}

#[test]
fn kdl_config_auth_fails_closed() {
    assert!(Config::from_kdl("auth user=\"ada\"").is_err());
    assert!(Config::from_kdl("auth password=\"pw\"").is_err());
    // A malformed key fails whatever its length.
    assert!(Config::from_kdl(&format!("auth key_hex=\"{}\"", "z".repeat(64))).is_err());
    // Both field shapes parse; good credentials land.
    let cfg = Config::from_kdl("auth user=\"ada\" password=\"pw\"").unwrap();
    assert_eq!(cfg.password.unwrap().0, "ada");
    let cfg = Config::from_kdl("auth {\n  user \"ada\"\n  password \"pw\"\n}").unwrap();
    assert_eq!(cfg.password.unwrap().0, "ada");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn credit_windows_stress_many_streams_random_arrival_no_stalls() {
    use rand::rngs::StdRng;
    use rand::{RngExt, SeedableRng};
    use std::collections::HashMap;

    const STREAMS: u32 = 32;
    const OPS: usize = 2000;
    const GRANT: u32 = 512;
    const STALL: Duration = Duration::from_secs(5);

    let map: Arc<Mutex<HashMap<u32, Arc<Window>>>> = Arc::new(Mutex::new(HashMap::new()));
    for id in 1..=STREAMS {
        map.lock().unwrap().insert(id, Arc::new(Window::default()));
    }
    let final_phase = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (done_tx, mut done_rx) = mpsc::channel::<(u32, bool, u64, u64)>(STREAMS as usize + 1);

    let mut relays = Vec::new();
    for id in 1..=STREAMS {
        let map = map.clone();
        let final_phase = final_phase.clone();
        let done_tx = done_tx.clone();
        relays.push(tokio::spawn(async move {
            let mut stalled = false;
            loop {
                let w = { map.lock().unwrap().get(&id).cloned() };
                let Some(w) = w else {
                    let _ = done_tx.send((id, stalled, 0, 0)).await;
                    return;
                };
                if final_phase.load(Ordering::SeqCst) {
                    let target = w.get() as u64;
                    let mut taken = 0u64;
                    while taken < target {
                        if w.get() == 0 || !w.take() {
                            let woke = tokio::time::timeout(STALL, w.notified.notified())
                                .await
                                .is_ok();
                            if !woke {
                                stalled = true;
                                break;
                            }
                        } else {
                            taken += 1;
                        }
                    }
                    let _ = done_tx.send((id, stalled, taken, target)).await;
                    return;
                }
                if w.get() == 0 {
                    let woke = tokio::time::timeout(STALL, w.notified.notified())
                        .await
                        .is_ok();
                    if !woke {
                        let cur = { map.lock().unwrap().get(&id).cloned() };
                        match cur {
                            Some(c) if Arc::ptr_eq(&c, &w) && c.get() == 0 => {
                                stalled = true;
                                let _ = done_tx.send((id, stalled, 0, 0)).await;
                                return;
                            }
                            _ => {}
                        }
                    }
                    continue;
                }
                let _ = w.take();
                tokio::task::yield_now().await;
            }
        }));
    }
    drop(done_tx);

    let session_map = map.clone();
    let session_final = final_phase.clone();
    let session = tokio::spawn(async move {
        let mut rng = StdRng::seed_from_u64(0x829_0001);
        let mut closed = 0u64;
        for _ in 0..OPS {
            let id = rng.random_range(1..=STREAMS);
            if rng.random_range(0..10) < 3 {
                if session_map.lock().unwrap().remove(&id).is_some() {
                    closed += 1;
                }
            } else {
                let w = { session_map.lock().unwrap().get(&id).cloned() };
                if let Some(w) = w {
                    w.grant(GRANT);
                }
            }
            if rng.random_range(0..4) == 0 {
                tokio::task::yield_now().await;
            }
        }
        let open: Vec<u32> = session_map.lock().unwrap().keys().copied().collect();
        for id in &open {
            let w = { session_map.lock().unwrap().get(id).cloned() };
            if let Some(w) = w {
                w.grant(GRANT);
            }
        }
        session_final.store(true, Ordering::SeqCst);
        (open, closed)
    });

    let watchdog = tokio::time::timeout(Duration::from_secs(60), async move {
        let (open, closed) = session.await.unwrap();
        assert!(closed > 0, "stress run must exercise stream-map removal");
        let mut reports: HashMap<u32, (bool, u64, u64)> = HashMap::new();
        for _ in 0..STREAMS {
            let (id, stalled, taken, target) =
                tokio::time::timeout(Duration::from_secs(10), done_rx.recv())
                    .await
                    .expect("watchdog: missing relay report")
                    .expect("done channel closed early");
            reports.insert(id, (stalled, taken, target));
        }
        for r in &relays {
            r.abort();
        }
        (open, reports)
    })
    .await
    .expect("stress test wedged past the watchdog");
    let (open, reports) = watchdog;
    let open_set: std::collections::HashSet<u32> = open.into_iter().collect();
    for id in 1..=STREAMS {
        let (stalled, taken, target) = reports[&id];
        assert!(!stalled, "stream {id} stalled past its deadline");
        if open_set.contains(&id) {
            assert_eq!(
                taken, target,
                "stream {id} lost credit updates: drained {taken} of {target}"
            );
        }
    }
}

fn b64u(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        if c.len() > 1 {
            out.push(T[((n >> 6) & 63) as usize] as char);
        }
        if c.len() > 2 {
            out.push(T[(n & 63) as usize] as char);
        }
    }
    out
}

#[test]
fn navset_rejects_controls_and_backslash_targets() {
    // "\x00" and every other control byte must never reach Location
    assert!(navset_parts("h=abc&u=LwA").is_none(), "NUL byte accepted");
    assert!(
        navset_parts(&format!("h=abc&u={}", b64u(b"/\x7f"))).is_none(),
        "DEL accepted"
    );
    // browsers read "/\host" as protocol-relative: open redirect
    assert!(
        navset_parts(&format!("h=abc&u={}", b64u(b"/\\evil.example"))).is_none(),
        "backslash redirect accepted"
    );
    assert!(
        navset_parts(&format!("h=abc&u={}", b64u(b"//evil.example"))).is_none(),
        "protocol-relative target accepted"
    );
    assert!(navset_parts("h=&u=Lw").is_none(), "empty handle accepted");
    assert!(navset_parts("h=a/b&u=Lw").is_none(), "bad handle accepted");
    let q = format!("h=abc&u={}", b64u(b"/path?q=1"));
    let ok = navset_parts(&q);
    assert_eq!(ok.map(|(_, t)| t), Some("/path?q=1".to_string()));
}

#[test]
fn budget_settle_race_keeps_other_streams_intact() {
    let conn = Arc::new(AtomicU64::new(0));
    let a = StreamBudget::new(conn.clone());
    let b = StreamBudget::new(conn.clone());
    assert!(a.charge(4096));
    assert!(b.charge(4096));
    assert_eq!(conn.load(Ordering::Relaxed), 8192);
    // a finishes and its post-settle discharge races with b still queued
    a.settle();
    a.discharge(4096);
    assert_eq!(
        conn.load(Ordering::Relaxed),
        4096,
        "settle race subtracted another stream's budget"
    );
    // rollback must clamp, never wrap the shared counter
    assert!(!b.charge(STREAM_QUEUE_BYTES as usize));
    assert_eq!(b.queued.load(Ordering::Relaxed), 4096);
    assert_eq!(conn.load(Ordering::Relaxed), 4096);
}

#[test]
fn auth_penalty_prunes_idle_entries() {
    let mut m: std::collections::HashMap<std::net::IpAddr, AuthPenalty> = Default::default();
    let now = Instant::now();
    let stale: std::net::IpAddr = "9.9.9.9".parse().unwrap();
    m.insert(
        stale,
        AuthPenalty {
            fails: 4,
            blocked_until: None,
            last: now.checked_sub(Duration::from_secs(3600)).unwrap(),
        },
    );
    let fresh: std::net::IpAddr = "8.8.4.4".parse().unwrap();
    m.insert(
        fresh,
        AuthPenalty {
            fails: 1,
            blocked_until: None,
            last: now,
        },
    );
    prune_auth_penalty(&mut m);
    assert!(!m.contains_key(&stale), "idle entry kept forever");
    assert!(m.contains_key(&fresh), "live entry pruned");
}

#[tokio::test]
async fn tcp_relay_credits_upload_with_server_window_closed() {
    // every new v2 stream starts with a zero window; uploads still owe
    // the client credit or both sides wait for each other forever.
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let sink = tokio::spawn(async move {
        if let Ok((mut s, _)) = lst.accept().await {
            let mut buf = vec![0u8; 8192];
            while let Ok(n) = s.read(&mut buf).await {
                if n == 0 {
                    break;
                }
            }
        }
    });
    let sock = TcpStream::connect(addr).await.unwrap();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
    let window = Arc::new(Window::default());
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(1024);
    let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
    let stream_id = 9u32;
    let w = window.clone();
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, true, &la).await;
    });
    for _ in 0..(wisp_core::handshake::INITIAL_BUFFER_SIZE / 2) + 8 {
        input_tx.send((vec![3u8; 64]).into()).await.unwrap();
    }
    let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
        .await
        .expect("drain loop never credited the upload: deadlock")
        .expect("ws channel closed");
    let Message::Binary(bin) = msg else {
        panic!("expected binary, got {msg:?}");
    };
    let mut buf = BytesMut::from(&bin[..]);
    let frame = Frame::decode(&mut buf).unwrap().unwrap();
    assert!(matches!(
        frame.parse_packet().unwrap(),
        Packet::Continue { .. }
    ));
    relay.abort();
    sink.abort();
}

#[tokio::test]
async fn tcp_relay_reports_write_failure_as_network_error() {
    // a dead upstream write is not a clean EOF
    let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = lst.local_addr().unwrap();
    let sock = TcpStream::connect(addr).await.unwrap();
    let (peer, _) = lst.accept().await.unwrap();
    drop(peer);
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
    let window = Arc::new(Window::default());
    let la = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(8);
    let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
    let stream_id = 11u32;
    let w = window.clone();
    let b = budget.clone();
    let relay = tokio::spawn(async move {
        let (rd, wr) = sock.into_split();
        tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, true, &la).await;
    });
    let mut close_reason = None;
    for _ in 0..40 {
        let _ = input_tx.send((vec![1u8; 4096]).into()).await;
        if let Ok(Some(Message::Binary(bin))) =
            tokio::time::timeout(Duration::from_millis(100), ws_rx.recv()).await
        {
            let mut buf = BytesMut::from(&bin[..]);
            if let Ok(Some(frame)) = Frame::decode(&mut buf) {
                if let Ok(Packet::Close { reason, .. }) = frame.parse_packet() {
                    close_reason = Some(reason);
                    break;
                }
            }
        }
    }
    assert_eq!(
        close_reason,
        Some(CloseReason::NetworkError),
        "write failure reported as clean EOF"
    );
    relay.abort();
}
