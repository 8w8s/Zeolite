#[derive(Debug, Clone)]
pub enum Codec {
    Base64Url { prefix: String },

    PathMirror,

    Keyed { prefix: String, key: [u8; 16] },
}

pub fn decode_path(codec: &Codec, origin: &str, path: &str) -> Option<String> {
    let local = path.strip_prefix(origin).unwrap_or(path);
    match codec {
        Codec::PathMirror => {
            let rest = local.strip_prefix("/m/")?;
            Some(rest.to_string())
        }
        Codec::Keyed { prefix, key } => {
            let rest = local.strip_prefix(prefix.as_str())?;
            if let Some(d) = decode_tail(codec, rest) {
                return Some(d);
            }
            recover_tail(key, rest)
        }
        Codec::Base64Url { prefix } => {
            let rest = local.strip_prefix(prefix.as_str())?;
            decode_tail(codec, rest)
        }
    }
}

pub(crate) fn decode_tail(codec: &Codec, rest: &str) -> Option<String> {
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    let bytes = b64u_decode(&rest[..end])?;
    if bytes.len() >= 17 && bytes[0] == 1 {
        return match codec {
            Codec::Keyed { key, .. } => keyed_decode(key, &bytes),
            _ => None,
        };
    }
    let s = String::from_utf8(bytes).ok()?;
    if s.starts_with("http://") || s.starts_with("https://") {
        Some(s)
    } else {
        None
    }
}

pub(crate) fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >> 5 == 0b110 {
        2
    } else if b >> 4 == 0b1110 {
        3
    } else {
        4
    }
}

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn b64u_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).map_or(0, |b| *b as u32);
        let b2 = chunk.get(2).map_or(0, |b| *b as u32);
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64URL[(n >> 18) as usize & 63] as char);
        out.push(B64URL[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(B64URL[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(B64URL[n as usize & 63] as char);
        }
    }
    out
}

pub fn b64u_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }

    // exactly one valid encoding.
    if bits > 0 && (buf & ((1 << bits) - 1)) != 0 {
        return None;
    }
    Some(out)
}

fn sipround(state: &mut [u64; 4]) {
    state[0] = state[0].wrapping_add(state[1]);
    state[1] = state[1].rotate_left(13);
    state[1] ^= state[0];
    state[0] = state[0].rotate_left(32);
    state[2] = state[2].wrapping_add(state[3]);
    state[3] = state[3].rotate_left(16);
    state[3] ^= state[2];
    state[0] = state[0].wrapping_add(state[3]);
    state[3] = state[3].rotate_left(21);
    state[3] ^= state[0];
    state[2] = state[2].wrapping_add(state[1]);
    state[1] = state[1].rotate_left(17);
    state[1] ^= state[2];
    state[2] = state[2].rotate_left(32);
}

fn siphash24(key: &[u8; 16], msg: &[u8]) -> u64 {
    let k0 = u64::from_le_bytes(key[..8].try_into().unwrap());
    let k1 = u64::from_le_bytes(key[8..].try_into().unwrap());
    let mut v = [
        k0 ^ 0x736f_6d65_7073_6575,
        k1 ^ 0x646f_7261_6e64_6f6d,
        k0 ^ 0x6c79_6765_6e65_7261,
        k1 ^ 0x7465_6462_7974_6573,
    ];
    let mut i = 0;
    while i + 8 <= msg.len() {
        let m = u64::from_le_bytes(msg[i..i + 8].try_into().unwrap());
        v[3] ^= m;
        sipround(&mut v);
        sipround(&mut v);
        v[0] ^= m;
        i += 8;
    }
    let mut last = (msg.len() as u64) << 56;
    for (j, b) in msg[i..].iter().enumerate() {
        last |= (*b as u64) << (8 * j);
    }
    v[3] ^= last;
    sipround(&mut v);
    sipround(&mut v);
    v[0] ^= last;
    v[2] ^= 0xff;
    sipround(&mut v);
    sipround(&mut v);
    sipround(&mut v);
    sipround(&mut v);
    v[0] ^ v[1] ^ v[2] ^ v[3]
}

#[inline]
fn is_b64u(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-' || b == b'_'
}

fn keystream_block(key: &[u8; 16], iv: &[u8; 16], block: u32) -> [u8; 8] {
    let mut msg = [0u8; 21];
    msg[..16].copy_from_slice(iv);
    msg[16..20].copy_from_slice(&block.to_le_bytes());
    msg[20] = 3;
    siphash24(key, &msg).to_le_bytes()
}

pub fn parse_key(s: &str) -> Option<[u8; 16]> {
    b64u_decode(s)?.try_into().ok()
}

fn dest_mac(key: &[u8; 16], dest: &[u8], dom: u8) -> [u8; 8] {
    let mut msg = Vec::with_capacity(dest.len() + 1);
    msg.extend_from_slice(dest);
    msg.push(dom);
    siphash24(key, &msg).to_le_bytes()
}

