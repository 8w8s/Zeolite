use crate::*;

pub(super) fn upstream_write_timeout() -> Duration {
    if cfg!(test) {
        Duration::from_secs(2)
    } else {
        Duration::from_secs(30)
    }
}

pub(super) enum Drain {
    Credited,
    InputClosed,
    WriteFailed,
}

#[allow(clippy::too_many_arguments)] // reads and writes need their halves
pub(super) async fn drain_until_credited(
    w: &Window,
    budget: &StreamBudget,
    input_rx: &mut mpsc::Receiver<Vec<u8>>,
    wr: &mut tokio::net::tcp::OwnedWriteHalf,
    ws_tx: &WsTx,
    stream_id: u32,
    la: &Mutex<Instant>,
) -> Drain {
    while w.get() == 0 {
        tokio::select! {
            _ = w.notified.notified() => {}
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(&bytes))
                        .await
                    {
                        Ok(Ok(())) => {
                            budget.discharge(bytes.len());
                            if let Ok(mut t) = la.lock() {
                                *t = Instant::now();
                            }
                            // an upload consumed here still owes the client
                            // credit: without this both sides wait forever.
                            if budget.grant_due() {
                                let _ = send_packet(
                                    ws_tx,
                                    &Packet::Continue {
                                        stream_id,
                                        buffer_remaining:
                                            wisp_core::handshake::INITIAL_BUFFER_SIZE,
                                    },
                                )
                                .await;
                            }
                        }
                        _ => return Drain::WriteFailed,
                    }
                }
                None => return Drain::InputClosed,
            },
        }
    }
    Drain::Credited
}

pub(super) async fn connect_with_drain<T, F>(
    ws_tx: &WsTx,
    stream_id: u32,
    input_rx: &mut mpsc::Receiver<Vec<u8>>,
    fut: F,
) -> Option<Result<(T, std::collections::VecDeque<Vec<u8>>), ConnectFailure>>
where
    F: std::future::Future<Output = Result<T, ConnectFailure>>,
{
    tokio::pin!(fut);
    let mut buffered: std::collections::VecDeque<Vec<u8>> = Default::default();
    let mut buffered_bytes = 0usize;
    loop {
        tokio::select! {
            r = &mut fut => return Some(r.map(|v| (v, buffered))),
            m = input_rx.recv() => match m {
                Some(bytes) => {

                    buffered_bytes += bytes.len();
                    if buffered_bytes > 128 * 1024 {
                        let _ = send_packet(
                            ws_tx,
                            &Packet::Close {
                                stream_id,
                                reason: CloseReason::Throttled,
                            },
                        )
                        .await;
                        return None;
                    }
                    buffered.push_back(bytes);
                }
                None => return None,
            },
        }
    }
}

#[allow(clippy::too_many_arguments)] // ponytail: one relay loop, its inputs are its inputs
pub(super) async fn tcp_relay_loop(
    mut rd: tokio::net::tcp::OwnedReadHalf,
    mut wr: tokio::net::tcp::OwnedWriteHalf,
    mut input_rx: mpsc::Receiver<Vec<u8>>,
    ws_tx: &WsTx,
    stream_id: u32,
    w: &Window,
    budget: &StreamBudget,
    client_flow: bool,
    la: &Mutex<Instant>,
) {
    let mut buf = vec![0u8; 16 * 1024];
    // EOF (upstream Ok(0)) closes Voluntary; every upstream

    // from a normal end.
    let mut clean = true;
    loop {
        if client_flow {
            match drain_until_credited(w, budget, &mut input_rx, &mut wr, ws_tx, stream_id, la)
                .await
            {
                Drain::Credited => {}
                Drain::InputClosed => break,
                Drain::WriteFailed => {
                    // upstream write died, not a clean EOF
                    clean = false;
                    break;
                }
            }

            // consumed while the window was starved.
            if budget.grant_due() {
                let _ = send_packet(
                    ws_tx,
                    &Packet::Continue {
                        stream_id,
                        buffer_remaining: wisp_core::handshake::INITIAL_BUFFER_SIZE,
                    },
                )
                .await;
            }
        }
        tokio::select! {
            r = rd.read(&mut buf) => match r {
                Ok(0) => break,
                Err(_) => {
                    // upstream read error, not EOF.
                    clean = false;
                    break;
                }
                Ok(n) => {
                    let data = Packet::Data {
                        stream_id,
                        payload: buf[..n].to_vec(),
                    };
                    if send_packet(ws_tx, &data).await.is_err() {
                        break;
                    }
                    if client_flow {
                        w.take();
                    }
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
            },
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(&bytes))
                        .await
                    {
                        Ok(Ok(())) => {
                            budget.discharge(bytes.len());
                            if let Ok(mut t) = la.lock() {
                                *t = Instant::now();
                            }

                            if budget.grant_due() {
                                let _ = send_packet(
                                    ws_tx,
                                    &Packet::Continue {
                                        stream_id,
                                        buffer_remaining:
                                            wisp_core::handshake::INITIAL_BUFFER_SIZE,
                                    },
                                )
                                .await;
                            }
                        }
                        _ => {
                            // upstream write failure, not EOF.
                            clean = false;
                            break;
                        }
                    }
                }
                None => break,
            },
        }
    }
    let _ = send_packet(
        ws_tx,
        &Packet::Close {
            stream_id,
            // Voluntary is EOF only.
            reason: if clean {
                CloseReason::Voluntary
            } else {
                CloseReason::NetworkError
            },
        },
    )
    .await;
    tracing::info!(stream_id, clean, "tcp relay ended");
}

