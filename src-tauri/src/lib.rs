//! Tauri side of Server Console: commands the window calls, and events it listens to.

pub mod settings;
pub mod ssh;
pub mod stats;

use settings::{Profile, Store};
use ssh::{Auth, ConnectOpts, Event, SshSession};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{oneshot, Mutex};

#[derive(Default)]
struct AppState {
    session: Mutex<Option<Arc<SshSession>>>,
    /// Waiting answer for the "trust this new server?" prompt.
    host_prompt: std::sync::Mutex<Option<oneshot::Sender<bool>>>,
    /// Kept alive for the whole run: on Linux, copied text disappears when
    /// the clipboard owner is dropped.
    clipboard: std::sync::Mutex<Option<arboard::Clipboard>>,
}

#[derive(Serialize)]
struct LoadResult {
    profile: Option<Profile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectArgs {
    host: String,
    port: u32,
    username: String,
    auth_method: String,
    password: Option<String>,
    key_path: Option<String>,
    passphrase: Option<String>,
    cols: u32,
    rows: u32,
}

#[derive(Serialize)]
struct ConnectResult {
    ok: bool,
    error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HostKeyPrompt {
    host_id: String,
    fingerprint: String,
    /// "new" asks the user; "changed" only informs, the connection is refused.
    kind: &'static str,
    saved: Option<String>,
}

#[derive(Serialize, Clone)]
struct StatusPayload {
    state: &'static str,
    message: String,
}

fn fail(msg: impl Into<String>) -> ConnectResult {
    ConnectResult { ok: false, error: Some(msg.into()) }
}

#[tauri::command]
fn settings_load(app: AppHandle) -> LoadResult {
    LoadResult { profile: Store::load(&app).profile }
}

#[tauri::command]
async fn keyfile_pick(app: AppHandle) -> Option<String> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title("Choose SSH private key").pick_file(move |p| {
        let _ = tx.send(p.and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()));
    });
    rx.await.ok().flatten()
}

/// Returns true if a saved key existed and was removed. The window asks for
/// confirmation before calling this.
#[tauri::command]
fn host_forget(app: AppHandle, host_id: String) -> bool {
    if host_id.len() > 300 {
        return false;
    }
    let mut s = Store::load(&app);
    if s.known_hosts.remove(&host_id).is_none() {
        return false;
    }
    s.save(&app).is_ok()
}

#[tauri::command]
fn host_key_answer(state: State<'_, AppState>, accept: bool) {
    if let Some(tx) = state.host_prompt.lock().unwrap().take() {
        let _ = tx.send(accept);
    }
}

#[tauri::command]
async fn ssh_connect(app: AppHandle, state: State<'_, AppState>, opts: ConnectArgs) -> Result<ConnectResult, ()> {
    // Validate everything coming from the window.
    let host = opts.host.trim().to_string();
    let username = opts.username.trim().to_string();
    if host.is_empty() || host.len() > 255 || username.is_empty() || username.len() > 255 {
        return Ok(fail("Please fill in host, port, username and login details."));
    }
    let port = if opts.port == 0 { 22 } else { opts.port };
    let Ok(port) = u16::try_from(port) else { return Ok(fail("Port must be between 1 and 65535.")) };
    let key_path = opts.key_path.unwrap_or_default().trim().to_string();
    let auth = match opts.auth_method.as_str() {
        "password" => Auth::Password(opts.password.unwrap_or_default()),
        "key" if !key_path.is_empty() && key_path.len() <= 4096 => {
            Auth::Key { path: key_path.clone(), passphrase: opts.passphrase }
        }
        _ => return Ok(fail("Please fill in host, port, username and login details.")),
    };

    if let Some(old) = state.session.lock().await.take() {
        old.disconnect().await;
    }

    let host_id = format!("{host}:{port}");
    let verify: ssh::Verifier = {
        let app = app.clone();
        let host_id = host_id.clone();
        Arc::new(move |fp: String| {
            let app = app.clone();
            let host_id = host_id.clone();
            Box::pin(async move { verify_host_key(&app, &host_id, fp).await })
        })
    };
    let events: ssh::EventSink = {
        let app = app.clone();
        Arc::new(move |e: Event| {
            let _ = match e {
                Event::Data(d) => app.emit("ssh-data", d),
                Event::Stats(s) => app.emit("ssh-stats", s),
                Event::Status { state, message } => app.emit("ssh-status", StatusPayload { state, message }),
            };
        })
    };

    let connect = ConnectOpts { host: host.clone(), port, username: username.clone(), auth, cols: opts.cols, rows: opts.rows };
    match SshSession::connect(connect, verify, events).await {
        Ok(session) => {
            *state.session.lock().await = Some(Arc::new(session));
            let mut s = Store::load(&app);
            s.profile = Some(Profile {
                host,
                port,
                username,
                auth_method: opts.auth_method,
                key_path,
            });
            let _ = s.save(&app);
            Ok(ConnectResult { ok: true, error: None })
        }
        Err(e) => Ok(fail(e)),
    }
}

