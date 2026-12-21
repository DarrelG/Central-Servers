//! The Files app against a real SFTP server. Skipped unless SC_TEST_HOST is set,
//! like live_ssh.rs. It works in a new folder under the user's home folder
//! and deletes it at the end.
use central_servers_lib::files;
use central_servers_lib::ssh::{Auth, ConnectOpts, SshSession};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread")]
async fn browse_upload_download_rename_delete() {
    let Ok(host) = std::env::var("SC_TEST_HOST") else { return };
    let opts = ConnectOpts {
        host,
        port: std::env::var("SC_TEST_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(22),
        username: std::env::var("SC_TEST_USER").unwrap_or_default(),
        auth: Auth::Password(std::env::var("SC_TEST_PASS").unwrap_or_default()),
        cols: 80,
        rows: 24,
    };
    let s = SshSession::connect(opts, Arc::new(|_| Box::pin(async { true })), Arc::new(|_| {}))
        .await
        .expect("connect");
    let sftp = s.sftp().await.expect("sftp");
    let again = s.sftp().await.expect("sftp reused");
    assert!(Arc::ptr_eq(&sftp, &again));

    let home = files::list(&sftp, "").await.expect("list home").path;
    let dir_name = format!("sc-test-{}", std::process::id());
    files::mkdir(&sftp, &home, &dir_name).await.expect("mkdir");
    let dir = files::join(&home, &dir_name);

    // Upload a local file bigger than one chunk, with a name that needs care.
    let tmp = std::env::temp_dir().join(format!("sc test ünï {}.bin", std::process::id()));
    let data: Vec<u8> = (0..700_000u32).map(|i| (i * 31 % 251) as u8).collect();
    std::fs::write(&tmp, &data).unwrap();
    let ticks = Arc::new(std::sync::Mutex::new(0));
    let t2 = ticks.clone();
    assert!(files::upload(&sftp, &tmp, &dir, false, move |_| *t2.lock().unwrap() += 1).await.expect("upload"));
    // Same name again without overwrite: skipped.
    assert!(!files::upload(&sftp, &tmp, &dir, false, |_| {}).await.expect("upload skip"));

    let name = tmp.file_name().unwrap().to_string_lossy().into_owned();
    let listing = files::list(&sftp, &dir).await.expect("list");
    let e = listing.entries.iter().find(|e| e.name == name).expect("uploaded file listed");
    assert_eq!(e.kind, "file");
    assert_eq!(e.size, data.len() as u64);

    // Download it back and compare.
    let back = std::env::temp_dir().join(format!("sc-back-{}.bin", std::process::id()));
    files::download(&sftp, &files::join(&dir, &name), &back, |_| {}).await.expect("download");
    assert_eq!(std::fs::read(&back).unwrap(), data);
    let _ = std::fs::remove_file(&back);
    let _ = std::fs::remove_file(&tmp);

    // Rename, refuse to rename onto an existing name, and nested delete.
    files::rename(&sftp, &dir, &name, "renamed.bin").await.expect("rename");
    files::mkdir(&sftp, &dir, "sub").await.expect("mkdir sub");
    assert!(files::rename(&sftp, &dir, "renamed.bin", "sub").await.is_err());
    files::mkdir(&sftp, &files::join(&dir, "sub"), "deeper").await.expect("mkdir deeper");
    assert!(files::mkdir(&sftp, &dir, "../escape").await.is_err());
    let names: Vec<_> = files::list(&sftp, &dir).await.unwrap().entries.into_iter().map(|e| e.name).collect();
    assert!(names.contains(&"renamed.bin".to_string()) && names.contains(&"sub".to_string()), "{names:?}");

    // Move (cut) into a folder, and back up; never into itself or onto a name in use.
    let sub = files::join(&dir, "sub");
    assert_eq!(files::move_to(&sftp, &dir, "renamed.bin", &sub).await.expect("move into sub"), sub);
    let in_sub: Vec<_> = files::list(&sftp, &sub).await.unwrap().entries.into_iter().map(|e| e.name).collect();
    assert!(in_sub.contains(&"renamed.bin".to_string()), "{in_sub:?}");
    assert!(files::move_to(&sftp, &dir, "sub", &files::join(&sub, "deeper")).await.unwrap_err().contains("into itself"));
    assert!(files::move_to(&sftp, &sub, "renamed.bin", &sub).await.unwrap_err().contains("already in"));
    files::mkdir(&sftp, &dir, "renamed.bin").await.expect("same name up there");
    assert!(files::move_to(&sftp, &sub, "renamed.bin", &dir).await.unwrap_err().contains("already exists"));
    files::delete(&sftp, &dir, "renamed.bin").await.expect("clear the name");
    files::move_to(&sftp, &sub, "renamed.bin", &dir).await.expect("move back up");
    assert!(files::list(&sftp, &dir).await.unwrap().entries.iter().any(|e| e.name == "renamed.bin" && e.kind == "file"));

    // Copy a whole folder down, as for pasting on this PC.
    let into = std::env::temp_dir().join(format!("sc-copy-{}", std::process::id()));
    std::fs::create_dir(&into).unwrap();
    files::move_to(&sftp, &dir, "renamed.bin", &files::join(&sub, "deeper")).await.expect("move deep");
    let go = std::sync::atomic::AtomicBool::new(false);
    let got = files::copy_down(&sftp, &sub, &into, &go, |_| {}).await.expect("copy folder");
    assert_eq!((got.files, got.skipped, &got.path), (1, 0, &into.join("sub")));
    assert_eq!(std::fs::read(into.join("sub").join("deeper").join("renamed.bin")).unwrap(), data);
    // One file; and never over something already there.
    let one = files::join(&files::join(&sub, "deeper"), "renamed.bin");
    let got = files::copy_down(&sftp, &one, &into, &go, |_| {}).await.expect("copy file");
    assert_eq!(std::fs::read(&got.path).unwrap(), data);
    assert!(files::copy_down(&sftp, &one, &into, &go, |_| {}).await.is_err());
    assert!(files::copy_down(&sftp, "/", &into, &go, |_| {}).await.is_err());
    // Stopped by the user.
    go.store(true, std::sync::atomic::Ordering::Relaxed);
    assert_eq!(files::copy_down(&sftp, &sub, &into, &go, |_| {}).await.unwrap_err(), files::STOPPED);
    std::fs::remove_dir_all(&into).unwrap();

    files::delete(&sftp, &home, &dir_name).await.expect("delete folder with contents");
    assert!(!files::list(&sftp, &home).await.unwrap().entries.iter().any(|e| e.name == dir_name));
    s.disconnect().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn index_scan_search_and_cancel() {
    use central_servers_lib::index;
    use std::sync::atomic::AtomicBool;
    let Ok(host) = std::env::var("SC_TEST_HOST") else { return };
    let opts = ConnectOpts {
        host,
        port: std::env::var("SC_TEST_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(22),
        username: std::env::var("SC_TEST_USER").unwrap_or_default(),
        auth: Auth::Password(std::env::var("SC_TEST_PASS").unwrap_or_default()),
        cols: 80,
        rows: 24,
    };
    let s = SshSession::connect(opts, Arc::new(|_| Box::pin(async { true })), Arc::new(|_| {}))
        .await
        .expect("connect");

    let ticks = std::sync::Mutex::new(Vec::new());
    let started = std::time::Instant::now();
    let ix = index::scan(&s, &["/".to_string()], &AtomicBool::new(false), |n, _| ticks.lock().unwrap().push(n)).await.expect("scan");
    println!("scanned {} items in {:?}", ix.info().count, started.elapsed());
    assert!(ix.complete);
    assert!(ix.info().count > 1000, "{}", ix.info().count);
    // The last progress call reports every record read (folders that only
    // appear as parents, like /synthetic, are added on top).
    let last = *ticks.lock().unwrap().last().unwrap();
    assert!(last >= 30_000 && last <= ix.info().count, "{last} vs {}", ix.info().count);
    let r = ix.search("passwd", None, 10);
    println!("search: {} hits in {} µs: {:?}", r.total, r.micros, r.hits.iter().map(|h| &h.path).collect::<Vec<_>>());
    assert!(r.hits.iter().any(|h| h.path.ends_with("/passwd")), "a file on the server is found");
    let r = ix.search("item 01234", None, 10);
    assert_eq!(r.hits.len(), 1, "{:?}", r.hits);

    // Stopped before it starts: returns at once, marked incomplete.
    let ix = index::scan(&s, &["/".to_string()], &AtomicBool::new(true), |_, _| {}).await.expect("scan");
    assert!(!ix.complete);
    s.disconnect().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn docker_lists() {
    use central_servers_lib::docker;
    let Ok(host) = std::env::var("SC_TEST_HOST") else { return };
    let opts = ConnectOpts {
        host,
        port: std::env::var("SC_TEST_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(22),
        username: std::env::var("SC_TEST_USER").unwrap_or_default(),
        auth: Auth::Password(std::env::var("SC_TEST_PASS").unwrap_or_default()),
        cols: 80,
        rows: 24,
    };
    let s = SshSession::connect(opts, Arc::new(|_| Box::pin(async { true })), Arc::new(|_| {}))
        .await
        .expect("connect");
    // SC_TEST_DOCKER=denied: the server refuses, and the app explains how to fix it.
    if std::env::var("SC_TEST_DOCKER").as_deref() == Ok("denied") {
        let e = docker::list(&s, "containers").await.unwrap_err();
        assert!(e.contains("usermod -aG docker"), "{e}");
    } else {
        let c = docker::list(&s, "containers").await.expect("containers");
        println!("containers: {:?}", c.iter().map(|v| (&v["Names"], &v["State"])).collect::<Vec<_>>());
        assert!(!c.is_empty() && c.iter().all(|v| v["Names"].is_string() && v["State"].is_string()));
        let st = docker::list(&s, "stats").await.expect("stats");
        assert!(st.iter().all(|v| v["CPUPerc"].as_str().is_some_and(|p| p.ends_with('%'))));
        for kind in ["images", "volumes", "networks"] {
            assert!(!docker::list(&s, kind).await.expect(kind).is_empty(), "{kind}");
        }
    }
    assert_eq!(docker::list(&s, "rm -rf /").await.unwrap_err(), "Unknown list.");
    s.disconnect().await;
}
