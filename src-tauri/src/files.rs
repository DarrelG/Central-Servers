//! The Files app: browse and change the server's files over SFTP.
//!
//! Remote paths come from the window and are always POSIX paths on the server.
//! Local paths never come from the window: they are picked in the system file
//! dialogs on the Rust side (see lib.rs).

use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::path::Path;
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
    fn join_paths() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/ubuntu", "a b"), "/home/ubuntu/a b");
        assert_eq!(join("/home/ubuntu/", "x"), "/home/ubuntu/x");
    }
}
