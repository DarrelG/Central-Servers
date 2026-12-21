//! The Files app: browse and change the server's files over SFTP.
//!
//! Remote paths come from the window and are always POSIX paths on the server.
//! Local paths never come from the window: they are picked in the system file
//! dialogs on the Rust side (see lib.rs).

use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    /// "dir", "file" or "other". A symlink gets the kind of what it points to.
    pub kind: &'static str,
    pub link: bool,
    pub size: u64,
    /// Seconds since 1970, if the server sent it.
    pub mtime: Option<u32>,
    /// Like `ls -l`: "drwxr-xr-x".
    pub perms: String,
}

#[derive(Serialize, Debug)]
pub struct Listing {
    /// The folder's full path, with ".." and links resolved.
    pub path: String,
    pub entries: Vec<Entry>,
}

/// Progress of one upload or download, sent to the window a few times a second.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub name: String,
    pub done: u64,
    pub total: u64,
}

fn err(e: russh_sftp::client::error::Error) -> String {
    let s = e.to_string();
    let lower = s.to_lowercase();
    if lower.contains("permission denied") {
        "Permission denied.".into()
    } else if lower.contains("no such file") {
        "That file or folder does not exist.".into()
    } else {
        s
    }
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// A single file or folder name typed by the user: no slashes, not "." or "..".
pub fn valid_name(name: &str) -> Result<&str, String> {
    let n = name.trim();
    if n.is_empty() || n == "." || n == ".." || n.len() > 255 || n.contains(['/', '\0']) {
        return Err("Please use a name without slashes.".into());
    }
    Ok(n)
}

/// A remote path sent by the window.
pub fn valid_path(path: &str) -> Result<&str, String> {
    if path.len() > 4096 || path.contains('\0') {
        return Err("Path too long.".into());
    }
    Ok(path)
}

pub fn perms_string(mode: u32, is_dir: bool, is_link: bool) -> String {
    let mut s = String::with_capacity(10);
    s.push(if is_link { 'l' } else if is_dir { 'd' } else { '-' });
    for shift in [6, 3, 0] {
        let bits = (mode >> shift) & 7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    s
}

/// Lists a folder. An empty path means the user's home folder.
pub async fn list(sftp: &SftpSession, path: &str) -> Result<Listing, String> {
    let path = valid_path(path)?;
    let path = if path.trim().is_empty() { "." } else { path };
    let path = sftp.canonicalize(path).await.map_err(err)?;
    let mut entries = Vec::new();
    for e in sftp.read_dir(path.clone()).await.map_err(err)? {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let own = e.metadata();
        let link = e.file_type().is_symlink();
        // For a link, show what it points to (a broken link stays a file).
        let target = if link { sftp.metadata(join(&path, &name)).await.ok() } else { None };
        let m = target.as_ref().unwrap_or(&own);
        let ft = m.file_type();
        let kind = if ft.is_dir() {
            "dir"
        } else if ft.is_file() || link {
            "file"
        } else {
            "other"
        };
        entries.push(Entry {
            name,
            kind,
            link,
            size: m.size.unwrap_or(0),
            mtime: own.mtime,
            perms: perms_string(own.permissions.unwrap_or(0), kind == "dir", link),
        });
    }
    Ok(Listing { path, entries })
}

pub async fn mkdir(sftp: &SftpSession, dir: &str, name: &str) -> Result<(), String> {
    let name = valid_name(name)?;
    sftp.create_dir(join(valid_path(dir)?, name)).await.map_err(err)
}

pub async fn rename(sftp: &SftpSession, dir: &str, from: &str, to: &str) -> Result<(), String> {
    let (dir, from, to) = (valid_path(dir)?, valid_name(from)?, valid_name(to)?);
    let target = join(dir, to);
    if sftp.try_exists(target.clone()).await.unwrap_or(false) {
        return Err(format!("\"{to}\" already exists here."));
    }
    sftp.rename(join(dir, from), target).await.map_err(err)
}

/// Whether `from` (in folder `dir`) may move into folder `dest`. Paths are
/// absolute, without a trailing slash (except "/").
pub fn check_move(dir: &str, from: &str, dest: &str) -> Result<(), String> {
    if dest == from || dest.starts_with(&format!("{from}/")) {
        return Err("A folder cannot be moved into itself.".into());
    }
    if dest == dir {
        return Err("It is already in that folder.".into());
    }
    Ok(())
}

/// Moves (cuts) a file or folder from `dir` into the folder `dest`, keeping
/// its name. Never replaces anything. Returns the folder it went to.
pub async fn move_to(sftp: &SftpSession, dir: &str, name: &str, dest: &str) -> Result<String, String> {
    let (dir, name, dest) = (valid_path(dir)?, valid_name(name)?, valid_path(dest)?);
    let dir = sftp.canonicalize(dir).await.map_err(err)?;
    let dest = sftp.canonicalize(dest).await.map_err(err)?;
    if !sftp.metadata(dest.clone()).await.map_err(err)?.file_type().is_dir() {
        return Err("You can only move things into a folder.".into());
    }
    let from = join(&dir, name);
    check_move(&dir, &from, &dest)?;
    let target = join(&dest, name);
    if sftp.try_exists(target.clone()).await.unwrap_or(false) {
        return Err(format!("\"{name}\" already exists in {dest}."));
    }
    sftp.rename(from, target).await.map_err(err)?;
    Ok(dest)
}

/// Deletes a file, a link, or a folder with everything in it. Links inside a
/// folder are removed, never followed.
pub async fn delete(sftp: &SftpSession, dir: &str, name: &str) -> Result<(), String> {
    let root = join(valid_path(dir)?, valid_name(name)?);
    let meta = sftp.symlink_metadata(root.clone()).await.map_err(err)?;
    if !meta.file_type().is_dir() {
        return sftp.remove_file(root).await.map_err(err);
    }
    // Depth first: a folder is removed after everything in it.
    let mut stack = vec![(root, false)];
    while let Some((path, emptied)) = stack.pop() {
        if emptied {
            sftp.remove_dir(path).await.map_err(err)?;
            continue;
        }
        stack.push((path.clone(), true));
        for e in sftp.read_dir(path.clone()).await.map_err(err)? {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let child = join(&path, &name);
            if e.file_type().is_dir() {
                stack.push((child, false));
            } else {
                sftp.remove_file(child).await.map_err(err)?;
            }
        }
    }
    Ok(())
}

const CHUNK: usize = 256 * 1024;
const TICK: Duration = Duration::from_millis(200);

pub async fn download(
    sftp: &SftpSession,
    remote: &str,
    local: &Path,
    progress: impl Fn(Progress),
) -> Result<(), String> {
    let remote = valid_path(remote)?;
    let name = remote.rsplit('/').next().unwrap_or(remote).to_string();
    let total = sftp.metadata(remote).await.map_err(err)?.size.unwrap_or(0);
    let mut src = sftp.open(remote).await.map_err(err)?;
    // Write to a temporary name first, so a failed download leaves no half file.
    let part = local.with_extension(match local.extension() {
        Some(e) => format!("{}.part", e.to_string_lossy()),
        None => "part".into(),
    });
    let mut dst = tokio::fs::File::create(&part).await.map_err(|e| format!("Cannot save the file: {e}"))?;
    let result = async {
        let mut buf = vec![0u8; CHUNK];
        let (mut done, mut last) = (0u64, Instant::now());
        loop {
            let n = src.read(&mut buf).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await.map_err(|e| format!("Cannot save the file: {e}"))?;
            done += n as u64;
            if last.elapsed() >= TICK {
                last = Instant::now();
                progress(Progress { name: name.clone(), done, total });
            }
        }
        dst.flush().await.map_err(|e| e.to_string())?;
        Ok::<_, String>(())
    }
    .await;
    drop(dst);
    match result {
        Ok(()) => {
            let _ = tokio::fs::remove_file(local).await;
            tokio::fs::rename(&part, local).await.map_err(|e| format!("Cannot save the file: {e}"))
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&part).await;
            Err(e)
        }
    }
}

/// What `copy_down` brought to this PC.
#[derive(Debug)]
pub struct Copied {
    /// The file or folder, inside the folder it was copied into.
    pub path: PathBuf,
    pub files: u32,
    /// Left out: links inside folders, sockets, and what could not be read.
    pub skipped: u32,
}

/// Said when the user stopped a copy.
pub const STOPPED: &str = "Stopped.";
/// More than this in one copy is surely a mistake, such as the whole server.
const MAX_ITEMS: usize = 200_000;

/// A name from the server, made safe to use on this PC: always one plain
/// name, never a path. Windows forbids more than Linux does ("a:b", "CON").
pub fn local_name(name: &str, windows: bool) -> String {
    let bad = |c: char| c == '/' || c == '\0' || (windows && (c.is_control() || "<>:\"\\|?*".contains(c)));
    let mut s: String = name.chars().map(|c| if bad(c) { '_' } else { c }).collect();
    if windows {
        s.truncate(s.trim_end_matches(['.', ' ']).len());
        let stem = s.split('.').next().unwrap_or("").trim_end().to_uppercase();
        let port = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n));
        if ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str()) || port("COM") || port("LPT") {
            s.insert(0, '_');
        }
    }
    if s.is_empty() || s == "." || s == ".." {
        s = "_".into();
    }
    s
}

