use crate::parse::{SameSite, SetCookie};
use crate::url::Origin;

pub const COOKIE_MAX_BYTES: usize = 4096;
pub const COOKIE_MAX_PER_DOMAIN: usize = 180;
pub const COOKIE_MAX_TOTAL: usize = 3300;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<SameSite>,
    pub expires: i64,
    pub created: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reject {
    Malformed,
    ControlCharacter,
    SameSiteNoneWithoutSecure,

    SecureFromInsecureOrigin,
    Domain,
    PrefixRequiresSecure,
    HostPrefixRequiresRoot,
    Size,
    HttpOnlyScriptWrite,

    SecureShadow,
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoreOutcome {
    Stored {
        cookie: Cookie,
        replaced: bool,
        evicted: Vec<Cookie>,
    },
    Deleted {
        cookie: Option<Cookie>,
    },
    Noop,
    Rejected(Reject),
}

fn looks_like_ip(host: &str) -> bool {
    host.bytes().filter(|b| *b == b'.').count() == 3
        && !host.is_empty()
        && host
            .split('.')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

pub fn domain_match(host: &str, domain: &str) -> bool {
    host == domain
        || (host.len() > domain.len()
            && host.ends_with(domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.'
            && !looks_like_ip(host))
}

fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "[::1]"
        || (looks_like_ip(host) && host.split('.').next() == Some("127"))
}

fn is_secure_origin(origin: &Origin) -> bool {
    origin.secure || is_loopback_host(&origin.host)
}

pub(crate) fn secure_connection(origin: &Origin) -> bool {
    is_secure_origin(origin)
}

fn default_path(req_path: &str) -> String {
    if !req_path.starts_with('/') {
        return "/".to_string();
    }
    let idx = req_path.rfind('/').unwrap_or(0);
    if idx == 0 {
        return "/".to_string();
    }
    req_path[..idx].to_string()
}

pub fn path_match(req_path: &str, cookie_path: &str) -> bool {
    cookie_path == "/"
        || req_path == cookie_path
        || (req_path.starts_with(cookie_path)
            && (cookie_path.ends_with('/')
                || req_path.as_bytes().get(cookie_path.len()) == Some(&b'/')))
}

pub(crate) fn same_identity(a: &Cookie, b: &Cookie) -> bool {
    a.name == b.name && a.domain == b.domain && a.host_only == b.host_only && a.path == b.path
}

pub(crate) fn order_key(c: &Cookie) -> (i64, i64) {
    (if c.expires == 0 { i64::MAX } else { c.expires }, c.created)
}

pub(crate) fn build_cookie<P>(
    origin: &Origin,
    sc: &SetCookie,
    now: i64,
    is_public_suffix: &P,
) -> Result<(Cookie, bool), Reject>
where
    P: Fn(&str) -> bool,
{
    let host = origin.host.as_str();
    if sc.same_site == Some(SameSite::None) && !sc.secure {
        return Err(Reject::SameSiteNoneWithoutSecure);
    }
    if sc.secure && !is_secure_origin(origin) {
        return Err(Reject::SecureFromInsecureOrigin);
    }
    let (mut domain, mut host_only) = match &sc.domain {
        Some(d) => (d.clone(), false),
        None => (host.to_string(), true),
    };
    let path = sc
        .path
        .clone()
        .unwrap_or_else(|| default_path(&origin.path));
    if !host_only {
        if is_public_suffix(&domain) {
            if domain != host {
                return Err(Reject::Domain);
            }
            host_only = true;
            domain = host.to_string();
        } else if !domain_match(host, &domain) || (!domain.contains('.') && domain != host) {
            return Err(Reject::Domain);
        }
    }

    let lname = sc.name.to_ascii_lowercase();
    if (lname.starts_with("__secure-") || lname.starts_with("__host-")) && !sc.secure {
        return Err(Reject::PrefixRequiresSecure);
    }
    if lname.starts_with("__host-") && (!host_only || sc.path.as_deref() != Some("/")) {
        return Err(Reject::HostPrefixRequiresRoot);
    }
    let is_deletion = match sc.max_age {
        Some(m) => m <= 0,
        None => sc.expires.is_some_and(|t| t <= now),
    };

    const COOKIE_AGE_LIMIT_S: i64 = 34_560_000;
    let expiry = sc
        .max_age
        .map(|m| now + m.clamp(-COOKIE_AGE_LIMIT_S, COOKIE_AGE_LIMIT_S) * 1000)
        .unwrap_or_else(|| {
            sc.expires
                .map(|t| t.min(now + COOKIE_AGE_LIMIT_S * 1000))
                .unwrap_or(0)
        });

    if !is_deletion && sc.name.len() + sc.value.len() > COOKIE_MAX_BYTES {
        return Err(Reject::Size);
    }
    let fresh = Cookie {
        name: sc.name.clone(),
        value: sc.value.clone(),
        domain,
        host_only,
        path,
        secure: sc.secure,
        http_only: sc.http_only,
        same_site: sc.same_site,
        expires: expiry,
        created: now,
    };
    Ok((fresh, is_deletion))
}
