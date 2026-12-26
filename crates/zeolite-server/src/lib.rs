pub mod dns;
pub mod policy;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::{
    extract::{connect_info::ConnectInfo, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use bytes::BytesMut;
use futures::{SinkExt, StreamExt};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{mpsc, Notify};
use wisp_core::extension::{motd_server, password_auth_server, ExtensionId};
use wisp_core::{encode_packet, CloseReason, Frame, Packet, ServerHandshake, StreamKind};
use wisp_extensions::{KeyAuth, PasswordAuth};
use zeolite_config::{parse_kdl, KdlNode, KdlValue};

type WsTx = mpsc::Sender<Message>;

#[derive(Default)]
pub struct Window {
    credits: Mutex<u32>,
    notified: Notify,
}

impl Window {
    fn get(&self) -> u32 {
        *self.credits.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn grant(&self, n: u32) {
        {
            let mut g = self.credits.lock().unwrap_or_else(|e| e.into_inner());

            *g = n;
        }
        self.notified.notify_one();
    }

    fn take(&self) -> bool {
        let mut g = self.credits.lock().unwrap_or_else(|e| e.into_inner());
        if *g == 0 {
            return false;
        }
        *g -= 1;
        true
    }
}

struct StreamBudget {
    queued: AtomicU64,
    conn: Arc<AtomicU64>,
    consumed: AtomicU32,
}

impl StreamBudget {
    fn new(conn: Arc<AtomicU64>) -> Self {
        Self {
            queued: AtomicU64::new(0),
            conn,
            consumed: AtomicU32::new(0),
        }
    }

    fn charge(&self, n: usize) -> bool {
        let n = n as u64;
        let q = self.queued.fetch_add(n, Ordering::Relaxed) + n;
        if q > STREAM_QUEUE_BYTES {
            sub_clamped(&self.queued, n);
            return false;
        }
        let c = self.conn.fetch_add(n, Ordering::Relaxed) + n;
        if c > SERVER_QUEUE_BYTES {
            sub_clamped(&self.conn, n);
            sub_clamped(&self.queued, n);
            return false;
        }
        true
    }

    fn discharge(&self, n: usize) {
        let n = n as u64;
        // only the bytes this stream actually held leave the shared counter,
        // so a settle() race cannot subtract another stream's budget.
        let taken = sub_clamped(&self.queued, n);
        sub_clamped(&self.conn, taken);
        self.consumed.fetch_add(1, Ordering::Relaxed);
    }

    fn grant_due(&self) -> bool {
        // load-then-clear: the relay polls before the threshold
        let hit =
            self.consumed.load(Ordering::Relaxed) >= wisp_core::handshake::INITIAL_BUFFER_SIZE / 2;
        if hit {
            self.consumed.store(0, Ordering::Relaxed);
        }
        hit
    }

    fn settle(&self) {
        let left = self.queued.swap(0, Ordering::Relaxed);
        if left > 0 {
            // clamped for the same discharge/settle race.
            sub_clamped(&self.conn, left);
        }
    }
}

fn sub_clamped(v: &AtomicU64, n: u64) -> u64 {
    let mut cur = v.load(Ordering::Relaxed);
    loop {
        if cur == 0 {
            return 0;
        }
        let take = n.min(cur);
        match v.compare_exchange_weak(cur, cur - take, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return take,
            Err(actual) => cur = actual,
        }
    }
}

const STREAM_QUEUE_BYTES: u64 = 1024 * 1024;
const SERVER_QUEUE_BYTES: u64 = 128 * 1024 * 1024;

const MAX_OPEN_STREAMS: usize = 4096;

const DRAIN_GRACE: Duration = Duration::from_secs(60);

struct StreamEntry {
    kind: StreamKind,
    input: mpsc::Sender<Vec<u8>>,
    task: tokio::task::JoinHandle<()>,
    window: Arc<Window>,
    budget: Arc<StreamBudget>,
    last_active: Arc<Mutex<Instant>>,
    udp_bytes: Arc<AtomicU64>,
    udp_packets: Arc<AtomicU64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectFailure {
    Blocked,
    Dns,
    DnsNotFound,
    Timeout,
    Refused,
    Network,
}

impl ConnectFailure {
    pub fn reason(self) -> CloseReason {
        match self {
            Self::Blocked => CloseReason::Blocked,
            Self::Dns | Self::DnsNotFound => CloseReason::UnreachableHost,
            Self::Timeout => CloseReason::ConnectTimedOut,
            Self::Refused => CloseReason::ConnectionRefused,
            Self::Network => CloseReason::NetworkError,
        }
    }
}

pub async fn connect_validated(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    match tokio::time::timeout(
        connect_timeout,
        connect_validated_steps(dest, hostname, port, connect_timeout),
    )
    .await
    {
        Ok(r) => r,
        Err(_) => Err(ConnectFailure::Timeout),
    }
}

async fn connect_validated_steps(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    if dest.check_hostname(hostname) == policy::Verdict::Block {
        return Err(ConnectFailure::Blocked);
    }
    let addrs =
        match tokio::time::timeout(connect_timeout, crate::dns::lookup(hostname, port)).await {
            Ok(Ok(list)) => list,
            Ok(Err(crate::dns::LookupError::NotFound)) => {
                tracing::info!(
                    hostname,
                    "dns filtered or not found: NXDOMAIN/SERVFAIL from both pinned providers"
                );
                return Err(ConnectFailure::DnsNotFound);
            }
            Ok(Err(_)) => return Err(ConnectFailure::Dns),
            Err(_) => return Err(ConnectFailure::Timeout),
        };
    let allowed: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|a| dest.check_ip(&a.ip()) == policy::Verdict::Allow)
        .collect();
    if allowed.is_empty() {
        return Err(ConnectFailure::Blocked);
    }
    race_connect(allowed, connect_timeout).await
}

const CONNECT_STAGGER: Duration = Duration::from_millis(250);

type ConnectAttempt =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<TcpStream, ConnectFailure>> + Send>>;

async fn race_connect(
    addrs: Vec<SocketAddr>,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    // attempt i starts at stagger*i, or as soon as an earlier attempt fails.
    let failed = Arc::new(Notify::new());
    let mut attempts: Vec<ConnectAttempt> = addrs
        .into_iter()
        .enumerate()
        .map(|(i, addr)| {
            let failed = failed.clone();
            Box::pin(async move {
                if i > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(CONNECT_STAGGER) => {}
                        _ = failed.notified() => {}
                    }
                }
                match tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await {
                    Ok(Ok(s)) => {
                        let _ = s.set_nodelay(true);
                        Ok(s)
                    }
                    Ok(Err(e)) => {
                        let why = if e.kind() == std::io::ErrorKind::ConnectionRefused {
                            ConnectFailure::Refused
                        } else {
                            // ENETUNREACH/EHOSTUNREACH and friends are not
                            // "refused": the destination was never reached.
                            ConnectFailure::Network
                        };
                        failed.notify_one();
                        Err(why)
                    }
                    Err(_) => {
                        failed.notify_one();
                        Err(ConnectFailure::Timeout)
                    }
                }
            })
                as std::pin::Pin<
                    Box<dyn std::future::Future<Output = Result<TcpStream, ConnectFailure>> + Send>,
                >
        })
        .collect();
    let mut refused = false;
    let mut network = false;
    while !attempts.is_empty() {
        let (res, _idx, rest) = futures::future::select_all(attempts).await;
        attempts = rest;
        match res {
            Ok(s) => return Ok(s),
            Err(ConnectFailure::Refused) => refused = true,
            Err(ConnectFailure::Network) => network = true,
            Err(_) => {}
        }
    }
    Err(if refused {
        ConnectFailure::Refused
    } else if network {
        ConnectFailure::Network
    } else {
        ConnectFailure::Timeout
    })
}

pub async fn udp_dest_validated(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<SocketAddr, ConnectFailure> {
    if dest.check_hostname(hostname) == policy::Verdict::Block {
        return Err(ConnectFailure::Blocked);
    }
    let addrs =
        match tokio::time::timeout(connect_timeout, crate::dns::lookup(hostname, port)).await {
            Ok(Ok(list)) => list,
            Ok(Err(crate::dns::LookupError::NotFound)) => {
                tracing::info!(
                    hostname,
                    "dns filtered or not found: NXDOMAIN/SERVFAIL from both pinned providers"
                );
                return Err(ConnectFailure::DnsNotFound);
            }
            Ok(Err(_)) => return Err(ConnectFailure::Dns),
            Err(_) => return Err(ConnectFailure::Timeout),
        };
    for addr in addrs {
        if dest.check_ip(&addr.ip()) == policy::Verdict::Block {
            continue;
        }
        return Ok(addr);
    }
    Err(ConnectFailure::Blocked)
}

#[derive(Debug, Clone)]
pub struct Config {
    pub bind: String,
    pub port: u16,
    pub static_dir: String,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,

    pub trusted_proxy_hops: usize,
    pub max_streams_per_conn: usize,
    pub connect_timeout: Duration,

    pub handshake_timeout: Duration,
    pub stream_idle_timeout: Duration,
    pub max_conn_duration: Duration,
    pub max_udp_datagram: usize,
    pub max_udp_bytes: u64,
    pub max_udp_packets: u64,
    pub max_ws_message: usize,
    pub motd: Option<String>,
    pub password: Option<(String, String)>,
    pub key_hex: Option<String>,
    pub key_user: String,
    pub allowed_origins: Vec<String>,
    pub frame_ancestors: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1".into(),
            port: 6002,
            static_dir: "app/dist".into(),
            max_connections: 256,
            max_connections_per_ip: 0,
            trusted_proxy_hops: 0,
            max_streams_per_conn: 256,
            connect_timeout: Duration::from_secs(10),
            handshake_timeout: Duration::from_secs(10),
            stream_idle_timeout: Duration::from_secs(300),
            max_conn_duration: Duration::from_secs(3600),
            max_udp_datagram: 4096,
            max_udp_bytes: 16 * 1024 * 1024,
            max_udp_packets: 50_000,
            max_ws_message: 512 * 1024,
            motd: None,
            password: None,
            key_hex: None,
            key_user: "user".into(),
            allowed_origins: Vec::new(),
            frame_ancestors: None,
        }
    }
}

