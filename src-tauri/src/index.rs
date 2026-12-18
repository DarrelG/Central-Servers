//! A copy of the server's file tree (names, sizes, dates; never contents),
//! kept on this PC so searching never touches the server.
//!
//! - Built by one low-priority `find` over the folders people use (see
//!   DEFAULT_ROOTS and scan_command), not the whole disk.
//! - Saved to the app's data folder per server and user, and loaded on the
//!   next connect instead of scanning again.
//! - Kept fresh for free: every folder the Files app lists replaces that
//!   folder's part of the index (see `update_dir`).

use crate::ssh::SshSession;
use russh::ChannelMsg;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use std::io::{Read, Write};
use std::path::Path;

pub const KIND_DIR: u8 = b'd';
pub const KIND_FILE: u8 = b'f';
pub const KIND_LINK: u8 = b'l';
pub const KIND_OTHER: u8 = b'o';

/// Folders scanned when the user has not chosen their own: where people keep
/// their files, configs, sites and logs. System folders such as /usr, /lib
/// and /var/lib hold most files on a server and are rarely opened by hand.
/// Folders opened in the Files app are added to the index anyway.
pub const DEFAULT_ROOTS: &[&str] = &["~", "/etc", "/srv", "/var/www", "/var/log"];

/// Folders never scanned, wherever they are: tool caches with thousands of
/// files nobody opens by hand. Hidden names (starting with a dot) are
/// skipped too, like a plain `ls`.
pub const SKIP_NAMES: &[&str] = &["node_modules", "__pycache__", "site-packages", "dist-packages"];

/// Checks folders typed by the user: absolute ("/data") or in the home
/// folder ("~", "~/projects"). Removes duplicates; keeps the order.
pub fn valid_roots(roots: &[String]) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for r in roots {
        let r = r.trim();
        if r.is_empty() {
            continue;
        }
        if !(r.starts_with('/') || r == "~" || r.starts_with("~/")) || r.len() > 1024 || r.contains(['\0', '\n']) {
            return Err(format!("\"{r}\" is not a folder path. Use paths like /srv/data or ~/projects."));
        }
        let r = if r.len() > 1 { r.trim_end_matches('/') } else { r };
        if !out.iter().any(|o| o == r) {
            out.push(r.to_string());
        }
    }
    if out.is_empty() {
        return Err("Add at least one folder.".into());
    }
    if out.len() > 30 {
        return Err("Up to 30 folders.".into());
    }
    Ok(out)
}

