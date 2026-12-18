//! One SSH connection carrying an interactive shell for the terminal, an exec
//! channel streaming stats once per second, and (once the Files app is opened)
//! an SFTP channel.

use crate::stats::{self, BlockReader, StatsView};
use russh::client::{self, Handle, Msg};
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

struct Client {
    verify: Verifier,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let fp = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        Ok((self.verify)(fp).await)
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
    handle: Handle<Client>,
    shell: ChannelWriteHalf<Msg>,
    tasks: Vec<JoinHandle<()>>,
    sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
}

impl SshSession {
    pub async fn connect(opts: ConnectOpts, verify: Verifier, events: EventSink) -> Result<Self, String> {
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(15)),
            keepalive_max: 3,
            ..Default::default()
        });
        let addr = (opts.host.as_str(), opts.port);
        let mut handle = tokio::time::timeout(Duration::from_secs(15), client::connect(config, addr, Client { verify }))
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
            while let Some(msg) = shell_rx.wait().await {
                match msg {
                    ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                        let s = dec.push(&data);
                        if !s.is_empty() {
                            ev(Event::Data(s));
                        }
                    }
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            ev(Event::Status { state: "closed", message: "Shell closed".into() });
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

        Ok(Self { handle, shell: shell_tx, tasks: vec![shell_task, stats_task], sftp: Default::default() })
    }

    pub async fn write(&self, data: &[u8]) -> Result<(), String> {
        self.shell.data(data).await.map_err(|e| e.to_string())
    }

    pub async fn resize(&self, cols: u32, rows: u32) -> Result<(), String> {
        self.shell.window_change(cols, rows, 0, 0).await.map_err(|e| e.to_string())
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
    use super::Utf8Stream;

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
