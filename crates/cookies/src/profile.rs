use crate::jar::{
    build_cookie, domain_match, order_key, path_match, same_identity, secure_connection, Cookie,
    Reject, StoreOutcome, COOKIE_MAX_PER_DOMAIN, COOKIE_MAX_TOTAL,
};
use crate::parse::{parse_set_cookie, SetCookie};
use crate::url::Origin;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MergeRule {
    ImportWins,
    KeepNewest,

    KeepExisting,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CookieIdentity {
    pub name: String,
    pub domain: String,
    pub host_only: bool,
    pub path: String,
}

#[derive(Debug)]
pub struct Profile {
    buckets: BTreeMap<String, Vec<Cookie>>,
    /// Minimum non-zero `expires` across stored cookies (`i64::MAX` = none, `0` = unknown).
    next_expiry: i64,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            buckets: BTreeMap::new(),
            next_expiry: i64::MAX,
        }
    }
}

impl Profile {
    pub fn new() -> Profile {
        Profile::default()
    }

    fn drop_empty(&mut self) {
        self.buckets.retain(|_, v| !v.is_empty());
    }

    pub fn buckets(&self) -> impl Iterator<Item = (&String, &Vec<Cookie>)> {
        self.buckets.iter()
    }

    pub fn store<P>(
        &mut self,
        bucket: &str,
        origin: &Origin,
        header: &str,
        from_script: bool,
        now: i64,
        psl: P,
    ) -> StoreOutcome
    where
        P: Fn(&str) -> bool,
    {
        match parse_set_cookie(header) {
            Ok(sc) => self.store_parsed(bucket, origin, &sc, from_script, now, psl),
            Err(crate::parse::ParseReject::ControlCharacter) => {
                StoreOutcome::Rejected(Reject::ControlCharacter)
            }
            Err(crate::parse::ParseReject::Malformed) => StoreOutcome::Rejected(Reject::Malformed),
        }
    }

    pub fn store_parsed<P>(
        &mut self,
        bucket: &str,
        origin: &Origin,
        sc: &SetCookie,
        from_script: bool,
        now: i64,
        psl: P,
    ) -> StoreOutcome
    where
        P: Fn(&str) -> bool,
    {
        let (fresh, is_deletion) = match build_cookie(origin, sc, now, &psl) {
            Ok(x) => x,
            Err(r) => return StoreOutcome::Rejected(r),
        };

        if !fresh.secure && !secure_connection(origin) {
            let shadow = self.buckets.values().any(|list| {
                list.iter().any(|c| {
                    c.secure
                        && c.name == fresh.name
                        && (domain_match(&c.domain, &fresh.domain)
                            || domain_match(&fresh.domain, &c.domain))
                        && (path_match(&fresh.path, &c.path) || path_match(&c.path, &fresh.path))
                })
            });
            if shadow {
                return StoreOutcome::Rejected(Reject::SecureShadow);
            }
        }
        let same = |c: &Cookie| same_identity(c, &fresh);
        if is_deletion {
            let mut removed_cookie: Option<Cookie> = None;
            let mut removed_any = false;
            for list in self.buckets.values_mut() {
                list.retain(|c| {
                    if same(c) && !(from_script && c.http_only) {
                        if removed_cookie
                            .as_ref()
                            .is_none_or(|r| c.created < r.created)
                        {
                            removed_cookie = Some(c.clone());
                        }
                        removed_any = true;
                        return false;
                    }
                    true
                });
            }
            self.drop_empty();
            if !removed_any {
                return StoreOutcome::Noop;
            }
            return StoreOutcome::Deleted {
                cookie: removed_cookie,
            };
        }
        let mut target: Option<(String, usize)> = None;
        let mut existing_created: Option<i64> = None;
        let mut existing_http_only = false;
        for (key, list) in &self.buckets {
            for (i, c) in list.iter().enumerate() {
                if !same(c) {
                    continue;
                }
                if existing_created.is_none_or(|t| c.created < t) {
                    target = Some((key.clone(), i));
                    existing_created = Some(c.created);
                    existing_http_only = c.http_only;
                }
            }
        }
        if from_script && existing_created.is_some() && existing_http_only {
            return StoreOutcome::Rejected(Reject::HttpOnlyScriptWrite);
        }
        let replaced = target.is_some();
        let mut stored = fresh.clone();
        match target {
            Some((tkey, tidx)) => {
                if let Some(created) = existing_created {
                    stored.created = created;
                }
                for (key, list) in &mut self.buckets {
                    if *key != tkey {
                        list.retain(|c| !same(c));
                    }
                }
                if let Some(list) = self.buckets.get_mut(&tkey) {
                    if let Some(slot) = list.get_mut(tidx) {
                        *slot = stored.clone();
                    }
                }
            }
            None => {
                self.buckets
                    .entry(bucket.to_string())
                    .or_default()
                    .push(stored.clone());
            }
        }
        self.drop_empty();
        if self.next_expiry != 0 && stored.expires > 0 && stored.expires < self.next_expiry {
            self.next_expiry = stored.expires;
        }
        StoreOutcome::Stored {
            cookie: stored,
            replaced,
            evicted: Vec::new(),
        }
    }

