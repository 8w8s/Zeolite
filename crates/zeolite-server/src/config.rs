use crate::*;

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
    pub auto_tune: bool,
    pub max_connections_explicit: bool,
    pub max_streams_explicit: bool,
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
            max_ws_message: 16 * 1024 * 1024,
            motd: None,
            password: None,
            key_hex: None,
            key_user: "user".into(),
            allowed_origins: Vec::new(),
            frame_ancestors: None,
            auto_tune: false,
            max_connections_explicit: false,
            max_streams_explicit: false,
        }
    }
}

pub(crate) fn env_num<T>(name: &str, default: T, min: T) -> T
where
    T: std::str::FromStr + PartialOrd + Copy,
{
    let v = std::env::var(name).ok().and_then(|s| s.parse().ok());
    match v {
        Some(n) if n >= min => n,
        _ => default,
    }
}

pub(crate) fn env_secs(name: &str, default: u64) -> Duration {
    Duration::from_secs(env_num(name, default, 1))
}

pub(crate) type AuthConfig = (Option<(String, String)>, Option<String>);

pub(crate) fn auth_config(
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
        if let Ok(v) = std::env::var("ZL_AUTO_TUNE") {
            let v = v.trim().to_ascii_lowercase();
            cfg.auto_tune = matches!(v.as_str(), "1" | "true" | "yes" | "on");
        }
        let (password, key_hex) = auth_config(user, pass, key)?;
        cfg.password = password;
        cfg.key_hex = key_hex;
        Ok(cfg)
    }

    pub fn apply_auto_tune(&mut self) -> Option<usize> {
        if !self.auto_tune {
            return None;
        }
        let cores = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        if !self.max_connections_explicit && std::env::var("MAX_CONNECTIONS").is_err() {
            self.max_connections = self.max_connections.max(cores.saturating_mul(256));
        }
        if !self.max_streams_explicit && std::env::var("MAX_STREAMS_PER_CONNECTION").is_err() {
            self.max_streams_per_conn = cores
                .saturating_mul(128)
                .clamp(self.max_streams_per_conn, 1024);
        }
        Some(cores)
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
                "max_connections" => {
                    cfg.max_connections = kdl_usize(node, "max_connections", 1)?;
                    cfg.max_connections_explicit = true;
                }
                "max_connections_per_ip" => {
                    cfg.max_connections_per_ip = kdl_usize(node, "max_connections_per_ip", 0)?
                }
                "trusted_proxy_hops" => {
                    cfg.trusted_proxy_hops = kdl_usize(node, "trusted_proxy_hops", 0)?
                }
                "max_streams_per_connection" => {
                    cfg.max_streams_per_conn = kdl_usize(node, "max_streams_per_connection", 1)?;
                    cfg.max_streams_explicit = true;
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

pub(crate) fn kdl_args(node: &KdlNode) -> &[KdlValue] {
    &node.args
}

pub(crate) fn kdl_string(node: &KdlNode, name: &str) -> Result<String, String> {
    kdl_opt_string(node, name)?.ok_or_else(|| format!("`{name}` expects a string"))
}

pub(crate) fn kdl_opt_string(node: &KdlNode, name: &str) -> Result<Option<String>, String> {
    match kdl_args(node).first() {
        None => Ok(None),
        Some(KdlValue::Str(s)) if !s.is_empty() => Ok(Some(s.clone())),
        Some(_) => Err(format!("`{name}` expects a non-empty string")),
    }
}

pub(crate) fn kdl_strings(node: &KdlNode, name: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for arg in kdl_args(node) {
        match arg {
            KdlValue::Str(s) if !s.is_empty() => out.push(s.clone()),
            _ => return Err(format!("`{name}` expects strings")),
        }
    }
    Ok(out)
}

pub(crate) fn kdl_int(node: &KdlNode, name: &str, min: i128) -> Result<i128, String> {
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

pub(crate) fn kdl_usize(node: &KdlNode, name: &str, min: usize) -> Result<usize, String> {
    usize::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

pub(crate) fn kdl_u16(node: &KdlNode, name: &str, min: u16) -> Result<u16, String> {
    u16::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

pub(crate) fn out_of_range(name: &str) -> String {
    format!("`{name}` is out of range")
}

pub(crate) fn kdl_u64(node: &KdlNode, name: &str, min: u64) -> Result<u64, String> {
    u64::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

pub(crate) fn kdl_secs(node: &KdlNode, name: &str) -> Result<Duration, String> {
    Ok(Duration::from_secs(kdl_u64(node, name, 1)?))
}

pub(crate) fn kdl_auth_field(node: &KdlNode, key: &str) -> Option<String> {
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