pub(crate) fn keyed_token(key: &[u8; 16], dest: &[u8]) -> Vec<u8> {
    let mut iv = [0u8; 16];
    iv[..8].copy_from_slice(&dest_mac(key, dest, 1));
    iv[8..].copy_from_slice(&dest_mac(key, dest, 2));
    let mut out = Vec::with_capacity(dest.len() + 17);
    out.push(1);
    out.extend_from_slice(&iv);
    let mut ks = [0u8; 8];
    for (j, b) in dest.iter().enumerate() {
        if j & 7 == 0 {
            ks = keystream_block(key, &iv, (j >> 3) as u32);
        }
        out.push(b ^ ks[j & 7]);
    }
    out
}

pub(crate) fn b64u_decode_lenient(s: &str) -> Option<Vec<u8>> {
    let mut end = s.len();
    for (i, c) in s.char_indices() {
        if !c.is_ascii() || !is_b64u(c as u8) {
            end = i;
            break;
        }
    }
    b64u_decode(&s[..end])
}

fn recover_tail(key: &[u8; 16], rest: &str) -> Option<String> {
    let end = rest.find(['?', '#']).unwrap_or(rest.len());
    let tail = &rest[..end];
    let mut max_l = 0;
    let cap = tail.len().min(2048);
    while max_l < cap && is_b64u(tail.as_bytes()[max_l]) {
        max_l += 1;
    }
    if max_l < 23 {
        return None;
    }
    let bytes = b64u_decode_lenient(&tail[..max_l])?;
    if bytes.len() < 24 || bytes[0] != 1 {
        return None;
    }
    let iv: &[u8; 16] = bytes[1..17].try_into().ok()?;
    let ct = &bytes[17..];
    let ks0 = keystream_block(key, iv, 0);
    let mut gate = [0u8; 8];
    for b in 0..8 {
        gate[b] = ct.get(b).copied().unwrap_or(0) ^ ks0[b];
    }
    let g = String::from_utf8_lossy(&gate);
    if !g.starts_with("http://") && !g.starts_with("https://") {
        return None;
    }
    let mut d = vec![0u8; ct.len()];
    let mut ks = ks0;
    for (k, b) in ct.iter().enumerate() {
        if k > 0 && (k & 7) == 0 {
            ks = keystream_block(key, iv, (k >> 3) as u32);
        }
        d[k] = b ^ ks[k & 7];
    }
    let mut l = 23;
    while l <= max_l {
        if l % 4 != 1 {
            let cand_len = ((3 * l) >> 2) - 17;
            if cand_len <= d.len() {
                if let Ok(s) = std::str::from_utf8(&d[..cand_len]) {
                    if iv[..8] == dest_mac(key, s.as_bytes(), 1)
                        && iv[8..] == dest_mac(key, s.as_bytes(), 2)
                        && (s.starts_with("http://") || s.starts_with("https://"))
                    {
                        return Some(format!("{}{}{}", s, &tail[l..], &rest[end..]));
                    }
                }
            }
        }
        l += 1;
    }
    None
}

fn keyed_decode(key: &[u8; 16], token: &[u8]) -> Option<String> {
    if token.len() < 17 || token[0] != 1 {
        return None;
    }
    let iv: &[u8; 16] = token[1..17].try_into().ok()?;
    let ct = &token[17..];
    let mut dest = Vec::with_capacity(ct.len());
    let mut ks = [0u8; 8];
    for (j, b) in ct.iter().enumerate() {
        if j & 7 == 0 {
            ks = keystream_block(key, iv, (j >> 3) as u32);
        }
        dest.push(b ^ ks[j & 7]);
    }
    let s = String::from_utf8(dest).ok()?;
    if iv[..8] != dest_mac(key, s.as_bytes(), 1) || iv[8..] != dest_mac(key, s.as_bytes(), 2) {
        return None;
    }
    if !s.starts_with("http://") && !s.starts_with("https://") {
        return None;
    }
    Some(s)
}

pub(crate) fn is_scheme(s: &str) -> bool {
    let mut b = s.bytes();
    match b.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    b.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'.'))
}

fn split_authority(s: &str) -> (String, String, &str) {
    let auth_end = s.find(['/', '?', '#']).unwrap_or(s.len());
    let (auth, tail) = s.split_at(auth_end);
    let (userinfo, hostport) = match auth.rfind('@') {
        Some(i) => (&auth[..i + 1], &auth[i + 1..]),
        None => ("", auth),
    };
    (userinfo.to_string(), hostport.to_ascii_lowercase(), tail)
}

fn slashes_before_query(s: &str) -> String {
    let cut = s.find(['?', '#']).unwrap_or(s.len());
    let mut out = s[..cut].replace('\\', "/");
    out.push_str(&s[cut..]);
    out
}

fn normalize_tail(tail: &str) -> String {
    let t = if tail.starts_with('/') {
        tail.to_string()
    } else {
        format!("/{}", tail)
    };
    remove_dot_segments(&t)
}