/// Turns "~" into the home folder and drops folders inside another one.
pub fn expand_roots(roots: &[String], home: &str) -> Vec<String> {
    let home = if home.starts_with('/') { home.trim_end_matches('/') } else { "" };
    let mut out: Vec<String> = roots
        .iter()
        .filter_map(|r| match r.strip_prefix('~') {
            // Without a known home folder, "~" folders are left out.
            Some(_) if home.is_empty() => None,
            Some(rest) => Some(format!("{home}{rest}")),
            None => Some(r.clone()),
        })
        .map(|r| if r.is_empty() { "/".to_string() } else { r })
        .collect();
    out.sort();
    out.dedup();
    let all = out.clone();
    out.retain(|r| !all.iter().any(|o| o != r && (o == "/" || r.starts_with(&format!("{o}/")))));
    out
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The scan: one entry per file, `type<TAB>size<TAB>mtime<TAB>path<NUL>`,
/// folders before their contents, at the lowest CPU and disk priority.
/// Hidden names and SKIP_NAMES are not listed and not entered; neither are
/// virtual file systems, in case "/" is one of the roots. Folders the user
/// cannot read are skipped quietly, like in the Files app.
pub fn scan_command(roots: &[String]) -> String {
    let roots: Vec<String> = roots.iter().map(|r| sh_quote(r)).collect();
    let mut skip: Vec<String> = vec!["-name '.*'".into()];
    skip.extend(SKIP_NAMES.iter().map(|n| format!("-name {}", sh_quote(n))));
    skip.extend(["/proc", "/sys", "/dev", "/run", "/snap"].iter().map(|p| format!("-path {p}")));
    format!(
        "IO=$(command -v ionice >/dev/null 2>&1 && echo 'ionice -c 3'); LC_ALL=C nice -n 19 $IO find {} \\( {} \\) -prune -o -printf '%y\\t%s\\t%T@\\t%p\\0' 2>/dev/null",
        roots.join(" "),
        skip.join(" -o "),
    )
}

struct Node {
    parent: u32,
    kind: u8,
    alive: bool,
    size: u64,
    mtime: u32,
    name: Box<str>,
    /// Lowercase name, only when it differs from `name`.
    lower: Option<Box<str>>,
}

const NONE: u32 = u32::MAX;

#[derive(Default)]
pub struct Index {
    nodes: Vec<Node>,
    /// Folder path -> node, for folders only.
    dirs: HashMap<Box<str>, u32>,
    children: HashMap<u32, Vec<u32>>,
    alive: usize,
    /// Seconds since 1970 when the full scan finished (or the index was saved).
    pub indexed_at: u64,
    /// False when the scan was skipped or cut short.
    pub complete: bool,
    /// Changed since it was loaded or saved.
    pub dirty: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub kind: &'static str,
    pub size: u64,
    pub mtime: u32,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    /// All matches, also those past the limit.
    pub total: usize,
    pub micros: u64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub count: usize,
    pub indexed_at: u64,
    pub complete: bool,
}

fn lower_of(name: &str) -> Option<Box<str>> {
    let l = name.to_lowercase();
    (l != name).then(|| l.into_boxed_str())
}

fn split_parent(path: &str) -> (&str, &str) {
    match path.rfind('/') {
        Some(0) => ("/", &path[1..]),
        Some(i) => (&path[..i], &path[i + 1..]),
        None => ("", path),
    }
}

/// Names the index leaves out: hidden ones and SKIP_NAMES.
pub fn is_skipped_name(name: &str) -> bool {
    name.starts_with('.') || SKIP_NAMES.contains(&name)
}

/// True when any part of the path is left out: "/home/a/.cache/x",
/// "/srv/app/node_modules/x".
pub fn is_skipped_path(path: &str) -> bool {
    path.split('/').any(is_skipped_name)
}

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl Index {
    pub fn new() -> Self {
        let mut ix = Index::default();
        ix.push(NONE, KIND_DIR, 0, 0, "/");
        ix
    }

    pub fn info(&self) -> Info {
        Info { count: self.alive.saturating_sub(1), indexed_at: self.indexed_at, complete: self.complete }
    }

    fn push(&mut self, parent: u32, kind: u8, size: u64, mtime: u32, name: &str) -> u32 {
        let id = self.nodes.len() as u32;
        self.nodes.push(Node { parent, kind, alive: true, size, mtime, name: name.into(), lower: lower_of(name) });
        self.alive += 1;
        if parent != NONE {
            self.children.entry(parent).or_default().push(id);
        }
        id
    }

    pub fn path_of(&self, mut id: u32) -> String {
        let mut parts = Vec::new();
        while id != 0 && id != NONE {
            let n = &self.nodes[id as usize];
            parts.push(&*n.name);
            id = n.parent;
        }
        if parts.is_empty() {
            return "/".into();
        }
        parts.reverse();
        let mut s = String::new();
        for p in parts {
            s.push('/');
            s.push_str(p);
        }
        s
    }

    /// The folder node for an absolute path, creating missing folders.
    fn ensure_dir(&mut self, path: &str) -> u32 {
        if path == "/" || path.is_empty() {
            return 0;
        }
        if let Some(&id) = self.dirs.get(path) {
            return id;
        }
        let (parent, name) = split_parent(path);
        let pid = self.ensure_dir(parent);
        // An entry with that name may exist as a file or link: turn it into a folder.
        let existing = self.children.get(&pid).and_then(|c| {
            c.iter().copied().find(|&c| self.nodes[c as usize].alive && &*self.nodes[c as usize].name == name)
        });
        let id = match existing {
            Some(id) => {
                self.nodes[id as usize].kind = KIND_DIR;
                id
            }
            None => self.push(pid, KIND_DIR, 0, 0, name),
        };
        self.dirs.insert(path.into(), id);
        id
    }

    /// Adds one line of the scan's output. Returns false for lines it skips.
    pub fn add_scanned(&mut self, record: &[u8]) -> bool {
        let Ok(s) = std::str::from_utf8(record) else {
            // Non-UTF-8 names cannot be shown or opened over SFTP here.
            return false;
        };
        let mut f = s.splitn(4, '\t');
        let (Some(t), Some(size), Some(mtime), Some(path)) = (f.next(), f.next(), f.next(), f.next()) else {
            return false;
        };
        if !path.starts_with('/') || path == "/" || is_skipped_path(path) {
            return false;
        }
        let kind = match t {
            "d" => KIND_DIR,
            "f" => KIND_FILE,
            "l" => KIND_LINK,
            _ => KIND_OTHER,
        };
        let size = size.parse().unwrap_or(0);
        let mtime = mtime.split('.').next().and_then(|m| m.parse().ok()).unwrap_or(0);
        let (parent, name) = split_parent(path);
        let pid = self.ensure_dir(parent);
        let id = self.push(pid, kind, size, mtime, name);
        if kind == KIND_DIR {
            self.dirs.insert(path.into(), id);
        }
        true
    }

    fn remove_subtree(&mut self, id: u32) {
        let mut stack = vec![id];
        while let Some(id) = stack.pop() {
            if !self.nodes[id as usize].alive {
                continue;
            }
            self.nodes[id as usize].alive = false;
            self.alive -= 1;
            if self.nodes[id as usize].kind == KIND_DIR {
                let path = self.path_of(id);
                self.dirs.remove(path.as_str());
            }
            if let Some(kids) = self.children.remove(&id) {
                stack.extend(kids);
            }
        }
    }

    /// Replaces what the index knows about one folder's direct contents with
    /// a fresh listing: (name, kind, size, mtime). Folders that are gone are
    /// dropped with everything under them.
    pub fn update_dir(&mut self, path: &str, entries: &[(&str, u8, u64, u32)]) {
        // Hidden and skipped folders stay out of the index, like in the scan.
        if is_skipped_path(path) {
            return;
        }
        let dir = self.ensure_dir(path);
        let kids: Vec<u32> = self.children.get(&dir).cloned().unwrap_or_default();
        let mut by_name: HashMap<&str, u32> = HashMap::new();
        for &k in &kids {
            if self.nodes[k as usize].alive {
                by_name.insert(&self.nodes[k as usize].name, k);
            }
        }
        let by_name: HashMap<String, u32> = by_name.into_iter().map(|(k, v)| (k.to_string(), v)).collect();
        let mut seen = std::collections::HashSet::new();
        for &(name, kind, size, mtime) in entries {
            if name.is_empty() || name.contains('/') || is_skipped_name(name) {
                continue;
            }
            seen.insert(name);
            match by_name.get(name) {
                Some(&id) => {
                    let was_dir = self.nodes[id as usize].kind == KIND_DIR;
                    if was_dir && kind != KIND_DIR {
                        // A folder replaced by a file: drop what was under it.
                        if let Some(sub) = self.children.remove(&id) {
                            for s in sub {
                                self.remove_subtree(s);
                            }
                        }
                        let p = self.path_of(id);
                        self.dirs.remove(p.as_str());
                    }
                    let n = &mut self.nodes[id as usize];
                    n.kind = kind;
                    n.size = size;
                    n.mtime = mtime;
                    if kind == KIND_DIR && !was_dir {
                        let p = self.path_of(id);
                        self.dirs.insert(p.into(), id);
                    }
                }
                None => {
                    let id = self.push(dir, kind, size, mtime, name);
                    if kind == KIND_DIR {
                        let p = self.path_of(id);
                        self.dirs.insert(p.into(), id);
                    }
                }
            }
        }
        for (name, id) in by_name {
            if !seen.contains(name.as_str()) {
                self.remove_subtree(id);
            }
        }
        if let Some(c) = self.children.get_mut(&dir) {
            let nodes = &self.nodes;
            c.retain(|&k| nodes[k as usize].alive);
        }
        self.dirty = true;
    }

    fn is_under(&self, mut id: u32, dir: u32) -> bool {
        while id != NONE {
            if id == dir {
                return true;
            }
            id = self.nodes[id as usize].parent;
        }
        false
    }

    /// Case-insensitive search on names. Every word of the query must appear
    /// in the name. `under` limits it to one folder and what is inside it.
    pub fn search(&self, query: &str, under: Option<&str>, limit: usize) -> SearchResult {
        let started = std::time::Instant::now();
        let words: Vec<String> = query.split_whitespace().map(|w| w.to_lowercase()).collect();
        let mut out = SearchResult { hits: Vec::new(), total: 0, micros: 0 };
        if words.is_empty() {
            return out;
        }
        let root = match under {
            Some(p) if p != "/" && !p.is_empty() => match self.dirs.get(p.trim_end_matches('/')) {
                Some(&id) => Some(id),
                None => return out,
            },
            _ => None,
        };
        // Keep the best `limit` matches: exact names first, then names that
        // start with the query, then shorter names.
        let mut best: Vec<(u8, usize, u32)> = Vec::new();
        for (i, n) in self.nodes.iter().enumerate().skip(1) {
            if !n.alive {
                continue;
            }
            let hay = n.lower.as_deref().unwrap_or(&n.name);
            if !words.iter().all(|w| hay.contains(w.as_str())) {
                continue;
            }
            if let Some(r) = root {
                if !self.is_under(i as u32, r) || i as u32 == r {
                    continue;
                }
            }
            out.total += 1;
            let rank = if words.len() == 1 && hay == words[0] {
                0
            } else if hay.starts_with(words[0].as_str()) {
                1
            } else {
                2
            };
            best.push((rank, hay.len(), i as u32));
            if best.len() >= limit * 4 {
                best.sort_unstable();
                best.truncate(limit);
            }
        }
        best.sort_unstable();
        best.truncate(limit);
        out.hits = best
            .into_iter()
            .map(|(_, _, id)| {
                let n = &self.nodes[id as usize];
                Hit {
                    path: self.path_of(id),
                    kind: match n.kind {
                        KIND_DIR => "dir",
                        KIND_FILE => "file",
                        KIND_LINK => "link",
                        _ => "other",
                    },
                    size: n.size,
                    mtime: n.mtime,
                }
            })
            .collect();
        out.micros = started.elapsed().as_micros() as u64;
        out
    }

    // ---------- Saved copy on this PC ----------
    // Gzip of: magic, version, indexed_at, complete, count, then per node
    // (parents always before children): parent, kind, size, mtime, name.

    const MAGIC: &'static [u8; 4] = b"SCIX";
    /// 3: only the chosen folders, hidden and SKIP_NAMES left out. Older
    /// saved indexes are scanned again.
    const VERSION: u32 = 3;

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        {
            let file = std::fs::File::create(&tmp)?;
            let gz = flate2::write::GzEncoder::new(file, flate2::Compression::fast());
            // Many small writes: buffer them before the compressor.
            let mut w = std::io::BufWriter::with_capacity(1 << 20, gz);
            w.write_all(Self::MAGIC)?;
            w.write_all(&Self::VERSION.to_le_bytes())?;
            w.write_all(&self.indexed_at.to_le_bytes())?;
            w.write_all(&[self.complete as u8])?;
            // Renumber the living nodes; the root is node 0 and stays first.
            let mut new_id = vec![NONE; self.nodes.len()];
            let mut count = 0u32;
            for (i, n) in self.nodes.iter().enumerate() {
                if n.alive {
                    new_id[i] = count;
                    count += 1;
                }
            }
            w.write_all(&count.to_le_bytes())?;
            for n in self.nodes.iter().filter(|n| n.alive) {
                let parent = if n.parent == NONE { NONE } else { new_id[n.parent as usize] };
                w.write_all(&parent.to_le_bytes())?;
                w.write_all(&[n.kind])?;
                w.write_all(&n.size.to_le_bytes())?;
                w.write_all(&n.mtime.to_le_bytes())?;
                let name = n.name.as_bytes();
                w.write_all(&(name.len() as u16).to_le_bytes())?;
                w.write_all(name)?;
            }
            w.into_inner().map_err(|e| e.into_error())?.finish()?.sync_all()?;
        }
        std::fs::rename(&tmp, path)
    }

    pub fn load(path: &Path) -> std::io::Result<Self> {
        let bad = || std::io::Error::new(std::io::ErrorKind::InvalidData, "not an index file");
        let file = std::io::BufReader::new(std::fs::File::open(path)?);
        let mut r = std::io::BufReader::with_capacity(1 << 20, flate2::read::GzDecoder::new(file));
        let mut b4 = [0u8; 4];
        let mut b8 = [0u8; 8];
        let mut b2 = [0u8; 2];
        let mut b1 = [0u8; 1];
        r.read_exact(&mut b4)?;
        if &b4 != Self::MAGIC {
            return Err(bad());
        }
        r.read_exact(&mut b4)?;
        if u32::from_le_bytes(b4) != Self::VERSION {
            return Err(bad());
        }
        r.read_exact(&mut b8)?;
        let indexed_at = u64::from_le_bytes(b8);
        r.read_exact(&mut b1)?;
        let complete = b1[0] != 0;
        r.read_exact(&mut b4)?;
        let count = u32::from_le_bytes(b4) as usize;
        let mut ix = Index { indexed_at, complete, ..Default::default() };
        ix.nodes.reserve(count);
        let mut name = Vec::new();
        for i in 0..count {
            r.read_exact(&mut b4)?;
            let parent = u32::from_le_bytes(b4);
            if (parent != NONE && parent as usize >= i) || (i == 0) != (parent == NONE) {
                return Err(bad());
            }
            r.read_exact(&mut b1)?;
            r.read_exact(&mut b8)?;
            let size = u64::from_le_bytes(b8);
            r.read_exact(&mut b4)?;
            let mtime = u32::from_le_bytes(b4);
            r.read_exact(&mut b2)?;
            name.resize(u16::from_le_bytes(b2) as usize, 0);
            r.read_exact(&mut name)?;
            let name = std::str::from_utf8(&name).map_err(|_| bad())?;
            let id = ix.push(parent, b1[0], size, mtime, name);
            if b1[0] == KIND_DIR {
                let p = ix.path_of(id);
                ix.dirs.insert(p.into(), id);
            }
        }
        if ix.nodes.is_empty() {
            return Err(bad());
        }
        Ok(ix)
    }
}