fn env_num<T>(name: &str, default: T, min: T) -> T
where
    T: std::str::FromStr + PartialOrd + Copy,
{
    let v = std::env::var(name).ok().and_then(|s| s.parse().ok());
    match v {
        Some(n) if n >= min => n,
        _ => default,
    }
}

fn env_secs(name: &str, default: u64) -> Duration {
    Duration::from_secs(env_num(name, default, 1))
}

type AuthConfig = (Option<(String, String)>, Option<String>);

fn auth_config(
    user: Option<String>,
    password: Option<String>,
    key_hex: Option<String>,
) -> Result<AuthConfig, String> {
    let password = match (user, password) {
        (None, None) => None,
        (Some(u), Some(p)) => Some((u, p)),
        (Some(_), None) => {
            return Err("ZL_WISP_USER set without ZL_WISP_PASSWORD; refusing to start with auth silently disabled".into());
        }
        (None, Some(_)) => {
            return Err("ZL_WISP_PASSWORD set without ZL_WISP_USER; refusing to start with auth silently disabled".into());
        }
    };
    if let Some(k) = &key_hex {
        // Decode AND curve-validate here: from_bytes used to run

        // session fail closed silently instead of stopping the server.
        if k.len() != 64 || key_from_hex(k).is_none() {
            return Err(format!(
                "ZL_WISP_ED25519_HEX must be 64 hex characters decoding to a valid Ed25519 verifying key (got {}); refusing to start",
                k.len()
            ));
        }
    }
    Ok((password, key_hex))
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        Self::overlay_env(Self::default())
    }

    pub fn overlay_env(mut cfg: Self) -> Result<Self, String> {
        if let Ok(v) = std::env::var("ZL_BIND") {
            if !v.is_empty() {
                cfg.bind = v;
            }
        }
        cfg.port = env_num("PORT", cfg.port, 1);
        if let Ok(v) = std::env::var("ZL_STATIC") {
            if !v.is_empty() {
                cfg.static_dir = v;
            }
        }
        cfg.max_connections = env_num("MAX_CONNECTIONS", cfg.max_connections, 1);
        cfg.max_connections_per_ip =
            env_num("MAX_CONNECTIONS_PER_IP", cfg.max_connections_per_ip, 0);
        cfg.trusted_proxy_hops = env_num("TRUSTED_PROXY_HOPS", cfg.trusted_proxy_hops, 0);
        cfg.max_streams_per_conn =
            env_num("MAX_STREAMS_PER_CONNECTION", cfg.max_streams_per_conn, 1);
        cfg.connect_timeout = env_secs("CONNECT_TIMEOUT", cfg.connect_timeout.as_secs());
        cfg.handshake_timeout = env_secs("HANDSHAKE_TIMEOUT", cfg.handshake_timeout.as_secs());
        cfg.stream_idle_timeout =
            env_secs("STREAM_IDLE_TIMEOUT", cfg.stream_idle_timeout.as_secs());
        cfg.max_conn_duration =
            env_secs("MAX_CONNECTION_DURATION", cfg.max_conn_duration.as_secs());
        cfg.max_udp_datagram = env_num("MAX_UDP_DATAGRAM_SIZE", cfg.max_udp_datagram, 64);
        cfg.max_udp_bytes = env_num("MAX_UDP_BYTES", cfg.max_udp_bytes, 1024);
        cfg.max_udp_packets = env_num("MAX_UDP_PACKETS", cfg.max_udp_packets, 1);
        cfg.max_ws_message = env_num("MAX_WS_MESSAGE", cfg.max_ws_message, 2048);
        if let Ok(v) = std::env::var("ZL_MOTD") {
            if !v.is_empty() {
                cfg.motd = Some(v);
            }
        }
        if let Ok(v) = std::env::var("ZL_ALLOWED_ORIGINS") {
            let list = v
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if !list.is_empty() {
                cfg.allowed_origins = list;
            }
        }
        if let Ok(v) = std::env::var("ZL_FRAME_ANCESTORS") {
            if !v.is_empty() {
                cfg.frame_ancestors = Some(v);
            }
        }
        let user = std::env::var("ZL_WISP_USER")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.password.as_ref().map(|(u, _)| u.clone()));
        let pass = std::env::var("ZL_WISP_PASSWORD")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.password.as_ref().map(|(_, p)| p.clone()));
        let key = std::env::var("ZL_WISP_ED25519_HEX")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.key_hex.clone());
        if let Ok(v) = std::env::var("ZL_WISP_KEY_USER") {
            if !v.is_empty() {
                cfg.key_user = v;
            }
        }
        let (password, key_hex) = auth_config(user, pass, key)?;
        cfg.password = password;
        cfg.key_hex = key_hex;
        Ok(cfg)
    }
}