pub fn resolve(url: &str, base: &str) -> String {
    // mirror the browser parser: strip tabs and newlines first
    let url: String = url
        .chars()
        .filter(|c| !matches!(*c, '\t' | '\n' | '\r'))
        .collect();
    let url = url.trim_matches(|c: char| c <= '\u{20}');
    if url.is_empty() || url.starts_with('#') {
        return url.to_string();
    }
    // Engine-local paths and other non-URLs pass through untouched.

    // 3986; anything else falls through to relative resolution.
    if let Some(ci) = url.find(':') {
        if is_scheme(&url[..ci]) {
            let sch = &url[..ci];

            // host matching drift.
            let slashes = url[ci + 1..]
                .bytes()
                .take_while(|b| *b == b'/' || *b == b'\\')
                .count();
            if (sch.eq_ignore_ascii_case("http") || sch.eq_ignore_ascii_case("https"))
                && slashes >= 1
            {
                let norm = slashes_before_query(&url[ci + 1 + slashes..]);
                let (userinfo, hostport, tail) = split_authority(norm.trim_start_matches('/'));
                let tail = normalize_tail(tail);
                return format!(
                    "{}://{}{}{}",
                    sch.to_ascii_lowercase(),
                    userinfo,
                    hostport,
                    tail
                );
            }
            return url.to_string();
        }
    }
    if url.starts_with("data:")
        || url.starts_with("blob:")
        || url.starts_with("javascript:")
        || url.starts_with("mailto:")
        || url.starts_with("tel:")
    {
        return url.to_string();
    }
    // Split base into scheme://host and path.
    let (scheme, rest) = match base.find("://") {
        Some(i) => (&base[..i + 3], &base[i + 3..]),
        None => return url.to_string(),
    };
    let (host, base_path) = match rest.find(['/', '?', '#']) {
        Some(i) if rest.as_bytes()[i] == b'/' => (&rest[..i], &rest[i..]),

        Some(i) => (&rest[..i], "/"),
        None => (rest, "/"),
    };
    let root = format!("{}{}", scheme, host);
    let special = scheme.eq_ignore_ascii_case("https://") || scheme.eq_ignore_ascii_case("http://");
    let rel = if special {
        slashes_before_query(url)
    } else {
        url.to_string()
    };
    if let Some(p) = rel.strip_prefix("//") {
        // Protocol-relative, with the same host normalization.
        let (userinfo, hostport, tail) = split_authority(p.trim_start_matches('/'));
        return format!("{}{}{}{}", scheme, userinfo, hostport, normalize_tail(tail));
    }
    if rel.starts_with('/') {
        return format!("{}{}", root, remove_dot_segments(&rel));
    }
    if rel.starts_with('?') {
        let p = base_path.split(['?', '#']).next().unwrap_or("/");
        return format!("{}{}{}", root, p, rel);
    }
    // Path-relative: WHATWG dot-segment elimination against the base's

    // preserved.
    let base_dir = base_path.split(['?', '#']).next().unwrap_or("/");
    let dir = match base_dir.rfind('/') {
        Some(i) => &base_dir[..i + 1],
        None => "/",
    };
    let merged = format!("{}{}", dir, rel);
    let path = remove_dot_segments(&merged);
    format!("{}{}", root, path)
}

fn dot_segment(seg: &str) -> Option<bool> {
    match seg.to_ascii_lowercase().as_str() {
        "." | "%2e" => Some(false),
        ".." | ".%2e" | "%2e." | "%2e%2e" => Some(true),
        _ => None,
    }
}

fn remove_dot_segments(tail: &str) -> String {
    let (path_part, suffix) = match tail.find(['?', '#']) {
        Some(i) => (&tail[..i], &tail[i..]),
        None => (tail, ""),
    };
    let parts: Vec<&str> = path_part.split('/').collect();
    let mut segs: Vec<&str> = Vec::new();
    for (i, seg) in parts.iter().enumerate() {
        let last = i + 1 == parts.len();

        // root marker, not a segment
        if i == 0 && seg.is_empty() {
            continue;
        }
        match dot_segment(seg) {
            Some(true) => {
                segs.pop();
                if last {
                    segs.push("");
                }
            }
            Some(false) => {
                if last {
                    segs.push("");
                }
            }
            None => segs.push(seg),
        }
    }
    let path = if segs.is_empty() {
        String::new()
    } else {
        format!("/{}", segs.join("/"))
    };
    format!("{}{}", path, suffix)
}

pub fn url_host(url: &str) -> Option<&str> {
    let idx = url.find("://")?;
    let rest = &url[idx + 3..];
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    let hostport = match authority.rfind('@') {
        Some(i) => &authority[i + 1..], // strip userinfo
        None => authority,
    };
    if let Some(start) = hostport.strip_prefix('[') {
        let close = start.find(']')?;
        return Some(&hostport[..close + 2]);
    }
    match hostport.rfind(':') {
        Some(i)
            if !hostport[i + 1..].is_empty()
                && hostport[i + 1..].chars().all(|c| c.is_ascii_digit()) =>
        {
            Some(&hostport[..i])
        }
        _ => Some(hostport),
    }
}

#[cfg(test)]
#[path = "encode_tests.rs"]
mod tests;