/// Runs the scan on the server and builds a new index from its output.
/// `progress(count, current_path)` is called a few times a second. Setting
/// `cancel` stops the scan on the server and returns what was read so far,
/// marked incomplete.
pub async fn scan(
    session: &SshSession,
    roots: &[String],
    cancel: &AtomicBool,
    progress: impl Fn(usize, &str),
) -> Result<Index, String> {
    let home = session
        .run("printf %s \"$HOME\"", Duration::from_secs(10), 4096)
        .await
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let roots = expand_roots(roots, home.trim());
    let mut ch = session.exec(&scan_command(&roots)).await?;
    let mut ix = Index::new();
    let mut reader = RecordReader::default();
    let (mut count, mut last_tick, mut last) = (0usize, Instant::now(), Vec::new());
    let mut finished = false;
    loop {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let msg = tokio::select! {
            m = ch.wait() => m,
            _ = tokio::time::sleep(Duration::from_millis(200)) => continue,
        };
        match msg {
            Some(ChannelMsg::Data { data }) => {
                reader.feed(&data, |r| {
                    if ix.add_scanned(r) {
                        count += 1;
                        last.clear();
                        last.extend_from_slice(r);
                    }
                });
                if last_tick.elapsed() >= Duration::from_millis(150) {
                    last_tick = Instant::now();
                    let s = String::from_utf8_lossy(&last);
                    progress(count, s.rsplit('\t').next().unwrap_or(""));
                }
            }
            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                finished = true;
                break;
            }
            _ => {}
        }
    }
    if !finished {
        // Closing the channel ends `find` on the server.
        let _ = ch.close().await;
    }
    progress(count, "");
    ix.complete = finished;
    ix.indexed_at = now();
    ix.dirty = true;
    Ok(ix)
}