impl Config {
    pub fn from_kdl(text: &str) -> Result<Self, String> {
        let nodes = parse_kdl(text).map_err(|e| format!("invalid KDL: {e}"))?;
        let mut cfg = Self::default();
        let mut password = None;
        let mut key_hex = None;
        let mut key_user = None;
        for node in &nodes {
            match node.name.as_str() {
                "bind" => cfg.bind = kdl_string(node, "bind")?,
                "port" => cfg.port = kdl_u16(node, "port", 1)?,
                "static" => cfg.static_dir = kdl_string(node, "static")?,
                "max_connections" => cfg.max_connections = kdl_usize(node, "max_connections", 1)?,
                "max_connections_per_ip" => {
                    cfg.max_connections_per_ip = kdl_usize(node, "max_connections_per_ip", 0)?
                }
                "trusted_proxy_hops" => {
                    cfg.trusted_proxy_hops = kdl_usize(node, "trusted_proxy_hops", 0)?
                }
                "max_streams_per_connection" => {
                    cfg.max_streams_per_conn = kdl_usize(node, "max_streams_per_connection", 1)?
                }
                "connect_timeout" => cfg.connect_timeout = kdl_secs(node, "connect_timeout")?,
                "handshake_timeout" => cfg.handshake_timeout = kdl_secs(node, "handshake_timeout")?,
                "stream_idle_timeout" => {
                    cfg.stream_idle_timeout = kdl_secs(node, "stream_idle_timeout")?
                }
                "max_connection_duration" => {
                    cfg.max_conn_duration = kdl_secs(node, "max_connection_duration")?
                }
                "max_udp_datagram_size" => {
                    cfg.max_udp_datagram = kdl_usize(node, "max_udp_datagram_size", 64)?
                }
                "max_udp_bytes" => cfg.max_udp_bytes = kdl_u64(node, "max_udp_bytes", 1024)?,
                "max_udp_packets" => cfg.max_udp_packets = kdl_u64(node, "max_udp_packets", 1)?,
                "max_ws_message" => cfg.max_ws_message = kdl_usize(node, "max_ws_message", 2048)?,
                "motd" => cfg.motd = kdl_opt_string(node, "motd")?,
                "allowed_origins" => cfg.allowed_origins = kdl_strings(node, "allowed_origins")?,
                "frame_ancestors" => cfg.frame_ancestors = kdl_opt_string(node, "frame_ancestors")?,
                "auth" => {
                    let user = kdl_auth_field(node, "user");
                    let pass = kdl_auth_field(node, "password");
                    let key = kdl_auth_field(node, "key_hex");
                    key_user = kdl_auth_field(node, "key_user");
                    let (pw, k) = auth_config(user, pass, key)?;
                    password = pw;
                    key_hex = k;
                }
                other => return Err(format!("unknown config node `{other}`")),
            }
        }
        cfg.password = password;
        cfg.key_hex = key_hex;
        if let Some(ku) = key_user {
            cfg.key_user = ku;
        }
        Ok(cfg)
    }
}

fn kdl_args(node: &KdlNode) -> &[KdlValue] {
    &node.args
}

fn kdl_string(node: &KdlNode, name: &str) -> Result<String, String> {
    kdl_opt_string(node, name)?.ok_or_else(|| format!("`{name}` expects a string"))
}

