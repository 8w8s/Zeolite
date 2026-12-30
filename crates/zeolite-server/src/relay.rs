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

async fn write_upstream(
    wr: &mut tokio::net::tcp::OwnedWriteHalf,
    bytes: &[u8],
    budget: &StreamBudget,
    ws_tx: &WsTx,
    stream_id: u32,
    la: &AtomicU64,
) -> bool {
    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(bytes)).await {
        Ok(Ok(())) => {
            budget.discharge(bytes.len());
            la.store(now_ms(), Ordering::Relaxed);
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
            true
        }
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)] // reads and writes need their halves
pub(super) async fn drain_until_credited(
    w: &Window,
    budget: &StreamBudget,
    input_rx: &mut mpsc::Receiver<bytes::Bytes>,
    wr: &mut tokio::net::tcp::OwnedWriteHalf,
    ws_tx: &WsTx,
    stream_id: u32,
    la: &AtomicU64,
) -> Drain {
    while w.get() == 0 {
        tokio::select! {
            _ = w.notified.notified() => {}
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    if !write_upstream(wr, &bytes, budget, ws_tx, stream_id, la).await {
                        return Drain::WriteFailed;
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
    input_rx: &mut mpsc::Receiver<bytes::Bytes>,
    fut: F,
) -> Option<Result<(T, std::collections::VecDeque<bytes::Bytes>), ConnectFailure>>
where
    F: std::future::Future<Output = Result<T, ConnectFailure>>,
{
    tokio::pin!(fut);
    let mut buffered: std::collections::VecDeque<bytes::Bytes> = Default::default();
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
    mut input_rx: mpsc::Receiver<bytes::Bytes>,
    ws_tx: &WsTx,
    stream_id: u32,
    w: &Window,
    budget: &StreamBudget,
    client_flow: bool,
    la: &AtomicU64,
) {
    const CHUNK: usize = 64 * 1024;
    let mut slab = BytesMut::with_capacity(5 + CHUNK);
    let sid_le = stream_id.to_le_bytes();
    let hdr = [0x02, sid_le[0], sid_le[1], sid_le[2], sid_le[3]];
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
        if slab.capacity() < 5 + 4096 {
            slab = BytesMut::with_capacity(5 + CHUNK);
        }
        slab.clear();
        slab.extend_from_slice(&hdr);
        tokio::select! {
            r = rd.read_buf(&mut slab) => match r {
                Ok(0) => break,
                Err(_) => {
                    // upstream read error, not EOF.
                    clean = false;
                    break;
                }
                Ok(_) => {
                    if ws_tx.send(Message::Binary(slab.split().freeze())).await.is_err() {
                        break;
                    }
                    if client_flow {
                        w.take();
                    }
                    la.store(now_ms(), Ordering::Relaxed);
                }
            },
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    if !write_upstream(&mut wr, &bytes, budget, ws_tx, stream_id, la).await {
                        clean = false;
                        break;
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
    tracing::debug!(stream_id, clean, "tcp relay ended");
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
    let last_active = Arc::new(AtomicU64::new(now_ms()));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(
        (wisp_core::handshake::INITIAL_BUFFER_SIZE as usize).max(128),
    );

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
                if send_packet(
                    &ws_tx,
                    &Packet::Continue {
                        stream_id,
                        buffer_remaining: wisp_core::handshake::INITIAL_BUFFER_SIZE,
                    },
                )
                .await
                .is_err()
                {
                    return;
                }
                tracing::debug!(stream_id, host, port, "tcp stream opened");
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
            state: StreamState::Tcp { window },
            budget,
            last_active,
        },
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn udp_relay_loop(
    sock: UdpSocket,
    ws_tx: mpsc::Sender<Message>,
    mut input_rx: mpsc::Receiver<bytes::Bytes>,
    stream_id: u32,
    bytes_ctr: Arc<AtomicU64>,
    pkt_ctr: Arc<AtomicU64>,
    budget: &StreamBudget,
    la: Arc<AtomicU64>,
    max_dgram: usize,
    max_bytes: u64,
    max_packets: u64,
) -> CloseReason {
    let mut buf = vec![0u8; max_dgram];
    loop {
        tokio::select! {
            r = sock.recv(&mut buf) => match r {
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => continue,
                Err(_) => return CloseReason::NetworkError,
                Ok(n) => {
                    if bytes_ctr.load(Ordering::Relaxed) >= max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) >= max_packets
                    {
                        return CloseReason::Throttled;
                    }
                    if send_data_frame(&ws_tx, stream_id, &buf[..n]).await.is_err() {
                        return CloseReason::Voluntary;
                    }
                    bytes_ctr.fetch_add(n as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    la.store(now_ms(), Ordering::Relaxed);
                }
            },
            m = input_rx.recv() => match m {
                Some(dgram) => {
                    if bytes_ctr.load(Ordering::Relaxed) >= max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) >= max_packets
                    {
                        budget.discharge(dgram.len());
                        return CloseReason::Throttled;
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
                            return CloseReason::NetworkError;
                        }
                        Ok(_) => {}
                    }
                    budget.discharge(dgram.len());
                    bytes_ctr.fetch_add(dgram.len() as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    la.store(now_ms(), Ordering::Relaxed);
                }
                None => return CloseReason::Voluntary,
            },
        }
    }
}

pub(super) async fn spawn_udp_relay(
    sess: &mut Session,
    stream_id: u32,
    port: u16,
    hostname: String,
) {
    let shared = sess.shared.clone();
    let ws_tx = sess.ws_tx.clone();
    let last_active = Arc::new(AtomicU64::new(now_ms()));
    let udp_bytes = Arc::new(AtomicU64::new(0));
    let udp_packets = Arc::new(AtomicU64::new(0));
    let (input_tx, input_rx) = mpsc::channel::<bytes::Bytes>(128);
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
        tracing::debug!(stream_id, host, port, "udp stream opened");
        let reason = udp_relay_loop(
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
        let _ = send_packet(&ws_tx, &Packet::Close { stream_id, reason }).await;
        tracing::debug!(stream_id, "udp relay ended");
    });

    sess.streams.insert(
        stream_id,
        StreamEntry {
            kind: StreamKind::Udp,
            input: input_tx,
            task,
            state: StreamState::Udp {
                bytes: udp_bytes,
                packets: udp_packets,
            },
            budget,
            last_active,
        },
    );
}
