//! One SSH connection carrying an interactive shell for the terminal, an exec
//! channel streaming stats once per second, and (once the Files app is opened)
//! an SFTP channel.

use crate::stats::{self, BlockReader, StatsView};
use russh::client::{self, DisconnectReason, Handle, Msg};
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, ChannelWriteHalf, Disconnect};
use russh_sftp::client::SftpSession;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;

pub enum Auth {
    Password(String),
    Key { path: String, passphrase: Option<String> },
}

pub struct ConnectOpts {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: Auth,
    pub cols: u32,
    pub rows: u32,
}

#[derive(Debug, Clone)]
pub enum Event {
    Data(String),
    Stats(StatsView),
    /// state is "closed", "error" or "warn", like the old app.
    Status { state: &'static str, message: String },
}

/// Called with the server key fingerprint ("SHA256:..."). Resolves to true to trust it.
pub type Verifier = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;
pub type EventSink = Arc<dyn Fn(Event) + Send + Sync>;

/// Why the connection ended, filled in by the SSH library when it drops.
type Why = Arc<std::sync::Mutex<Option<String>>>;

/// How often this app tells the server "still here" when the user is idle.
/// Without it nothing goes from this PC to the server while the user only
/// watches, and some servers or networks close a line that looks silent.
const STILL_HERE_EVERY: Duration = Duration::from_secs(20);

struct Client {
    verify: Verifier,
    why: Why,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fp = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        Ok((self.verify)(fp).await)
    }

    async fn disconnected(&mut self, reason: DisconnectReason<Self::Error>) -> Result<(), Self::Error> {
        let text = match &reason {
            DisconnectReason::ReceivedDisconnect(info) if info.message.trim().is_empty() => {
                "The server ended the connection.".to_string()
            }
            DisconnectReason::ReceivedDisconnect(info) => format!("The server ended the connection: {}", info.message.trim()),
            DisconnectReason::Error(russh::Error::KeepaliveTimeout) => {
                "The server stopped answering. The network may have dropped.".to_string()
            }
            DisconnectReason::Error(e) => format!("Connection lost: {}", friendly(&e.to_string())),
        };
        if let Ok(mut w) = self.why.lock() {
            w.get_or_insert(text);
        }
        match reason {
            DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            DisconnectReason::Error(e) => Err(e),
        }
    }
}

/// What a command run with `SshSession::run` printed.
#[derive(Default, Debug)]
pub struct Output {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub status: Option<u32>,
}

pub struct SshSession {
    handle: Arc<Handle<Client>>,
    shell: ChannelWriteHalf<Msg>,
    tasks: Vec<JoinHandle<()>>,
    sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
    /// The server's address as the user typed it (for "can this PC reach a port?").
    host: String,
}