    pub fn sweep(&mut self, protect: Option<&Cookie>, now: i64) -> Vec<Cookie> {
        let protected = |c: &Cookie| protect.is_some_and(|p| same_identity(p, c));
        let live = |c: &Cookie| c.expires == 0 || c.expires > now;
        let mut removed: Vec<Cookie> = Vec::new();
        let mut min_exp = i64::MAX;
        for list in self.buckets.values_mut() {
            list.retain(|c| {
                if live(c) {
                    if c.expires > 0 && c.expires < min_exp {
                        min_exp = c.expires;
                    }
                    true
                } else {
                    removed.push(c.clone());
                    false
                }
            });
        }
        self.next_expiry = min_exp;
        self.drop_empty();

        let total_before_p1: usize = self.buckets.values().map(Vec::len).sum();
        if total_before_p1 > COOKIE_MAX_PER_DOMAIN {
            // Pass 1: enforce COOKIE_MAX_PER_DOMAIN without cloning every cookie.
            type SweepEntry<'a> = (&'a str, usize, (i64, i64));
            let mut by_domain: BTreeMap<&str, Vec<SweepEntry<'_>>> = BTreeMap::new();
            for (key, list) in &self.buckets {
                for (idx, c) in list.iter().enumerate() {
                    if !protected(c) {
                        by_domain.entry(c.domain.as_str()).or_default().push((
                            key.as_str(),
                            idx,
                            order_key(c),
                        ));
                    }
                }
            }
            let mut domain_counts: BTreeMap<&str, usize> = BTreeMap::new();
            for list in self.buckets.values() {
                for c in list {
                    *domain_counts.entry(c.domain.as_str()).or_insert(0) += 1;
                }
            }
            let mut to_drop: BTreeMap<String, Vec<usize>> = BTreeMap::new();
            for (dom, total) in domain_counts {
                if total > COOKIE_MAX_PER_DOMAIN {
                    if let Some(cands) = by_domain.get_mut(dom) {
                        cands.sort_by_key(|e| e.2);
                        for &(k, idx, _) in cands.iter().take(total - COOKIE_MAX_PER_DOMAIN) {
                            to_drop.entry(k.to_string()).or_default().push(idx);
                        }
                    }
                }
            }
            for (k, mut idxs) in to_drop {
                idxs.sort_unstable_by(|a, b| b.cmp(a));
                if let Some(list) = self.buckets.get_mut(&k) {
                    for idx in idxs {
                        removed.push(list.remove(idx));
                    }
                }
            }
            self.drop_empty();
        }