fn kdl_opt_string(node: &KdlNode, name: &str) -> Result<Option<String>, String> {
    match kdl_args(node).first() {
        None => Ok(None),
        Some(KdlValue::Str(s)) if !s.is_empty() => Ok(Some(s.clone())),
        Some(_) => Err(format!("`{name}` expects a non-empty string")),
    }
}

fn kdl_strings(node: &KdlNode, name: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for arg in kdl_args(node) {
        match arg {
            KdlValue::Str(s) if !s.is_empty() => out.push(s.clone()),
            _ => return Err(format!("`{name}` expects strings")),
        }
    }
    Ok(out)
}

fn kdl_int(node: &KdlNode, name: &str, min: i128) -> Result<i128, String> {
    match kdl_args(node).first() {
        Some(KdlValue::Num(n)) if n.is_finite() && n.fract() == 0.0 => {
            let i = *n as i128;
            if i >= min {
                Ok(i)
            } else {
                Err(format!("`{name}` expects an integer >= {min}"))
            }
        }
        _ => Err(format!("`{name}` expects an integer >= {min}")),
    }
}

fn kdl_usize(node: &KdlNode, name: &str, min: usize) -> Result<usize, String> {
    usize::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

fn kdl_u16(node: &KdlNode, name: &str, min: u16) -> Result<u16, String> {
    u16::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

fn out_of_range(name: &str) -> String {
    format!("`{name}` is out of range")
}

fn kdl_u64(node: &KdlNode, name: &str, min: u64) -> Result<u64, String> {
    u64::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

fn kdl_secs(node: &KdlNode, name: &str) -> Result<Duration, String> {
    Ok(Duration::from_secs(kdl_u64(node, name, 1)?))
}

fn kdl_auth_field(node: &KdlNode, key: &str) -> Option<String> {
    for child in &node.children {
        if child.name == key {
            if let Some(KdlValue::Str(s)) = kdl_args(child).first() {
                if !s.is_empty() {
                    return Some(s.clone());
                }
            }
        }
    }
    if let Some(KdlValue::Str(s)) = node.prop(key) {
        if !s.is_empty() {
            return Some(s.clone());
        }
    }
    None
}

pub struct AuthPenalty {
    fails: u32,
    blocked_until: Option<Instant>,
    last: Instant,
}

const AUTH_FAIL_THRESHOLD: u32 = 10;

const AUTH_PENALTY_CAP: usize = 8192;

const AUTH_PENALTY_IDLE: Duration = Duration::from_secs(900);

fn prune_auth_penalty(m: &mut std::collections::HashMap<std::net::IpAddr, AuthPenalty>) {
    let now = Instant::now();
    m.retain(|_, p| now.saturating_duration_since(p.last) < AUTH_PENALTY_IDLE);
}

pub struct Shared {
    pub cfg: Arc<Config>,
    pub dest: policy::DestinationPolicy,
    pub active: AtomicUsize,
    pub throttled_streams: AtomicU64,
    pub password: Option<PasswordAuth>,
    pub per_ip: Mutex<std::collections::HashMap<std::net::IpAddr, usize>>,
    pub server_queued: Arc<AtomicU64>,
    pub live_streams: AtomicUsize,
    pub auth_penalty: Mutex<std::collections::HashMap<std::net::IpAddr, AuthPenalty>>,
}

impl Shared {
    pub fn new(cfg: Config) -> Arc<Self> {
        let password = cfg
            .password
            .as_ref()
            .map(|(u, p)| PasswordAuth::new(true, vec![(u.clone(), p.clone())]));
        Arc::new(Self {
            cfg: Arc::new(cfg),
            dest: policy::DestinationPolicy::default(),
            active: AtomicUsize::new(0),
            throttled_streams: AtomicU64::new(0),
            password,
            per_ip: Mutex::new(std::collections::HashMap::new()),
            server_queued: Arc::new(AtomicU64::new(0)),
            live_streams: AtomicUsize::new(0),
            auth_penalty: Mutex::new(std::collections::HashMap::new()),
        })
    }

    pub fn reserve_stream_slot(&self) -> bool {
        let prev = self.live_streams.fetch_add(1, Ordering::Relaxed);
        if prev >= MAX_OPEN_STREAMS {
            self.live_streams.fetch_sub(1, Ordering::Relaxed);
            return false;
        }
        true
    }

    pub fn release_stream_slot(&self) {
        let mut cur = self.live_streams.load(Ordering::Relaxed);
        while cur > 0 {
            match self.live_streams.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return,
                Err(actual) => cur = actual,
            }
        }
    }

    fn auth_required(&self) -> bool {
        self.password.is_some() || self.cfg.key_hex.is_some()
    }

    pub fn auth_refused(&self, ip: &std::net::IpAddr) -> bool {
        self.auth_penalty
            .lock()
            .map(|m| {
                m.get(ip)
                    .and_then(|p| p.blocked_until)
                    .is_some_and(|t| Instant::now() < t)
            })
            .unwrap_or(false)
    }

    pub fn auth_fail(&self, ip: &std::net::IpAddr) {
        if let Ok(mut m) = self.auth_penalty.lock() {
            if m.len() >= AUTH_PENALTY_CAP {
                prune_auth_penalty(&mut m);
            }
            let now = Instant::now();
            let p = m.entry(*ip).or_insert(AuthPenalty {
                fails: 0,
                blocked_until: None,
                last: now,
            });
            p.fails += 1;
            p.last = now;
            if p.fails >= AUTH_FAIL_THRESHOLD {
                let steps = (p.fails - AUTH_FAIL_THRESHOLD).min(5);
                let block = Duration::from_secs(30) * (1u32 << steps);
                p.blocked_until = Some(now + block.min(Duration::from_secs(600)));
            }
        }
    }

    pub fn auth_ok(&self, ip: &std::net::IpAddr) {
        if let Ok(mut m) = self.auth_penalty.lock() {
            m.remove(ip);
        }
    }
}

struct ConnGuard(Arc<Shared>, Option<std::net::IpAddr>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
        if let Some(ip) = self.1 {
            if let Ok(mut m) = self.0.per_ip.lock() {
                if let Some(c) = m.get_mut(&ip) {
                    *c -= 1;
                    if *c == 0 {
                        m.remove(&ip);
                    }
                }
            }
        }
    }
}
fn reserve_slot(sh: &Arc<Shared>, ip: &std::net::IpAddr) -> bool {
    let mut cur = sh.active.load(Ordering::SeqCst);
    loop {
        if cur >= sh.cfg.max_connections {
            return false;
        }
        match sh
            .active
            .compare_exchange(cur, cur + 1, Ordering::SeqCst, Ordering::SeqCst)
        {
            Ok(_) => break,
            Err(c) => cur = c,
        }
    }
    let mut ok = true;
    if let Ok(mut m) = sh.per_ip.lock() {
        let n = m.entry(*ip).or_insert(0);
        *n += 1;
        if sh.cfg.max_connections_per_ip > 0 && *n > sh.cfg.max_connections_per_ip {
            *n -= 1;
            ok = false;
        }
    }
    if !ok {
        sh.active.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    true
}

fn trusted_forwarded_ip(headers: &HeaderMap, hops: usize) -> Option<std::net::IpAddr> {
    // penalty bucket or box another IP.
    let xff = headers.get("x-forwarded-for")?.to_str().ok()?;
    let parts: Vec<&str> = xff.split(',').map(str::trim).collect();
    if hops == 0 || parts.len() < hops {
        return None;
    }
    parts[parts.len() - hops].parse().ok()
}

fn percent_decode(path: &str) -> String {
    let b = path.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn sensitive_path(path: &str) -> bool {
    percent_decode(path).split('/').any(|seg| {
        seg.starts_with('.')
            || seg == "Cargo.toml"
            || seg == "Cargo.lock"
            || seg == "target"
            || seg == ".git"
    })
}

async fn deny_sensitive(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if sensitive_path(path) {
        tracing::debug!(path, "static request refused");
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

const ENGINE_BYPASS_NOTICE: &str = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>Zeolite engine route</title></head>\n<body style=\"font: 14px/1.5 system-ui, sans-serif; color: #222; margin: 3rem auto; max-width: 34rem;\">\n<h1>Zeolite engine route</h1>\n<p>This address is a route of the Zeolite browsing engine and loads\nthrough the engine itself. The browser reached it without the\nengine (for example from a frame whose sandbox attribute removes\nsame-origin access, or after the engine was removed), so the\ndocument cannot be shown here.</p>\n<p>Open the address in a page controlled by the engine, or give the\nembedding frame same-origin access.</p>\n</body></html>\n";

async fn engine_bypass_notice() -> Response {
    (
        StatusCode::NOT_FOUND,
        [("cache-control", "no-store")],
        Html(ENGINE_BYPASS_NOTICE),
    )
        .into_response()
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut nbits = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            out.push((buf >> nbits) as u8);
        }
    }
    if nbits >= 6 {
        return None; // dangling partial byte: not valid b64u
    }
    Some(out)
}

fn navset_handle(h: &str) -> bool {
    !h.is_empty()
        && h.len() <= 4096
        && h.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn navset_tail_ok(t: &str) -> bool {
    t.starts_with('/')
        && !t.starts_with("//")
        // browsers read "/\\host" as protocol-relative: open redirect
        && !t.starts_with("/\\")
        && t.len() <= 8192
        // 0x21..=0x7e: no controls, no DEL, no non-ASCII
        && t.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

fn navset_parts(q: &str) -> Option<(&str, String)> {
    let mut h = "";
    let mut u = "";
    for part in q.split('&') {
        if let Some(v) = part.strip_prefix("h=") {
            h = v;
        } else if let Some(v) = part.strip_prefix("u=") {
            u = v;
        }
    }
    if !navset_handle(h) {
        return None;
    }
    let tail = b64url_decode(u)
        .and_then(|b| String::from_utf8(b).ok())
        .filter(|t| navset_tail_ok(t))?;
    Some((h, tail))
}

async fn zl_navset(RawQuery(q): RawQuery) -> Response {
    let q = q.unwrap_or_default();
    let Some((_handle, tail)) = navset_parts(&q) else {
        return (StatusCode::NOT_FOUND, "bad navset").into_response();
    };
    let Ok(location) = axum::http::HeaderValue::from_str(&tail) else {
        return (StatusCode::NOT_FOUND, "bad navset").into_response();
    };
    axum::response::Response::builder()
        .status(StatusCode::FOUND)
        .header(axum::http::header::LOCATION, location)
        .body(axum::body::Body::empty())
        .unwrap_or_else(|_| (StatusCode::NOT_FOUND, "bad navset").into_response())
}

pub fn build_app(shared: Arc<Shared>) -> Router {
    tracing::info!("wisp upstream DNS: {}", crate::dns::mode_description());
    let static_dir = shared.cfg.static_dir.clone();
    let frame_ancestors = shared.cfg.frame_ancestors.clone();
    Router::new()
        .route("/wisp/", get(wisp_handler))
        .route("/j/{*rest}", get(engine_bypass_notice))
        .route("/__zl_nav__/{*rest}", get(engine_bypass_notice))
        .route("/__zl_prel__/{*rest}", get(engine_bypass_notice))
        .route("/__zl_navh__/{*rest}", get(engine_bypass_notice))
        // the SW itself answers /zlsw/navset when controlling.
        .route("/zlsw/navset", get(zl_navset))
        .fallback_service(
            tower_http::services::ServeDir::new(static_dir).append_index_html_on_directories(true),
        )
        .layer(middleware::from_fn(deny_sensitive))
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            // clone per request: the async block moves its captures
            let frame_ancestors = frame_ancestors.clone();
            async move {
                let path = req.uri().path().to_owned();
                let mut resp = next.run(req).await;
                resp.headers_mut().insert(
                    "x-content-type-options",
                    axum::http::HeaderValue::from_static("nosniff"),
                );
                if path == "/sw.js" {
                    resp.headers_mut().insert(
                        "service-worker-allowed",
                        axum::http::HeaderValue::from_static("/"),
                    );
                    resp.headers_mut().insert(
                        "cache-control",
                        axum::http::HeaderValue::from_static("no-cache"),
                    );
                }
                if let Some(fa) = &frame_ancestors {
                    if let Ok(v) =
                        axum::http::HeaderValue::from_str(&format!("frame-ancestors {fa}"))
                    {
                        resp.headers_mut().insert("content-security-policy", v);
                    }
                }
                resp
            }
        }))
        .with_state(shared)
}

pub async fn wisp_handler(
    State(sh): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
    headers: HeaderMap,
) -> Response {
    // CSWSH guard: with ZL_ALLOWED_ORIGINS set, Origin must match

    // clients' origins.
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        let host = headers
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let origin_host = origin
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let allowed = sh
            .cfg
            .allowed_origins
            .iter()
            .any(|a| a.eq_ignore_ascii_case(origin))
            || (sh.cfg.allowed_origins.is_empty() && origin_host.eq_ignore_ascii_case(host));
        if !allowed {
            tracing::warn!(origin, "wisp upgrade refused: origin not allowed");
            return StatusCode::FORBIDDEN.into_response();
        }
    }

    // is read directly from the upgrade request.
    let v2 = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ps| ps.split(',').any(|p| p.trim().eq_ignore_ascii_case("wisp")));

    // actually starts, so failed upgrades never leak a slot.
    if sh.active.load(Ordering::SeqCst) >= sh.cfg.max_connections {
        tracing::warn!("connection limit hit; refusing upgrade");
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let ip = if sh.cfg.trusted_proxy_hops > 0 {
        trusted_forwarded_ip(&headers, sh.cfg.trusted_proxy_hops).unwrap_or_else(|| peer.ip())
    } else {
        peer.ip()
    };

    // behind a reverse proxy the resolved client wins; XFF is only trusted
    // for trusted_proxy_hops, so this is still an address the client cannot pick.
    let client_ip = ip;
    if sh.cfg.max_connections_per_ip > 0 {
        let n = sh
            .per_ip
            .lock()
            .map(|m| *m.get(&ip).unwrap_or(&0))
            .unwrap_or(0);
        if n >= sh.cfg.max_connections_per_ip {
            tracing::warn!(%ip, "per-IP connection limit hit; refusing upgrade");
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
    }
    tracing::info!(v2, "wisp connection opened");
    let max = sh.cfg.max_ws_message;
    // Echo the client-offered wisp subprotocol on v1 handshakes

    let echo = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .and_then(|ps| {
            ps.split(',')
                .map(str::trim)
                .find(|p| !p.is_empty() && !p.eq_ignore_ascii_case("wisp"))
        });
    let upgrade = if v2 {
        ws.protocols(["wisp"])
    } else if let Some(protocol) = echo {
        ws.protocols([protocol.to_owned()])
    } else {
        ws
    };
    upgrade
        .max_message_size(max)
        .on_upgrade(move |socket| async move {
            if !reserve_slot(&sh, &ip) {
                tracing::warn!(%ip, "connection limit hit at upgrade; refusing");
                return;
            }
            let _guard = ConnGuard(sh.clone(), Some(ip));
            wisp_session(socket, v2, sh, client_ip).await;
            tracing::info!("wisp connection closed");
        })
}

#[derive(Debug)]
enum AuthState {
    NotRequired,
    Ok,
    Reject(CloseReason),
}

fn check_auth(
    shared: &Shared,
    keyauth: Option<&KeyAuth>,
    common: &[(ExtensionId, Vec<u8>)],
) -> AuthState {
    let mut need_password = shared.password.is_some();

    // offers the extension must not dodge it.
    let mut need_key = shared.cfg.key_hex.is_some();
    for (id, meta) in common {
        match id {
            ExtensionId::PasswordAuth => {
                need_password = false;
                if let Some(pw) = &shared.password {
                    if !pw.verify_payload(meta) {
                        return AuthState::Reject(CloseReason::AuthBadCredentials);
                    }
                }
            }
            ExtensionId::KeyAuth => {
                if let Some(ka) = keyauth {
                    need_key = false;
                    if !ka.verify_payload(meta) {
                        return AuthState::Reject(CloseReason::AuthBadSignature);
                    }
                }
            }
            _ => {}
        }
    }
    if need_password || need_key {
        return AuthState::Reject(CloseReason::AuthRequired);
    }
    AuthState::Ok
}

fn key_from_hex(hex: &str) -> Option<ed25519_dalek::VerifyingKey> {
    let bytes = hex_decode(hex)?;
    let arr: [u8; 32] = bytes.try_into().ok()?;
    ed25519_dalek::VerifyingKey::from_bytes(&arr).ok()
}

fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    let b = hex.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    // Byte-sliced chunks, never str slicing: `&hex[i..i + 2]` panicked

    b.chunks(2)
        .map(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok())
        .collect()
}

fn auth_ok(shared: &Shared, verified: bool) -> AuthState {
    if !shared.auth_required() {
        return AuthState::NotRequired;
    }
    if !verified {
        return AuthState::Reject(CloseReason::AuthRequired);
    }
    AuthState::Ok
}

struct Session {
    shared: Arc<Shared>,
    ws_tx: WsTx,
    streams: std::collections::HashMap<u32, StreamEntry>,
    next_sweep: Instant,
}

impl Session {
    fn reap_finished(&mut self) {
        // queue; settle here so the server-wide count stays honest.
        let shared = self.shared.clone();
        self.streams.retain(|_, e| {
            if e.task.is_finished() {
                e.budget.settle();
                // the finished relay releases its slot.
                shared.release_stream_slot();
                false
            } else {
                true
            }
        });
    }

    fn close_stream(&mut self, stream_id: u32) -> bool {
        match self.streams.remove(&stream_id) {
            Some(e) => {
                // hand the queued bytes back with the task.
                e.budget.settle();
                // the removed entry releases its slot.
                self.shared.release_stream_slot();
                e.task.abort();
                tracing::info!(stream_id, kind = ?e.kind, "stream closed");
                true
            }
            None => false,
        }
    }

    fn sweep(&mut self) {
        self.reap_finished();
        let idle = self.shared.cfg.stream_idle_timeout;
        let mut kill: Vec<u32> = Vec::new();
        for (id, e) in &self.streams {
            let idle_for = e.last_active.lock().map(|t| t.elapsed()).unwrap_or(idle);
            if idle_for > idle {
                tracing::info!(stream_id = *id, "stream idle timeout");
                kill.push(*id);
                continue;
            }
            if e.kind == StreamKind::Udp {
                let bytes = e.udp_bytes.load(Ordering::Relaxed);
                let packets = e.udp_packets.load(Ordering::Relaxed);
                if bytes > self.shared.cfg.max_udp_bytes
                    || packets > self.shared.cfg.max_udp_packets
                {
                    tracing::warn!(stream_id = *id, bytes, packets, "udp budget exceeded");
                    kill.push(*id);
                }
            }
        }
        for id in kill {
            self.close_stream(id);
        }
    }
}

async fn wisp_session(
    socket: WebSocket,
    v2: bool,
    shared: Arc<Shared>,

    // key on an address the client cannot choose.
    peer_ip: std::net::IpAddr,
) {
    if shared.auth_refused(&peer_ip) {
        tracing::warn!(%peer_ip, "wisp session refused: auth penalty active");
        return;
    }
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(128);

    // stops reading, relay tasks park here instead of buffering.
    tokio::spawn(async move {
        while let Some(msg) = ws_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    // MOTD/password/key auth only when configured. The KeyAuth instance

    let keyauth: Option<KeyAuth> = shared
        .cfg
        .key_hex
        .as_deref()
        .and_then(key_from_hex)
        .map(|vk| KeyAuth::new(true, vec![(shared.cfg.key_user.clone(), vk)]));
    let mut server_exts: Vec<(ExtensionId, Vec<u8>)> = vec![(ExtensionId::Udp, Vec::new())];
    if let Some(m) = &shared.cfg.motd {
        server_exts.push((ExtensionId::Motd, motd_server(m)));
    }
    if shared.password.is_some() {
        server_exts.push((ExtensionId::PasswordAuth, password_auth_server(true)));
    }
    if let Some(ka) = &keyauth {
        server_exts.push((ExtensionId::KeyAuth, ka.info_metadata()));
    }

    let mut handshake = ServerHandshake::new(server_exts);
    let mut sess = Session {
        shared: shared.clone(),
        ws_tx: ws_tx.clone(),
        streams: std::collections::HashMap::new(),
        next_sweep: Instant::now() + Duration::from_secs(5),
    };
    let deadline = Instant::now() + shared.cfg.max_conn_duration;

    // whole connection duration.
    let handshake_deadline = Instant::now() + shared.cfg.handshake_timeout;
    let mut draining_since: Option<Instant> = None;
    let mut handshake_done = false;
    let mut auth_verified = false;

    for pkt in handshake.opening_packets(v2) {
        if send_packet(&ws_tx, &pkt).await.is_err() {
            return;
        }
    }
    if !v2 {
        // honour the (default-off) v1 auth switch.
        handshake_done = true;
        match auth_ok(&shared, false) {
            AuthState::Reject(reason) => {
                let _ = send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                tracing::warn!(?reason, "v1 connection rejected: auth required");
                shared.auth_fail(&peer_ip);
                return;
            }
            AuthState::NotRequired | AuthState::Ok => {}
        }
    }

    loop {
        if draining_since.is_none() && Instant::now() > deadline {
            tracing::info!(
                "max connection duration reached: refusing new streams, draining existing ones"
            );
            draining_since = Some(Instant::now());
        }
        if let Some(since) = draining_since {
            if sess.streams.is_empty() || Instant::now() > since + DRAIN_GRACE {
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id: 0,
                        reason: CloseReason::Throttled,
                    },
                )
                .await;
                tracing::info!(
                    streams = sess.streams.len(),
                    "connection closed after drain"
                );
                break;
            }
        }
        // Periodic lifecycle sweep interleaved with socket reads.
        let msg = tokio::select! {
            m = ws_stream.next() => match m {
                Some(Ok(m)) => m,
                Some(Err(_)) | None => break,
            },
            // drop the connection when the handshake stalls.
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(handshake_deadline)),
                if !handshake_done =>
            {
                tracing::warn!("handshake timeout: dropping connection");
                break;
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(sess.next_sweep)) => {
                sess.sweep();
                sess.next_sweep = Instant::now() + Duration::from_secs(5);
                continue;
            }
        };
        let data = match msg {
            Message::Binary(b) => b,
            Message::Close(_) => break,
            _ => continue, // text/ping/pong: not part of the wisp protocol
        };
        let mut buf = BytesMut::from(&data[..]);
        let frame = match Frame::decode(&mut buf) {
            Ok(Some(f)) => f,
            _ => {
                tracing::warn!("protocol failure: invalid frame, dropping connection");
                break;
            }
        };
        // wire layout differs per protocol version

        let parsed = if v2 {
            frame.parse_packet()
        } else {
            frame.parse_packet_v1()
        };
        let pkt = match parsed {
            Ok(p) => p,
            Err(e) => {
                if !handshake_done {
                    let _ = send_packet(
                        &ws_tx,
                        &wisp_core::handshake_reject(CloseReason::InvalidInfo),
                    )
                    .await;
                }
                tracing::warn!(%e, "protocol failure: malformed packet");
                break;
            }
        };

        if !handshake_done {
            match pkt.stream_id() {
                0 => {}
                _ => {
                    tracing::warn!("protocol failure: traffic before handshake completion");
                    let _ = send_packet(
                        &ws_tx,
                        &wisp_core::handshake_reject(CloseReason::InvalidInfo),
                    )
                    .await;
                    break;
                }
            }
            match handshake.handle(&pkt) {
                Ok(Some(reply)) => {
                    if !auth_verified && shared.auth_required() {
                        match check_auth(&shared, keyauth.as_ref(), &handshake.client_extensions())
                        {
                            AuthState::Reject(reason) => {
                                let _ =
                                    send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                                tracing::warn!(?reason, "handshake rejected: auth");
                                shared.auth_fail(&peer_ip);
                                return;
                            }
                            AuthState::NotRequired | AuthState::Ok => {
                                auth_verified = true;
                            }
                        }
                    }
                    if send_packet(&ws_tx, &reply).await.is_err() {
                        return;
                    }
                    handshake_done = true;
                    shared.auth_ok(&peer_ip);
                    tracing::info!(version = ?handshake.version(), "handshake complete");
                }
                Ok(None) => {
                    if shared.auth_required() && !auth_verified {
                        let _ = send_packet(
                            &ws_tx,
                            &wisp_core::handshake_reject(CloseReason::AuthRequired),
                        )
                        .await;
                        tracing::warn!("handshake rejected: auth required, none offered");
                        shared.auth_fail(&peer_ip);
                        return;
                    }
                    handshake_done = true;
                    shared.auth_ok(&peer_ip);
                    tracing::info!(version = ?handshake.version(), "handshake complete");
                }
                Err(reason) => {
                    let _ = send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                    tracing::warn!(?reason, "handshake rejected");
                    break;
                }
            }
            continue;
        }

        match pkt {
            Packet::Connect {
                stream_id,
                kind,
                port,
                hostname,
            } => {
                sess.reap_finished();
                if draining_since.is_some() {
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "draining after max duration: CONNECT throttled, client should reconnect"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                if sess.streams.contains_key(&stream_id) {
                    tracing::warn!(stream_id, "protocol failure: duplicate CONNECT");
                    continue;
                }
                if wisp_core::validate_connect(&Packet::Connect {
                    stream_id,
                    kind,
                    port,
                    hostname: hostname.clone(),
                })
                .is_err()
                {
                    tracing::warn!(stream_id, "protocol failure: invalid CONNECT");
                    if stream_id != 0 {
                        let _ = send_packet(
                            &ws_tx,
                            &Packet::Close {
                                stream_id,
                                reason: CloseReason::InvalidInfo,
                            },
                        )
                        .await;
                    }
                    continue;
                }
                if let AuthState::Reject(reason) = auth_ok(&shared, auth_verified) {
                    let _ = send_packet(&ws_tx, &Packet::Close { stream_id, reason }).await;
                    continue;
                }
                if sess.streams.len() >= shared.cfg.max_streams_per_conn {
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "resource limit: max streams per connection"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                // server-wide stream cap: one slot per relay.
                if !shared.reserve_stream_slot() {
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "resource limit: max open streams server-wide"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                match kind {
                    StreamKind::Tcp => {
                        spawn_tcp_relay(&mut sess, stream_id, port, hostname, v2).await
                    }
                    StreamKind::Udp => spawn_udp_relay(&mut sess, stream_id, port, hostname).await,
                }
            }
            Packet::Data { stream_id, payload } => {
                let mut throttled = false;
                if let Some(entry) = sess.streams.get(&stream_id) {
                    if entry.kind == StreamKind::Udp && payload.len() > shared.cfg.max_udp_datagram
                    {
                        // Oversized datagrams are dropped, not fatal.
                        continue;
                    }
                    if !entry.budget.charge(payload.len()) {
                        throttled = true;
                    } else {
                        match entry.input.try_send(payload) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Full(_)) => throttled = true,
                            Err(mpsc::error::TrySendError::Closed(_)) => {}
                        }
                    }
                }
                if throttled {
                    let throttled_streams =
                        shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled_streams,
                        "stream input over budget: closing Throttled"
                    );
                    sess.close_stream(stream_id);
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                }
            }
            Packet::Continue {
                stream_id,
                buffer_remaining,
            } => {
                if stream_id == 0 {
                    continue; // handshake window update: nothing to do
                }
                if let Some(entry) = sess.streams.get(&stream_id) {
                    if entry.kind == StreamKind::Tcp {
                        entry.window.grant(buffer_remaining);
                    }
                }
            }
            Packet::Close { stream_id, .. } => {
                if stream_id == 0 {
                    break; // whole connection
                }
                sess.reap_finished();
                if sess.close_stream(stream_id) {
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Voluntary,
                        },
                    )
                    .await;
                }
            }
            Packet::Info { stream_id, .. } => {
                tracing::warn!(stream_id, "protocol failure: INFO after handshake");
                break;
            }
        }
    }

    // tasks close their sockets; nothing leaks.
    for (_, e) in sess.streams.drain() {
        // settle the budget before dropping the entry.
        e.budget.settle();
        // release the stream slot with the entry.
        shared.release_stream_slot();
        e.task.abort();
    }
}