impl SshSession {
    pub async fn connect(opts: ConnectOpts, verify: Verifier, events: EventSink) -> Result<Self, String> {
        let config = Arc::new(client::Config {
            // No idle limit on this side: a session stays open for as long as
            // the server keeps answering, even if nobody types for days.
            inactivity_timeout: None,
            // Only a server that has not answered at all for ~2 minutes is
            // treated as gone (the network really dropped).
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 8,
            ..Default::default()
        });
        let addr = (opts.host.as_str(), opts.port);
        let why: Why = Default::default();
        let client = Client { verify, why: why.clone() };
        let mut handle = tokio::time::timeout(Duration::from_secs(15), client::connect(config, addr, client))
            .await
            .map_err(|_| "Timed out connecting to the server.".to_string())?
            .map_err(|e| match e {
                russh::Error::UnknownKey => "Server key not trusted. Connection cancelled.".to_string(),
                other => friendly(&other.to_string()),
            })?;

        let authed = match opts.auth {
            Auth::Password(pw) => handle.authenticate_password(&opts.username, pw).await,
            Auth::Key { path, passphrase } => {
                let key = russh::keys::load_secret_key(&path, passphrase.as_deref().filter(|p| !p.is_empty()))
                    .map_err(|e| format!("Cannot read key file: {e}"))?;
                let hash = handle.best_supported_rsa_hash().await.map_err(|e| e.to_string())?.flatten();
                handle
                    .authenticate_publickey(&opts.username, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                    .await
            }
        }
        .map_err(|e| e.to_string())?;
        if !authed.success() {
            return Err("Wrong username, password or key.".into());
        }
        let handle = Arc::new(handle);

        // "Still here" signal, sent whether or not the server is talking.
        // The library's own keepalive only fires when nothing arrives, and the
        // stats stream arrives every second, so on its own it never fires.
        let weak = Arc::downgrade(&handle);
        let still_here = tokio::spawn(async move {
            let mut tick = tokio::time::interval(STILL_HERE_EVERY);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(h) = weak.upgrade() else { break };
                if h.is_closed() || h.send_keepalive(true).await.is_err() {
                    break;
                }
            }
        });

        // Interactive shell.
        let shell = handle.channel_open_session().await.map_err(|e| e.to_string())?;
        shell
            .request_pty(false, "xterm-256color", opts.cols.max(1), opts.rows.max(1), 0, 0, &[])
            .await
            .map_err(|e| e.to_string())?;
        shell.request_shell(false).await.map_err(|e| e.to_string())?;
        let (mut shell_rx, shell_tx) = shell.split();

        let ev = events.clone();
        let shell_task = tokio::spawn(async move {
            let mut dec = Utf8Stream::default();
            let mut code: Option<u32> = None;
            while let Some(msg) = shell_rx.wait().await {
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        let s = dec.push(&data);
                        if !s.is_empty() {
                            ev(Event::Data(s));
                        }
                    }
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            // Give the library a moment to report why the line dropped.
            tokio::time::sleep(Duration::from_millis(600)).await;
            let reason = why.lock().ok().and_then(|w| w.clone());
            ev(Event::Status { state: "closed", message: closed_message(reason, code) });
        });

        // Stats stream.
        let ev = events.clone();
        let stats_task = match handle.channel_open_session().await {
            Ok(ch) => {
                if let Err(e) = ch.exec(false, stats::REMOTE_STATS_SCRIPT).await {
                    ev(Event::Status { state: "warn", message: format!("Stats unavailable: {e}") });
                }
                let (mut rx, _tx) = ch.split();
                tokio::spawn(async move {
                    let _keep = _tx;
                    let mut reader = BlockReader::default();
                    let mut prev: Option<stats::Sample> = None;
                    while let Some(msg) = rx.wait().await {
                        if let ChannelMsg::Data { data } = msg {
                            for block in reader.feed(&data) {
                                let sample = stats::parse_block(&block);
                                if sample.cpu_times.is_none() {
                                    continue;
                                }
                                ev(Event::Stats(stats::to_view(&sample, prev.as_ref())));
                                prev = Some(sample);
                            }
                        }
                    }
                })
            }
            Err(e) => {
                ev(Event::Status { state: "warn", message: format!("Stats unavailable: {e}") });
                tokio::spawn(async {})
            }
        };

        Ok(Self { handle, shell: shell_tx, tasks: vec![shell_task, stats_task, still_here], sftp: Default::default(), host: opts.host.clone() })
    }

    pub async fn write(&self, data: &[u8]) -> Result<(), String> {
        self.shell.data(data).await.map_err(|e| e.to_string())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.shell.window_change(cols, rows, 0, 0).await.map_err(|e| e.to_string())
    }

    /// Whether this PC can open a TCP connection to one port of the server
    /// (firewalls in between included). Only this server's own address is
    /// ever tried; nothing is sent once connected.
    pub async fn reach(&self, port: u16) -> Result<bool, String> {
        let addr = (self.host.as_str(), port);
        // Refused, unreachable or no answer within a few seconds: not reachable.
        Ok(matches!(tokio::time::timeout(Duration::from_secs(4), tokio::net::TcpStream::connect(addr)).await, Ok(Ok(_))))
    }

    /// Runs a command on the server in its own channel, beside the shell.
    pub async fn exec(&self, command: &str) -> Result<russh::Channel<Msg>, String> {
        let ch = self.handle.channel_open_session().await.map_err(|e| e.to_string())?;
        ch.exec(true, command).await.map_err(|e| e.to_string())?;
        Ok(ch)
    }