pub(super) async fn spawn_tcp_relay(
    sess: &mut Session,
    stream_id: u32,
    port: u16,
    hostname: String,
    client_flow: bool,
) {
    let shared = sess.shared.clone();
    let ws_tx = sess.ws_tx.clone();
    let window = Arc::new(Window::default());
    let budget = Arc::new(StreamBudget::new(shared.server_queued.clone()));
    let last_active = Arc::new(Mutex::new(Instant::now()));
    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(64);

    let w = window.clone();
    let task_budget = budget.clone();
    let la = last_active.clone();
    let cfg = shared.cfg.clone();
    let dest = shared.dest.clone();
    let host = hostname.clone();
    let task = tokio::spawn(async move {
        let mut input_rx = input_rx;
        let (rd, wr) = match connect_with_drain(
            &ws_tx,
            stream_id,
            &mut input_rx,
            connect_validated(&dest, &host, port, cfg.connect_timeout),
        )
        .await
        {
            None => return,
            Some(Err(f)) => {
                tracing::info!(stream_id, host, port, failure = ?f, "connect failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: f.reason(),
                    },
                )
                .await;
                return;
            }
            Some(Ok((sock, prebuffer))) => {
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Continue {
                        stream_id,
                        buffer_remaining: wisp_core::handshake::INITIAL_BUFFER_SIZE,
                    },
                )
                .await;
                tracing::info!(stream_id, host, port, "tcp stream opened");
                let (rd, mut wr) = sock.into_split();
                // Flush what arrived during the connect, in order.
                let mut flush_failed = false;
                for chunk in &prebuffer {
                    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(chunk)).await
                    {
                        Ok(Ok(())) => {}
                        _ => {
                            flush_failed = true;
                            break;
                        }
                    }
                    task_budget.discharge(chunk.len());
                }
                if flush_failed {
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::NetworkError,
                        },
                    )
                    .await;
                    return;
                }
                (rd, wr)
            }
        };
        tcp_relay_loop(
            rd,
            wr,
            input_rx,
            &ws_tx,
            stream_id,
            &w,
            &task_budget,
            client_flow,
            &la,
        )
        .await;
    });

    sess.streams.insert(
        stream_id,
        StreamEntry {
            kind: StreamKind::Tcp,
            input: input_tx,
            task,
            window,
            budget,
            last_active,
            udp_bytes: Arc::new(AtomicU64::new(0)),
            udp_packets: Arc::new(AtomicU64::new(0)),
        },
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn udp_relay_loop(
    sock: UdpSocket,
    ws_tx: mpsc::Sender<Message>,
    mut input_rx: mpsc::Receiver<Vec<u8>>,
    stream_id: u32,
    bytes_ctr: Arc<AtomicU64>,
    pkt_ctr: Arc<AtomicU64>,
    budget: &StreamBudget,
    la: Arc<Mutex<Instant>>,
    max_dgram: usize,
    max_bytes: u64,
    max_packets: u64,
) {
    let mut buf = vec![0u8; max_dgram];
    loop {
        tokio::select! {
            r = sock.recv(&mut buf) => match r {
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => continue,
                Err(_) => break,
                Ok(n) => {
                    if bytes_ctr.load(Ordering::Relaxed) >= max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) >= max_packets
                    {
                        break;
                    }
                    let data = Packet::Data {
                        stream_id,
                        payload: buf[..n].to_vec(),
                    };
                    if send_packet(&ws_tx, &data).await.is_err() {
                        break;
                    }
                    bytes_ctr.fetch_add(n as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
            },
            m = input_rx.recv() => match m {
                Some(dgram) => {
                    if bytes_ctr.load(Ordering::Relaxed) >= max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) >= max_packets
                    {
                        budget.discharge(dgram.len());
                        break;
                    }
                    if dgram.len() > max_dgram {
                        budget.discharge(dgram.len());
                        continue;
                    }
                    match sock.send(&dgram).await {
                        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                            budget.discharge(dgram.len());
                            continue;
                        }
                        Err(_) => {
                            budget.discharge(dgram.len());
                            break;
                        }
                        Ok(_) => {}
                    }
                    budget.discharge(dgram.len());
                    bytes_ctr.fetch_add(dgram.len() as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
                None => break,
            },
        }
    }
}

pub(super) async fn spawn_udp_relay(sess: &mut Session, stream_id: u32, port: u16, hostname: String) {
    let shared = sess.shared.clone();
    let ws_tx = sess.ws_tx.clone();
    let last_active = Arc::new(Mutex::new(Instant::now()));
    let udp_bytes = Arc::new(AtomicU64::new(0));
    let udp_packets = Arc::new(AtomicU64::new(0));
    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(64);
    let budget = Arc::new(StreamBudget::new(shared.server_queued.clone()));

    let cfg = shared.cfg.clone();
    let dest = shared.dest.clone();
    let host = hostname.clone();
    let bytes_ctr = udp_bytes.clone();
    let pkt_ctr = udp_packets.clone();
    let task_budget = budget.clone();
    let la = last_active.clone();
    let max_dgram = cfg.max_udp_datagram;
    let max_bytes = cfg.max_udp_bytes;
    let max_packets = cfg.max_udp_packets;
    let task = tokio::spawn(async move {
        // one policy-checked DNS lookup per connect

        let addr = match udp_dest_validated(&dest, &host, port, cfg.connect_timeout).await {
            Ok(a) => a,
            Err(f) => {
                tracing::info!(stream_id, host, port, failure = ?f, "udp connect failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: f.reason(),
                    },
                )
                .await;
                return;
            }
        };
        let bind = if addr.is_ipv4() {
            "0.0.0.0:0"
        } else {
            "[::]:0"
        };
        let sock = match UdpSocket::bind(bind).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(stream_id, %e, "udp bind failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: CloseReason::NetworkError,
                    },
                )
                .await;
                return;
            }
        };
        if let Err(e) = sock.connect(addr).await {
            tracing::warn!(stream_id, %e, "udp connect failed");
            let _ = send_packet(
                &ws_tx,
                &Packet::Close {
                    stream_id,
                    reason: CloseReason::NetworkError,
                },
            )
            .await;
            return;
        }
        tracing::info!(stream_id, host, port, "udp stream opened");
        udp_relay_loop(
            sock,
            ws_tx.clone(),
            input_rx,
            stream_id,
            bytes_ctr,
            pkt_ctr,
            &task_budget,
            la,
            max_dgram,
            max_bytes,
            max_packets,
        )
        .await;
        let _ = send_packet(
            &ws_tx,
            &Packet::Close {
                stream_id,
                reason: CloseReason::Voluntary,
            },
        )
        .await;
        tracing::info!(stream_id, "udp relay ended");
    });

    sess.streams.insert(
        stream_id,
        StreamEntry {
            kind: StreamKind::Udp,
            input: input_tx,
            task,
            window: Arc::new(Window::default()),
            budget,
            last_active,
            udp_bytes,
            udp_packets,
        },
    );
}