/// Trust-on-first-use host key check, like OpenSSH's known_hosts.
async fn verify_host_key(app: &AppHandle, host_id: &str, fingerprint: String) -> bool {
    let mut store = Store::load(app);
    match store.known_hosts.get(host_id) {
        Some(saved) if *saved == fingerprint => return true,
        Some(saved) => {
            let _ = app.emit(
                "host-key-prompt",
                HostKeyPrompt { host_id: host_id.into(), fingerprint, kind: "changed", saved: Some(saved.clone()) },
            );
            return false;
        }
        None => {}
    }
    let (tx, rx) = oneshot::channel();
    *app.state::<AppState>().host_prompt.lock().unwrap() = Some(tx);
    let _ = app.emit(
        "host-key-prompt",
        HostKeyPrompt { host_id: host_id.into(), fingerprint: fingerprint.clone(), kind: "new", saved: None },
    );
    if !rx.await.unwrap_or(false) {
        return false;
    }
    store.known_hosts.insert(host_id.into(), fingerprint);
    let _ = store.save(app);
    true
}

#[tauri::command]
async fn ssh_input(state: State<'_, AppState>, data: String) -> Result<(), String> {
    if data.len() > 1 << 20 {
        return Err("Too much data at once.".into());
    }
    let session = state.session.lock().await.clone();
    match session {
        Some(s) => s.write(data.as_bytes()).await,
        None => Ok(()),
    }
}

#[tauri::command]
async fn ssh_resize(state: State<'_, AppState>, cols: u32, rows: u32) -> Result<(), String> {
    if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Ok(());
    }
    let session = state.session.lock().await.clone();
    match session {
        Some(s) => s.resize(cols, rows).await,
        None => Ok(()),
    }
}

#[tauri::command]
async fn ssh_disconnect(state: State<'_, AppState>) -> Result<bool, ()> {
    if let Some(s) = state.session.lock().await.take() {
        s.disconnect().await;
    }
    Ok(true)
}

fn with_clipboard<T>(state: &AppState, f: impl FnOnce(&mut arboard::Clipboard) -> Option<T>) -> Option<T> {
    let mut guard = state.clipboard.lock().unwrap();
    if guard.is_none() {
        *guard = arboard::Clipboard::new().ok();
    }
    guard.as_mut().and_then(f)
}

#[tauri::command]
fn clipboard_read(state: State<'_, AppState>) -> String {
    with_clipboard(&state, |c| c.get_text().ok()).unwrap_or_default()
}

#[tauri::command]
fn clipboard_write(state: State<'_, AppState>, text: String) {
    with_clipboard(&state, |c| c.set_text(text).ok());
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .setup(|app| {
            // The window only ever shows our own page: block navigation to anything
            // else (a link, or a file dropped onto the window).
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("Server Console")
                .inner_size(1280.0, 800.0)
                .min_inner_size(900.0, 560.0)
                .background_color(tauri::window::Color(0x0d, 0x11, 0x17, 0xff))
                .disable_drag_drop_handler()
                .on_navigation(|url| {
                    // `tauri dev` serves ui/ from its own server on 127.0.0.1;
                    // allow that only in debug builds.
                    let dev_host = cfg!(debug_assertions) && url.host_str() == Some("127.0.0.1");
                    (dev_host
                        || matches!(url.host_str(), Some("localhost") | Some("tauri.localhost")))
                        && matches!(url.scheme(), "tauri" | "http" | "https")
                })
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_load,
            keyfile_pick,
            host_forget,
            host_key_answer,
            ssh_connect,
            ssh_input,
            ssh_resize,
            ssh_disconnect,
            clipboard_read,
            clipboard_write,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Server Console");
}