        // Pass 2: enforce COOKIE_MAX_TOTAL without cloning every cookie.
        let total: usize = self.buckets.values().map(Vec::len).sum();
        if total > COOKIE_MAX_TOTAL {
            let mut cands: Vec<(String, usize, (i64, i64))> = Vec::new();
            for (key, list) in &self.buckets {
                for (idx, c) in list.iter().enumerate() {
                    if !protected(c) {
                        cands.push((key.clone(), idx, order_key(c)));
                    }
                }
            }
            cands.sort_by_key(|e| e.2);
            let mut to_drop: BTreeMap<String, Vec<usize>> = BTreeMap::new();
            for (k, idx, _) in cands.into_iter().take(total - COOKIE_MAX_TOTAL) {
                to_drop.entry(k).or_default().push(idx);
            }
            for (k, mut idxs) in to_drop {
                idxs.sort_unstable_by(|a, b| b.cmp(a));
                if let Some(list) = self.buckets.get_mut(&k) {
                    for idx in idxs {
                        removed.push(list.remove(idx));
                    }
                }
            }
            self.drop_empty();
        }
        removed
    }

    pub fn match_request(&mut self, request: &Origin, now: i64) -> (Vec<Cookie>, Vec<Cookie>) {
        let mut purged: Vec<Cookie> = Vec::new();
        if self.next_expiry == 0 || now >= self.next_expiry {
            let mut min_exp = i64::MAX;
            for list in self.buckets.values_mut() {
                list.retain(|c| {
                    if c.expires == 0 || c.expires > now {
                        if c.expires > 0 && c.expires < min_exp {
                            min_exp = c.expires;
                        }
                        true
                    } else {
                        purged.push(c.clone());
                        false
                    }
                });
            }
            self.next_expiry = min_exp;
            if !purged.is_empty() {
                self.drop_empty();
            }
        }
        (self.match_live(request, now, false), purged)
    }

    pub fn match_request_header_into(
        &mut self,
        request: &Origin,
        now: i64,
        same_site_mode: u8,
        out: &mut String,
    ) -> bool {
        let mut purged_any = false;
        if self.next_expiry == 0 || now >= self.next_expiry {
            let mut min_exp = i64::MAX;
            for list in self.buckets.values_mut() {
                let before = list.len();
                list.retain(|c| {
                    if c.expires == 0 || c.expires > now {
                        if c.expires > 0 && c.expires < min_exp {
                            min_exp = c.expires;
                        }
                        true
                    } else {
                        false
                    }
                });
                if list.len() != before {
                    purged_any = true;
                }
            }
            self.next_expiry = min_exp;
            if purged_any {
                self.drop_empty();
            }
        }
        self.format_live_into(request, now, false, same_site_mode, out);
        purged_any
    }

    pub fn match_document_header_into(&self, page: &Origin, now: i64, out: &mut String) {
        self.format_live_into(page, now, true, 0, out);
    }

    fn format_live_into(
        &self,
        page: &Origin,
        now: i64,
        document: bool,
        same_site_mode: u8,
        out: &mut String,
    ) {
        let mut matched: Vec<&Cookie> = Vec::new();
        for list in self.buckets.values() {
            for c in list {
                if document && c.http_only {
                    continue;
                }
                if c.expires != 0 && c.expires <= now {
                    continue;
                }
                let allowed = match same_site_mode {
                    0 => true,
                    1 => !matches!(c.same_site, Some(crate::SameSite::Strict)),
                    _ => matches!(c.same_site, Some(crate::SameSite::None)),
                };
                if !allowed {
                    continue;
                }
                let domain_ok = if c.host_only {
                    c.domain == page.host
                } else {
                    domain_match(&page.host, &c.domain)
                };
                if domain_ok && (!c.secure || page.secure) && path_match(&page.path, &c.path) {
                    matched.push(c);
                }
            }
        }
        if matched.is_empty() {
            return;
        }
        matched.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then(a.created.cmp(&b.created))
        });
        for (i, c) in matched.iter().enumerate() {
            if i > 0 {
                out.push_str("; ");
            }
            out.push_str(&c.name);
            out.push('=');
            out.push_str(&c.value);
        }
    }

    pub fn match_document(&self, page: &Origin, now: i64) -> Vec<Cookie> {
        self.match_live(page, now, true)
    }

    fn match_live(&self, page: &Origin, now: i64, document: bool) -> Vec<Cookie> {
        let mut matched: Vec<Cookie> = Vec::new();
        for list in self.buckets.values() {
            for c in list {
                if document && c.http_only {
                    continue;
                }
                if c.expires != 0 && c.expires <= now {
                    continue;
                }
                let domain_ok = if c.host_only {
                    c.domain == page.host
                } else {
                    domain_match(&page.host, &c.domain)
                };
                if domain_ok && (!c.secure || page.secure) && path_match(&page.path, &c.path) {
                    matched.push(c.clone());
                }
            }
        }
        matched.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then(a.created.cmp(&b.created))
        });
        matched
    }

    pub fn remove_identities(&mut self, ids: &[CookieIdentity]) -> usize {
        let mut removed = 0usize;
        for list in self.buckets.values_mut() {
            list.retain(|c| {
                if ids.iter().any(|i| {
                    i.name == c.name
                        && i.domain == c.domain
                        && i.host_only == c.host_only
                        && i.path == c.path
                }) {
                    removed += 1;
                    return false;
                }
                true
            });
        }
        self.drop_empty();
        removed
    }

    pub fn set_bucket(&mut self, id: &str, cookies: Vec<Cookie>) {
        self.next_expiry = 0;
        if cookies.is_empty() {
            self.buckets.remove(id);
        } else {
            self.buckets.insert(id.to_string(), cookies);
        }
    }

    pub fn clear_bucket(&mut self, id: &str) -> usize {
        match self.buckets.remove(id) {
            Some(v) => v.len(),
            None => 0,
        }
    }

    pub fn clear_scoped(&mut self, host: &str) -> (usize, usize) {
        let mut jars = 0;
        let mut cookies = 0;
        for list in self.buckets.values_mut() {
            let before = list.len();
            list.retain(|c| {
                if c.host_only {
                    c.domain != host
                } else {
                    !domain_match(host, &c.domain)
                }
            });
            let removed = before - list.len();
            if removed > 0 {
                jars += 1;
                cookies += removed;
            }
        }
        self.drop_empty();
        (jars, cookies)
    }

    pub fn clear(&mut self) -> (usize, usize) {
        let jars = self.buckets.len();
        let cookies: usize = self.buckets.values().map(|v| v.len()).sum();
        self.buckets.clear();
        self.next_expiry = i64::MAX;
        (jars, cookies)
    }

    pub fn merge(
        &mut self,
        entries: &[(String, Vec<Cookie>)],
        rule: MergeRule,
    ) -> (usize, usize, usize) {
        self.next_expiry = 0;
        let mut cookies = 0usize;
        let mut conflicts = 0usize;
        let mut touched: Vec<String> = Vec::new();
        for (key, list) in entries {
            if list.is_empty() {
                continue;
            }
            for c in list {
                let mut hit: Option<(String, usize)> = None;
                for (k, jar) in &self.buckets {
                    for (i, x) in jar.iter().enumerate() {
                        if same_identity(x, c)
                            && !hit
                                .as_ref()
                                .is_some_and(|(hk, hi)| self.buckets[hk][*hi].created <= x.created)
                        {
                            hit = Some((k.clone(), i));
                        }
                    }
                }
                match hit {
                    Some((k, idx)) => {
                        conflicts += 1;
                        if let Some(jar) = self.buckets.get_mut(&k) {
                            if let Some(slot) = jar.get_mut(idx) {
                                match rule {
                                    MergeRule::ImportWins => *slot = c.clone(),
                                    MergeRule::KeepNewest => {
                                        if c.created > slot.created {
                                            *slot = c.clone();
                                        }
                                    }
                                    MergeRule::KeepExisting => {}
                                }
                            }
                        }
                        if !touched.contains(&k) {
                            touched.push(k);
                        }
                    }
                    None => {
                        self.buckets.entry(key.clone()).or_default().push(c.clone());
                        cookies += 1;
                        if !touched.contains(key) {
                            touched.push(key.clone());
                        }
                    }
                }
            }
        }
        (touched.len(), cookies, conflicts)
    }
}