fn upstream_write_timeout() -> Duration {
    if cfg!(test) {
        Duration::from_secs(2)
    } else {
        Duration::from_secs(30)
    }
}

enum Drain {
    Credited,
    InputClosed,
    WriteFailed,
}

#[allow(clippy::too_many_arguments)] // reads and writes need their halves
async fn drain_until_credited(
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

async fn connect_with_drain<T, F>(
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
async fn tcp_relay_loop(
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

async fn spawn_tcp_relay(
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
async fn udp_relay_loop(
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
                    if bytes_ctr.load(Ordering::Relaxed) > max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) > max_packets
                    {
                        continue;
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
                    if dgram.len() > max_dgram
                        || bytes_ctr.load(Ordering::Relaxed) > max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) > max_packets
                    {
                        budget.discharge(dgram.len());
                        continue;
                    }
                    match sock.send(&dgram).await {
                        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                            // the datagram never left: release its budget
                            budget.discharge(dgram.len());
                            continue;
                        }
                        Err(_) => break,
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

async fn spawn_udp_relay(sess: &mut Session, stream_id: u32, port: u16, hostname: String) {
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

pub async fn send_packet(tx: &WsTx, pkt: &Packet) -> Result<(), mpsc::error::SendError<Message>> {
    let Ok(frame) = encode_packet(pkt) else {
        tracing::warn!("dropping wisp packet with oversized hostname");
        return Ok(());
    };
    let mut out = BytesMut::with_capacity(5 + frame.payload.len());
    frame.encode_into(&mut out);
    tx.send(Message::Binary(out.to_vec().into())).await
}

pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}

#[cfg(test)]
mod tests;
