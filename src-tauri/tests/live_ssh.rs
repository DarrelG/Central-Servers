//! Talks to a real SSH server. Skipped unless SC_TEST_HOST is set, e.g.
//! SC_TEST_HOST=127.0.0.1 SC_TEST_PORT=2222 SC_TEST_USER=u SC_TEST_PASS=p cargo test --test live_ssh -- --nocapture
use central_servers_lib::ssh::{Auth, ConnectOpts, Event, SshSession};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn opts(pass: &str) -> Option<ConnectOpts> {
    let host = std::env::var("SC_TEST_HOST").ok()?;
    Some(ConnectOpts {
        host,
        port: std::env::var("SC_TEST_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(22),
        username: std::env::var("SC_TEST_USER").unwrap_or_default(),
        auth: Auth::Password(pass.into()),
        cols: 80,
        rows: 24,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn shell_stats_and_bad_password() {
    let Some(o) = opts(&std::env::var("SC_TEST_PASS").unwrap_or_default()) else { return };
    let out = Arc::new(Mutex::new(String::new()));
    let stats = Arc::new(Mutex::new(Vec::new()));
    let fp = Arc::new(Mutex::new(String::new()));
    let (o2, s2, f2) = (out.clone(), stats.clone(), fp.clone());
    let s = SshSession::connect(
        o,
        Arc::new(move |f| { *f2.lock().unwrap() = f; Box::pin(async { true }) }),
        Arc::new(move |e| match e {
            Event::Data(d) => o2.lock().unwrap().push_str(&d),
            Event::Stats(v) => s2.lock().unwrap().push(v),
            Event::Status { .. } => {}
        }),
    )
    .await
    .expect("connect");
    s.write(b"echo HELLO_$((6*7)); tput cols\n").await.unwrap();
    s.resize(120, 40).await.unwrap();
    tokio::time::sleep(Duration::from_millis(800)).await;
    s.write("tput cols; echo ünï°\n".as_bytes()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(3000)).await;
    let text = out.lock().unwrap().clone();
    println!("fingerprint {}", fp.lock().unwrap());
    println!("last stats {}", serde_json::to_string(stats.lock().unwrap().last().unwrap()).unwrap());
    assert!(text.contains("HELLO_42"));
    assert!(text.contains("120"));
    assert!(text.contains("ünï°"));
    assert!(stats.lock().unwrap().len() >= 2);
    assert!(fp.lock().unwrap().starts_with("SHA256:"));
    s.disconnect().await;

    let bad = SshSession::connect(opts("wrong").unwrap(), Arc::new(|_| Box::pin(async { true })), Arc::new(|_| {})).await;
    assert_eq!(bad.err().unwrap(), "Wrong username, password or key.");

    let refused = SshSession::connect(opts("x").unwrap(), Arc::new(|_| Box::pin(async { false })), Arc::new(|_| {})).await;
    assert_eq!(refused.err().unwrap(), "Server key not trusted. Connection cancelled.");
}

#[tokio::test(flavor = "multi_thread")]
async fn key_login() {
    let (Some(mut o), Ok(key)) = (opts(""), std::env::var("SC_TEST_KEY")) else { return };
    o.auth = Auth::Key { path: key, passphrase: std::env::var("SC_TEST_KEY_PASS").ok() };
    let s = SshSession::connect(o, Arc::new(|_| Box::pin(async { true })), Arc::new(|_| {})).await.expect("key login");
    s.disconnect().await;
}