    /// Runs a short command and collects what it printed and its exit code.
    /// Output past `max_bytes` is cut off.
    pub async fn run(&self, command: &str, timeout: Duration, max_bytes: usize) -> Result<Output, String> {
        let mut ch = self.exec(command).await?;
        let mut out = Output::default();
        let read = async {
            while let Some(msg) = ch.wait().await {
                match msg {
                    ChannelMsg::Data { data } if out.stdout.len() < max_bytes => out.stdout.extend_from_slice(&data),
                    ChannelMsg::ExtendedData { data, .. } if out.stderr.len() < 64 * 1024 => out.stderr.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => out.status = Some(exit_status),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
        };
        if tokio::time::timeout(timeout, read).await.is_err() {
            let _ = ch.close().await;
            return Err("The server took too long to answer.".into());
        }
        Ok(out)
    }

    /// The SFTP session for the Files app, opened on first use and then reused.
    pub async fn sftp(&self) -> Result<Arc<SftpSession>, String> {
        let mut slot = self.sftp.lock().await;
        if let Some(s) = slot.as_ref() {
            return Ok(s.clone());
        }
        let ch = self.handle.channel_open_session().await.map_err(|e| e.to_string())?;
        ch.request_subsystem(true, "sftp").await.map_err(|e| e.to_string())?;
        let sftp = SftpSession::new(ch.into_stream())
            .await
            .map_err(|e| format!("The server does not offer SFTP: {e}"))?;
        let sftp = Arc::new(sftp);
        *slot = Some(sftp.clone());
        Ok(sftp)
    }

    pub async fn disconnect(&self) {
        let _ = self.handle.disconnect(Disconnect::ByApplication, "bye", "en").await;
        for t in &self.tasks {
            t.abort();
        }
    }
}

/// The line shown when the terminal ends, with the real cause when known.
fn closed_message(reason: Option<String>, code: Option<u32>) -> String {
    match (reason, code) {
        (Some(r), _) => format!("Shell closed. {r}"),
        (None, Some(0)) | (None, None) => "Shell closed".into(),
        (None, Some(c)) => format!("Shell closed (exit code {c})"),
    }
}

fn friendly(msg: &str) -> String {
    let lower = msg.to_lowercase();
    if lower.contains("connection refused") {
        "Connection refused. Is SSH running on the server, and is the port right?".into()
    } else if lower.contains("failed to lookup") || lower.contains("no such host") || lower.contains("name or service not known") {
        "Can't find that host name. Try the server's IP address.".into()
    } else {
        msg.to_string()
    }
}

/// Turns a byte stream into text without breaking characters that are split
/// across two network packets.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, chunk: &[u8]) -> String {
        self.carry.extend_from_slice(chunk);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.carry) {
                Ok(s) => {
                    out.push_str(s);
                    self.carry.clear();
                    return out;
                }
                Err(e) => {
                    let good = e.valid_up_to();
                    out.push_str(std::str::from_utf8(&self.carry[..good]).unwrap());
                    match e.error_len() {
                        // Incomplete character at the end: keep it for next time.
                        None => {
                            self.carry.drain(..good);
                            return out;
                        }
                        Some(bad) => {
                            out.push('\u{FFFD}');
                            self.carry.drain(..good + bad);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{closed_message, Utf8Stream};

    #[test]
    fn closed_message_says_why() {
        assert_eq!(closed_message(None, None), "Shell closed");
        assert_eq!(closed_message(None, Some(0)), "Shell closed");
        assert_eq!(closed_message(None, Some(130)), "Shell closed (exit code 130)");
        assert_eq!(
            closed_message(Some("The server ended the connection.".into()), Some(0)),
            "Shell closed. The server ended the connection."
        );
    }

    #[test]
    fn utf8_split_across_chunks() {
        let text = "héllo °C 日本";
        let bytes = text.as_bytes();
        let mut d = Utf8Stream::default();
        let mut out = String::new();
        for b in bytes.chunks(1) {
            out.push_str(&d.push(b));
        }
        assert_eq!(out, text);
    }

    #[test]
    fn utf8_invalid_bytes_replaced() {
        let mut d = Utf8Stream::default();
        assert_eq!(d.push(b"a\xffb"), "a\u{FFFD}b");
    }
}