/// `name`, or "name (2).txt" when it is taken. Upper and lower case count as
/// the same, as they do on Windows and macOS.
fn free_name(name: String, taken: &mut HashSet<String>) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name.as_str(), ""),
    };
    let mut pick = name.clone();
    let mut n = 2;
    while !taken.insert(pick.to_lowercase()) {
        pick = format!("{stem} ({n}){ext}");
        n += 1;
    }
    pick
}

/// Copies a file, or a folder with everything in it, from the server into the
/// (new, empty) local folder `into`. Links inside folders are not followed.
pub async fn copy_down(
    sftp: &SftpSession,
    remote: &str,
    into: &Path,
    stop: &AtomicBool,
    progress: impl Fn(Progress),
) -> Result<Copied, String> {
    let windows = cfg!(windows);
    let remote = valid_path(remote)?.trim_end_matches('/');
    let name = remote.rsplit('/').next().unwrap_or_default().to_string();
    if name.is_empty() {
        return Err("The whole server cannot be copied. Pick a folder.".into());
    }
    let stopped = || if stop.load(Ordering::Relaxed) { Err(STOPPED.to_string()) } else { Ok(()) };
    let save_err = |e: std::io::Error| format!("Cannot save on this PC: {e}");
    let label = format!("Copying {name}");
    let meta = sftp.metadata(remote).await.map_err(err)?;
    let top = into.join(local_name(&name, windows));
    let mut skipped = 0u32;
    // First what there is, so the progress knows the total.
    let mut plan: Vec<(String, PathBuf)> = Vec::new();
    let mut total = 0u64;
    if meta.file_type().is_dir() {
        let mut seen = 0usize;
        let mut todo = vec![(remote.to_string(), top.clone())];
        while let Some((there, here)) = todo.pop() {
            stopped()?;
            let entries = match sftp.read_dir(there.clone()).await {
                Ok(e) => e,
                Err(e) if there == remote => return Err(err(e)),
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            tokio::fs::create_dir(&here).await.map_err(save_err)?;
            let mut taken = HashSet::new();
            for e in entries {
                let child = e.file_name();
                if child == "." || child == ".." {
                    continue;
                }
                seen += 1;
                if seen > MAX_ITEMS {
                    return Err(format!("\"{name}\" holds too many files to copy at once. Pick a smaller folder."));
                }
                let kind = e.file_type();
                if !kind.is_dir() && !kind.is_file() {
                    skipped += 1;
                    continue;
                }
                let from = join(&there, &child);
                let to = here.join(free_name(local_name(&child, windows), &mut taken));
                if kind.is_dir() {
                    todo.push((from, to));
                } else {
                    total += e.metadata().size.unwrap_or(0);
                    plan.push((from, to));
                }
            }
            progress(Progress { name: label.clone(), done: 0, total });
        }
    } else if meta.file_type().is_file() {
        total = meta.size.unwrap_or(0);
        plan.push((remote.to_string(), top.clone()));
    } else {
        return Err("Only files and folders can be copied.".into());
    }

    let single = !meta.file_type().is_dir();
    let mut files = 0u32;
    let (mut done, mut last) = (0u64, Instant::now());
    let mut buf = vec![0u8; CHUNK];
    for (from, to) in plan {
        stopped()?;
        let mut src = match sftp.open(from).await {
            Ok(f) => f,
            Err(e) if single => return Err(err(e)),
            Err(russh_sftp::client::error::Error::Status(_)) => {
                skipped += 1; // not allowed to read it, or gone meanwhile
                continue;
            }
            Err(e) => return Err(err(e)),
        };
        let mut dst = tokio::fs::File::create_new(&to).await.map_err(save_err)?;
        loop {
            stopped()?;
            let n = src.read(&mut buf).await.map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await.map_err(save_err)?;
            done += n as u64;
            if last.elapsed() >= TICK {
                last = Instant::now();
                // A file may grow while it is copied.
                progress(Progress { name: label.clone(), done, total: total.max(done) });
            }
        }
        dst.flush().await.map_err(save_err)?;
        files += 1;
    }
    Ok(Copied { path: top, files, skipped })
}

/// Uploads one local file into a remote folder. Returns false when a file with
/// that name exists there and `overwrite` is off.
pub async fn upload(
    sftp: &SftpSession,
    local: &Path,
    dir: &str,
    overwrite: bool,
    progress: impl Fn(Progress),
) -> Result<bool, String> {
    let name = local.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let remote = join(valid_path(dir)?, valid_name(&name)?);
    if !overwrite && sftp.try_exists(remote.clone()).await.unwrap_or(false) {
        return Ok(false);
    }
    let mut src = tokio::fs::File::open(local).await.map_err(|e| format!("Cannot read {name}: {e}"))?;
    let total = src.metadata().await.map(|m| m.len()).unwrap_or(0);
    let mut dst = sftp.create(remote).await.map_err(err)?;
    let mut buf = vec![0u8; CHUNK];
    let (mut done, mut last) = (0u64, Instant::now());
    loop {
        let n = src.read(&mut buf).await.map_err(|e| format!("Cannot read {name}: {e}"))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
        done += n as u64;
        if last.elapsed() >= TICK {
            last = Instant::now();
            progress(Progress { name: name.clone(), done, total });
        }
    }
    dst.shutdown().await.map_err(|e| e.to_string())?;
    Ok(true)
}

/// Uploads a file, or a folder with everything in it, into `dir`.
/// A folder that already exists is skipped unless `overwrite`, which merges
/// into it (replacing files of the same name). Links inside folders are not
/// followed, so nothing outside what the user copied is ever sent.
/// Returns false if it was skipped.
pub async fn upload_any(
    sftp: &SftpSession,
    local: &Path,
    dir: &str,
    overwrite: bool,
    progress: impl Fn(Progress),
) -> Result<bool, String> {
    let meta = tokio::fs::metadata(local).await.map_err(|e| format!("Cannot read {}: {e}", local.display()))?;
    if !meta.is_dir() {
        return upload(sftp, local, dir, overwrite, &progress).await;
    }
    let name = local.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let top = join(valid_path(dir)?, valid_name(&name)?);
    let exists = sftp.try_exists(top.clone()).await.unwrap_or(false);
    if exists && !overwrite {
        return Ok(false);
    }
    if !exists {
        sftp.create_dir(top.clone()).await.map_err(err)?;
    }
    // Folder by folder, without recursion.
    let mut todo = vec![(local.to_path_buf(), top)];
    while let Some((here, there)) = todo.pop() {
        let mut entries = tokio::fs::read_dir(&here).await.map_err(|e| format!("Cannot read {}: {e}", here.display()))?;
        while let Some(entry) = entries.next_entry().await.map_err(|e| e.to_string())? {
            let kind = entry.file_type().await.map_err(|e| e.to_string())?;
            let path = entry.path();
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                let child_name = entry.file_name().to_string_lossy().into_owned();
                let child = join(&there, valid_name(&child_name)?);
                if !sftp.try_exists(child.clone()).await.unwrap_or(false) {
                    sftp.create_dir(child.clone()).await.map_err(err)?;
                }
                todo.push((path, child));
            } else if kind.is_file() {
                upload(sftp, &path, &there, true, &progress).await?;
            }
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn perms_like_ls() {
        assert_eq!(perms_string(0o755, true, false), "drwxr-xr-x");
        assert_eq!(perms_string(0o100644, false, false), "-rw-r--r--");
        assert_eq!(perms_string(0o777, false, true), "lrwxrwxrwx");
        assert_eq!(perms_string(0, false, false), "----------");
    }

    #[test]
    fn names_have_no_slashes() {
        assert_eq!(valid_name("  notes.txt "), Ok("notes.txt"));
        for bad in ["", "  ", ".", "..", "a/b", "../x", "a\0b"] {
            assert!(valid_name(bad).is_err(), "{bad:?}");
        }
        assert!(valid_name(&"x".repeat(256)).is_err());
    }

    #[test]
    fn moves_only_somewhere_else() {
        assert!(check_move("/srv", "/srv/app", "/srv/other").is_ok());
        assert!(check_move("/srv", "/srv/app", "/").is_ok());
        assert!(check_move("/srv", "/srv/app", "/srv/app2").is_ok()); // a sibling, not inside
        assert!(check_move("/srv", "/srv/app", "/srv/app").unwrap_err().contains("into itself"));
        assert!(check_move("/srv", "/srv/app", "/srv/app/sub/deep").unwrap_err().contains("into itself"));
        assert!(check_move("/srv", "/srv/app", "/srv").unwrap_err().contains("already in"));
        assert!(check_move("/", "/etc", "/etc/x").is_err());
    }

    #[test]
    fn server_names_are_safe_here() {
        for (from, to) in [
            ("notes.txt", "notes.txt"),
            (".env", ".env"),
            ("..\\..\\Startup\\x.bat", ".._.._Startup_x.bat"),
            ("C:\\x", "C__x"),
            ("log 10:30?.txt", "log 10_30_.txt"),
            ("a/b", "a_b"),
            ("..", "_"),
            ("...", "_"),
            ("name. ", "name"),
            ("con", "_con"),
            ("NUL.txt", "_NUL.txt"),
            ("com1.log", "_com1.log"),
            ("COM²", "_COM²"),
            ("company", "company"),
            ("日本.txt", "日本.txt"),
        ] {
            assert_eq!(local_name(from, true), to, "{from:?}");
        }
        assert_eq!(local_name("a:b", false), "a:b");
        assert_eq!(local_name("a/b", false), "a_b");
        assert_eq!(local_name("..", false), "_");
    }

    #[test]
    fn names_that_clash_get_a_number() {
        let mut t = HashSet::new();
        assert_eq!(free_name("README.md".into(), &mut t), "README.md");
        assert_eq!(free_name("readme.md".into(), &mut t), "readme (2).md");
        assert_eq!(free_name("Readme.md".into(), &mut t), "Readme (3).md");
        assert_eq!(free_name(".env".into(), &mut t), ".env");
        assert_eq!(free_name(".ENV".into(), &mut t), ".ENV (2)");
    }

    #[test]
    fn join_paths() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/ubuntu", "a b"), "/home/ubuntu/a b");
        assert_eq!(join("/home/ubuntu/", "x"), "/home/ubuntu/x");
    }
}