/// Where the saved index for one server and user lives on this PC.
pub fn cache_file(data_dir: &Path, username: &str, host: &str, port: u16) -> std::path::PathBuf {
    let safe = |s: &str| -> String {
        s.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect()
    };
    data_dir.join("index").join(format!("{}@{}_{}.scix", safe(username), safe(host), port))
}

/// Splits the scan's output stream into records, across network packets.
#[derive(Default)]
pub struct RecordReader {
    buf: Vec<u8>,
}

impl RecordReader {
    pub fn feed(&mut self, chunk: &[u8], mut each: impl FnMut(&[u8])) {
        self.buf.extend_from_slice(chunk);
        let mut start = 0;
        while let Some(end) = self.buf[start..].iter().position(|&b| b == 0) {
            each(&self.buf[start..start + end]);
            start += end + 1;
        }
        self.buf.drain(..start);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Index {
        let mut ix = Index::new();
        let out = b"d\t4096\t1700000000.5\t/home\0d\t4096\t1700000000.0\t/home/ubuntu\0\
f\t120\t1700000001.0\t/home/ubuntu/Notes.TXT\0d\t4096\t1.0\t/home/ubuntu/projects\0\
f\t5\t2.0\t/home/ubuntu/projects/notes-old.md\0l\t7\t3.0\t/home/ubuntu/www\0\
f\t9\t4.0\t/etc/hosts\0";
        let mut rr = RecordReader::default();
        // Feed in awkward pieces to test records split across packets.
        for chunk in out.chunks(7) {
            rr.feed(chunk, |r| {
                ix.add_scanned(r);
            });
        }
        ix.complete = true;
        ix
    }

    fn paths(r: &SearchResult) -> Vec<&str> {
        r.hits.iter().map(|h| h.path.as_str()).collect()
    }

    #[test]
    fn scan_and_search() {
        let ix = sample();
        assert_eq!(ix.info().count, 8); // 7 records + /etc created on the way
        let r = ix.search("notes", None, 10);
        assert_eq!(paths(&r), ["/home/ubuntu/Notes.TXT", "/home/ubuntu/projects/notes-old.md"]);
        assert_eq!(r.hits[0].kind, "file");
        assert_eq!(r.hits[0].mtime, 1700000001);
        assert_eq!(paths(&ix.search("OLD notes", None, 10)), ["/home/ubuntu/projects/notes-old.md"]);
        assert_eq!(paths(&ix.search("notes", Some("/home/ubuntu/projects"), 10)), ["/home/ubuntu/projects/notes-old.md"]);
        assert!(ix.search("notes", Some("/nope"), 10).hits.is_empty());
        assert_eq!(ix.search("hosts", None, 10).hits[0].path, "/etc/hosts");
        assert_eq!(ix.search("www", None, 10).hits[0].kind, "link");
        // Exact name beats a longer name containing it.
        assert_eq!(paths(&ix.search("ubuntu", None, 10)), ["/home/ubuntu"]);
    }

    #[test]
    fn limit_keeps_best_and_counts_all() {
        let mut ix = Index::new();
        for i in 0..50 {
            ix.add_scanned(format!("f\t1\t1\t/data/report-{i:03}.csv").as_bytes());
        }
        ix.add_scanned(b"f\t1\t1\t/data/report");
        let r = ix.search("report", None, 5);
        assert_eq!(r.total, 51);
        assert_eq!(r.hits.len(), 5);
        assert_eq!(r.hits[0].path, "/data/report");
    }

    #[test]
    fn folder_listing_updates_index() {
        let mut ix = sample();
        // projects was deleted, a new file appeared, Notes.TXT changed size.
        ix.update_dir("/home/ubuntu", &[("Notes.TXT", KIND_FILE, 999, 5), ("new.log", KIND_FILE, 1, 6), ("www", KIND_LINK, 7, 3)]);
        assert!(ix.search("notes-old", None, 10).hits.is_empty(), "subtree of a deleted folder is gone");
        assert!(ix.search("projects", None, 10).hits.is_empty());
        assert_eq!(ix.search("new.log", None, 10).hits[0].path, "/home/ubuntu/new.log");
        assert_eq!(ix.search("notes", None, 10).hits[0].size, 999);
        // Listing a folder the scan never saw adds it.
        ix.update_dir("/srv/app", &[("main.py", KIND_FILE, 10, 1)]);
        assert_eq!(ix.search("main.py", None, 10).hits[0].path, "/srv/app/main.py");
        assert!(ix.dirty);
    }

    #[test]
    fn save_and_load_round_trip() {
        let mut ix = sample();
        ix.update_dir("/home/ubuntu/projects", &[]); // leaves dead nodes behind
        ix.indexed_at = 1234;
        let p = std::env::temp_dir().join(format!("sc-index-test-{}.bin", std::process::id()));
        ix.save(&p).unwrap();
        let back = Index::load(&p).unwrap();
        std::fs::remove_file(&p).unwrap();
        assert_eq!(back.indexed_at, 1234);
        assert!(back.complete);
        assert_eq!(back.info().count, ix.info().count);
        for q in ["notes", "hosts", "www", "ubuntu"] {
            assert_eq!(paths(&back.search(q, None, 10)), paths(&ix.search(q, None, 10)), "{q}");
        }
        // Still updatable after loading.
        let mut back = back;
        back.update_dir("/etc", &[]);
        assert!(back.search("hosts", None, 10).hits.is_empty());
    }

    /// cargo test --release --lib million -- --ignored --nocapture
    #[test]
    #[ignore]
    fn million_files_speed() {
        let mut ix = Index::new();
        let t = std::time::Instant::now();
        for i in 0..1_000_000u32 {
            let rec = format!("f\t{i}\t1700000000.0\t/srv/data/group-{:03}/sub-{:02}/Report_{i:07}.csv", i / 10_000, (i / 100) % 100);
            ix.add_scanned(rec.as_bytes());
        }
        println!("built {} items in {:?}", ix.info().count, t.elapsed());
        for q in ["report_0999999", "sub-42", "csv", "nothing-matches"] {
            let r = ix.search(q, None, 500);
            println!("search {q:>16}: {:>8} found in {:>6} µs", r.total, r.micros);
        }
        let p = std::env::temp_dir().join("sc-million.scix");
        let t = std::time::Instant::now();
        ix.save(&p).unwrap();
        let size = std::fs::metadata(&p).unwrap().len();
        let saved = t.elapsed();
        let t = std::time::Instant::now();
        let back = Index::load(&p).unwrap();
        println!("saved {} KB in {saved:?}, loaded in {:?}", size / 1024, t.elapsed());
        assert_eq!(back.info().count, ix.info().count);
        std::fs::remove_file(&p).unwrap();
    }

    #[test]
    fn roots_are_checked_and_expanded() {
        let r = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(valid_roots(&r(&[" ~ ", "/srv/", "", "/srv", "~/p"])).unwrap(), r(&["~", "/srv", "~/p"]));
        assert!(valid_roots(&r(&["srv"])).is_err());
        assert!(valid_roots(&r(&["", " "])).is_err());
        assert!(valid_roots(&r(&["/a\nrm -rf /"])).is_err());
        // ~ expands; folders inside another folder are dropped.
        assert_eq!(expand_roots(&r(&["~", "~/p", "/etc", "/etc/nginx", "/srv"]), "/home/d"), r(&["/etc", "/home/d", "/srv"]));
        assert_eq!(expand_roots(&r(&["/", "/etc"]), "/home/d"), r(&["/"]));
        assert_eq!(expand_roots(&r(&["~", "/etc"]), ""), r(&["/etc"]));
        // Similar names are not nested: /srv2 is not inside /srv.
        assert_eq!(expand_roots(&r(&["/srv", "/srv2"]), "/h"), r(&["/srv", "/srv2"]));
    }

    /// Prints the scan command for SC_ROOTS (comma separated), to run it by hand.
    #[test]
    #[ignore]
    fn print_scan_command() {
        let roots: Vec<String> = std::env::var("SC_ROOTS").unwrap_or_default().split(',').map(String::from).collect();
        println!("CMD<<{}>>", scan_command(&roots));
    }

    #[test]
    fn scan_command_quotes_folders() {
        let cmd = scan_command(&["/home/d".into(), "/data/it's here".into()]);
        assert!(cmd.contains("find '/home/d' '/data/it'\\''s here' \\( -name '.*' -o -name 'node_modules'"), "{cmd}");
        assert!(cmd.contains("-prune -o -printf"));
    }

    #[test]
    fn hidden_entries_are_left_out() {
        let mut ix = Index::new();
        assert!(ix.add_scanned(b"f\t1\t1\t/home/a/visible.txt"));
        assert!(!ix.add_scanned(b"f\t1\t1\t/home/a/.bashrc"));
        assert!(!ix.add_scanned(b"d\t1\t1\t/home/a/.cache"));
        assert!(!ix.add_scanned(b"f\t1\t1\t/home/a/.cache/big/thing.bin"));
        assert!(ix.search("bashrc", None, 5).hits.is_empty());
        assert!(ix.search("thing", None, 5).hits.is_empty());
        // Listing a folder in Files does not add hidden names either...
        ix.update_dir("/home/a", &[("visible.txt", KIND_FILE, 1, 1), (".profile", KIND_FILE, 1, 1), ("notes", KIND_FILE, 1, 1)]);
        assert!(ix.search("profile", None, 5).hits.is_empty());
        assert_eq!(ix.search("notes", None, 5).hits.len(), 1);
        // ...and opening a hidden folder leaves the index alone.
        ix.update_dir("/home/a/.config", &[("app.toml", KIND_FILE, 1, 1)]);
        assert!(ix.search("app.toml", None, 5).hits.is_empty());
        assert!(is_skipped_path("/a/.b/c") && !is_skipped_path("/a/b.c/d"));
        assert!(is_skipped_path("/srv/app/node_modules/x") && !is_skipped_path("/srv/my_node_modules/x"));
        ix.update_dir("/home/a", &[("visible.txt", KIND_FILE, 1, 1), ("node_modules", KIND_DIR, 1, 1)]);
        assert!(ix.search("node_modules", None, 5).hits.is_empty());
    }

    #[test]
    fn skips_bad_records() {
        let mut ix = Index::new();
        assert!(!ix.add_scanned(b"garbage"));
        assert!(!ix.add_scanned(b"f\t1\t1\trelative/path"));
        assert!(!ix.add_scanned(b"f\t1\t1\t/bad\xff\xfename"));
        assert!(ix.add_scanned(b"f\t1\t1\t/tab\tin name"));
        assert_eq!(ix.search("tab\tin", None, 5).hits.len(), 1); // whitespace splits words
        assert_eq!(ix.search("in name", None, 5).hits[0].path, "/tab\tin name");
    }
}
