//! Tauri side of Central Servers: commands the window calls, and events it listens to.

pub mod docker;
pub mod logs;
pub mod ports;
pub mod secrets;
pub mod files;
pub mod index;
pub mod settings;
pub mod ssh;
pub mod stats;
pub mod sysinfo;

use settings::{Profile, Store};
use ssh::{Auth, ConnectOpts, Event, SshSession};
use serde::{Deserialize, Serialize};
use russh_sftp::client::SftpSession;
use std::collections::HashMap;
use index::Index;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::{oneshot, Mutex};

#[derive(Default)]
struct AppState {
    /// One SSH session per pane in the window, keyed by the pane's id.
    sessions: Mutex<HashMap<u32, Arc<SshSession>>>,
    /// Waiting answers for "trust this new server?" prompts, by pane id.
    host_prompts: std::sync::Mutex<HashMap<u32, oneshot::Sender<bool>>>,
    /// Local files picked for upload, by token, until the window says where to
    /// put them. The window only ever sees the names.
    uploads: std::sync::Mutex<HashMap<u32, Vec<PathBuf>>>,
    /// Each pane's file index, and where it is saved on this PC.
    indexes: std::sync::Mutex<HashMap<u32, PaneIndex>>,
    /// Stop flags for running scans, by pane id.
    scans: std::sync::Mutex<HashMap<u32, Arc<AtomicBool>>>,
    next_upload: std::sync::atomic::AtomicU32,
    /// Stop flags for running copies to this PC, by pane id.
    copies: std::sync::Mutex<HashMap<u32, Arc<AtomicBool>>>,
    /// Folders holding what was copied from servers, oldest first.
    clips: std::sync::Mutex<Vec<PathBuf>>,
    /// Pane ids are unique across all windows, so a pane can move between them.
    next_pane: std::sync::atomic::AtomicU32,
    next_window: std::sync::atomic::AtomicU32,
    /// Which window shows each pane (by window label). Closing a window
    /// disconnects the servers shown in it.
    owners: std::sync::Mutex<HashMap<u32, String>>,
    /// Panes on their way to a new window, waiting for it to load.
    handoffs: std::sync::Mutex<HashMap<String, serde_json::Value>>,
    /// Terminal output kept back while a pane moves between windows, so
    /// nothing is lost in between. Given to the window that takes the pane.
    held: std::sync::Mutex<HashMap<u32, Vec<String>>>,
    /// When each window was last focused: the latest is taken to be on top
    /// where windows overlap.
    focused: std::sync::Mutex<HashMap<String, u64>>,
    focus_count: std::sync::atomic::AtomicU64,
    /// Kept alive for the whole run: on Linux, copied text disappears when
    /// the clipboard owner is dropped.
    clipboard: std::sync::Mutex<Option<arboard::Clipboard>>,
}

#[derive(Serialize)]
struct LoadResult {
    profile: Option<Profile>,
    /// "My servers", most recently used first.
    servers: Vec<Profile>,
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
    /// Index the server's files for search (the connect dialog's checkbox).
    #[serde(default = "yes")]
    index: bool,
    /// Open the pane first and index in the background.
    #[serde(default)]
    index_background: bool,
    /// Keep the index on this PC after disconnecting. When off, the saved
    /// copy is deleted on disconnect and when the app closes.
    #[serde(default = "yes")]
    index_keep: bool,
    /// Save to "My servers", with the password or passphrase kept on this PC.
    /// When on and none is typed, the kept one is used. When off, the server
    /// leaves the list and its kept password is forgotten after connecting.
    #[serde(default)]
    remember: bool,
}

fn yes() -> bool {
    true
}

#[derive(Clone)]
struct PaneIndex {
    ix: Arc<std::sync::Mutex<Index>>,
    file: Option<PathBuf>,
    /// "user@host:port": which server's settings (folders to index) apply.
    key: String,
    /// False when the user chose not to index: nothing is learned or saved
    /// until they scan from the Files app.
    enabled: Arc<AtomicBool>,
    /// Keep the saved copy after disconnecting ("Keep index on this PC").
    keep: bool,
}

/// The folders to index for a server: the user's choice or the defaults.
fn index_roots(app: &AppHandle, key: &str) -> Vec<String> {
    Store::load(app)
        .index_roots
        .get(key)
        .cloned()
        .unwrap_or_else(|| index::DEFAULT_ROOTS.iter().map(|s| s.to_string()).collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectResult {
    ok: bool,
    error: Option<String>,
    index: Option<index::Info>,
    /// True when the index was loaded from this PC instead of scanned.
    index_cached: bool,
    /// True when a scan is running in the background for this pane.
    index_pending: bool,
}

#[derive(Serialize, Clone)]
struct IndexDone {
    id: u32,
    info: index::Info,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct IndexProgress {
    id: u32,
    count: usize,
    path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HostKeyPrompt {
    id: u32,
    host_id: String,
    fingerprint: String,
    /// "new" asks the user; "changed" only informs, the connection is refused.
    kind: &'static str,
    saved: Option<String>,
}

#[derive(Serialize, Clone)]
struct StatusPayload {
    id: u32,
    state: &'static str,
    message: String,
}

#[derive(Serialize, Clone)]
struct DataPayload {
    id: u32,
    data: String,
}

#[derive(Serialize, Clone)]
struct StatsPayload {
    id: u32,
    stats: stats::StatsView,
}

fn fail(msg: impl Into<String>) -> ConnectResult {
    ConnectResult { ok: false, error: Some(msg.into()), index: None, index_cached: false, index_pending: false }
}

#[tauri::command]
fn settings_load(app: AppHandle) -> LoadResult {
    let s = Store::load(&app);
    LoadResult { profile: s.profile, servers: s.servers }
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
fn host_key_answer(state: State<'_, AppState>, id: u32, accept: bool) {
    if let Some(tx) = state.host_prompts.lock().unwrap().remove(&id) {
        let _ = tx.send(accept);
    }
}

#[tauri::command]
async fn ssh_connect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    id: u32,
    opts: ConnectArgs,
) -> Result<ConnectResult, ()> {
    state.owners.lock().unwrap().insert(id, window.label().to_string());
    // Validate everything coming from the window.
    let host = opts.host.trim().to_string();
    let username = opts.username.trim().to_string();
    if host.is_empty() || host.len() > 255 || username.is_empty() || username.len() > 255 {
        return Ok(fail("Please fill in host, port, username and login details."));
    }
    let port = if opts.port == 0 { 22 } else { opts.port };
    let Ok(port) = u16::try_from(port) else { return Ok(fail("Port must be between 1 and 65535.")) };
    let key_path = opts.key_path.unwrap_or_default().trim().to_string();
    // A typed password wins; an empty field means "use the remembered one".
    let typed = match opts.auth_method.as_str() {
        "password" => opts.password.clone().filter(|p| !p.is_empty()),
        _ => opts.passphrase.clone().filter(|p| !p.is_empty()),
    };
    let kind = if opts.auth_method == "password" { secrets::Kind::Password } else { secrets::Kind::Passphrase };
    let saved = if typed.is_none() && opts.remember { secrets::get(kind, &username, &host, port) } else { None };
    let used_saved = saved.is_some();
    let secret = typed.clone().or(saved);
    let auth = match opts.auth_method.as_str() {
        "password" => Auth::Password(secret.unwrap_or_default()),
        "key" if !key_path.is_empty() && key_path.len() <= 4096 => {
            Auth::Key { path: key_path.clone(), passphrase: secret }
        }
        _ => return Ok(fail("Please fill in host, port, username and login details.")),
    };

    // Reconnecting a pane replaces its old session.
    let old = state.sessions.lock().await.remove(&id);
    if let Some(old) = old {
        old.disconnect().await;
    }

    let host_id = format!("{host}:{port}");
    let verify: ssh::Verifier = {
        let app = app.clone();
        let host_id = host_id.clone();
        Arc::new(move |fp: String| {
            let app = app.clone();
            let host_id = host_id.clone();
            Box::pin(async move { verify_host_key(&app, id, &host_id, fp).await })
        })
    };
    let events: ssh::EventSink = {
        let app = app.clone();
        Arc::new(move |e: Event| {
            let _ = match e {
                Event::Data(data) => {
                    let state = app.state::<AppState>();
                    let mut held = state.held.lock().unwrap();
                    match held.get_mut(&id) {
                        // Capped: a window that never loads must not eat memory.
                        Some(buf) if buf.iter().map(String::len).sum::<usize>() < 8 << 20 => {
                            buf.push(data);
                            Ok(())
                        }
                        Some(_) => Ok(()),
                        None => {
                            drop(held);
                            app.emit("ssh-data", DataPayload { id, data })
                        }
                    }
                }
                Event::Stats(stats) => app.emit("ssh-stats", StatsPayload { id, stats }),
                Event::Status { state, message } => app.emit("ssh-status", StatusPayload { id, state, message }),
            };
        })
    };

    let connect = ConnectOpts { host: host.clone(), port, username: username.clone(), auth, cols: opts.cols, rows: opts.rows };
    match SshSession::connect(connect, verify, events).await {
        Ok(session) => {
            let session = Arc::new(session);
            let replaced = state.sessions.lock().await.insert(id, session.clone());
            if let Some(old) = replaced {
                old.disconnect().await;
            }
            // The file index, if the user wants one: the saved copy for this
            // server and user if there is one, otherwise a scan, either now
            // (the pane opens after it) or in the background.
            close_index(&state, id).await;
            let file = app.path().app_data_dir().ok().map(|d| index::cache_file(&d, &username, &host, port));
            // Not keeping it: a copy saved on an earlier connect goes now.
            if opts.index && !opts.index_keep {
                if let Some(f) = &file {
                    let _ = std::fs::remove_file(f);
                }
            }
            let cached = match (&file, opts.index && opts.index_keep) {
                (Some(f), true) => tokio::task::spawn_blocking({
                    let f = f.clone();
                    move || Index::load(&f).ok()
                })
                .await
                .ok()
                .flatten(),
                _ => None,
            };
            let index_cached = cached.is_some();
            let index_pending = opts.index && !index_cached && opts.index_background;
            let key = format!("{username}@{host}:{port}");
            let ix = match cached {
                Some(ix) => ix,
                None if opts.index && !opts.index_background => run_scan(&app, &state, id, &session, &key).await,
                // Not indexed (yet): empty, with no scan time.
                None => Index::new(),
            };
            let info = ix.info();
            let pane_ix = PaneIndex {
                ix: Arc::new(std::sync::Mutex::new(ix)),
                file,
                key: key.clone(),
                enabled: Arc::new(AtomicBool::new(opts.index)),
                keep: opts.index_keep,
            };
            state.indexes.lock().unwrap().insert(id, pane_ix);
            if opts.index && !index_cached && !index_pending {
                save_index(&state, id).await;
            }
            if index_pending {
                let (app, session) = (app.clone(), session.clone());
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<AppState>();
                    let fresh = run_scan(&app, &state, id, &session, &key).await;
                    // The pane may have been closed or reconnected meanwhile.
                    let same = state.sessions.lock().await.get(&id).is_some_and(|s| Arc::ptr_eq(s, &session));
                    if same {
                        if let Some(info) = use_scan(&state, id, fresh).await {
                            let _ = app.emit("index-done", IndexDone { id, info });
                        }
                    }
                });
            }
            // Remember (or forget) the password only once it has worked.
            let mut remember = opts.remember;
            let mut remember_error = None;
            if !opts.remember {
                secrets::forget(&username, &host, port);
            } else if let Some(t) = &typed {
                if let Err(e) = secrets::set(kind, &username, &host, port, t) {
                    remember = false;
                    remember_error = Some(e);
                }
            }
            let mut s = Store::load(&app);
            let profile = Profile {
                host,
                port,
                username,
                auth_method: opts.auth_method,
                key_path,
                index: opts.index,
                index_background: opts.index_background,
                index_keep: opts.index_keep,
                remember,
            };
            if opts.remember {
                s.save_server(profile.clone());
            } else {
                s.remove_server(&profile.host, profile.port, &profile.username);
            }
            s.profile = Some(profile);
            let _ = s.save(&app);
            Ok(ConnectResult { ok: true, error: remember_error, index: Some(info), index_cached, index_pending })
        }
        // The remembered one stopped working (changed on the server): say so.
        Err(e) if used_saved => {
            Ok(fail(format!("{e} The remembered {} may be out of date: type it again.", if kind == secrets::Kind::Password { "password" } else { "passphrase" })))
        }
        Err(e) => Ok(fail(e)),
    }
}

/// Trust-on-first-use host key check, like OpenSSH's known_hosts.
async fn verify_host_key(app: &AppHandle, id: u32, host_id: &str, fingerprint: String) -> bool {
    let store = Store::load(app);
    match store.known_hosts.get(host_id) {
        Some(saved) if *saved == fingerprint => return true,
        Some(saved) => {
            let _ = app.emit(
                "host-key-prompt",
                HostKeyPrompt { id, host_id: host_id.into(), fingerprint, kind: "changed", saved: Some(saved.clone()) },
            );
            return false;
        }
        None => {}
    }
    let (tx, rx) = oneshot::channel();
    app.state::<AppState>().host_prompts.lock().unwrap().insert(id, tx);
    let _ = app.emit(
        "host-key-prompt",
        HostKeyPrompt { id, host_id: host_id.into(), fingerprint: fingerprint.clone(), kind: "new", saved: None },
    );
    if !rx.await.unwrap_or(false) {
        return false;
    }
    // Another pane may have saved keys meanwhile: reload before writing.
    let mut store = Store::load(app);
    store.known_hosts.insert(host_id.into(), fingerprint);
    let _ = store.save(app);
    true
}

#[tauri::command]
async fn ssh_input(state: State<'_, AppState>, id: u32, data: String) -> Result<(), String> {
    if data.len() > 1 << 20 {
        return Err("Too much data at once.".into());
    }
    let session = state.sessions.lock().await.get(&id).cloned();
    match session {
        Some(s) => s.write(data.as_bytes()).await,
        None => Ok(()),
    }
}

#[tauri::command]
async fn ssh_resize(state: State<'_, AppState>, id: u32, cols: u32, rows: u32) -> Result<(), String> {
    if !(1..=1000).contains(&cols) || !(1..=1000).contains(&rows) {
        return Ok(());
    }
    let session = state.sessions.lock().await.get(&id).cloned();
    match session {
        Some(s) => s.resize(cols, rows).await,
        None => Ok(()),
    }
}

#[tauri::command]
async fn ssh_disconnect(state: State<'_, AppState>, id: u32) -> Result<bool, ()> {
    drop_pane(&state, id).await;
    Ok(true)
}

async fn drop_pane(state: &AppState, id: u32) {
    state.owners.lock().unwrap().remove(&id);
    stop_scan(state, id);
    stop_copy(state, id);
    close_index(state, id).await;
    let session = state.sessions.lock().await.remove(&id);
    if let Some(s) = session {
        s.disconnect().await;
    }
}

// ---------- Remembered passwords ----------

/// Whether a password (or key passphrase) is remembered for this login.
/// Only yes or no: the secret itself never goes to the window.
#[tauri::command]
fn secret_saved(host: String, port: u16, username: String, kind: String) -> bool {
    let kind = if kind == "key" { secrets::Kind::Passphrase } else { secrets::Kind::Password };
    secrets::get(kind, username.trim(), host.trim(), if port == 0 { 22 } else { port }).is_some()
}

/// Takes a server off "My servers" and forgets its kept password and
/// passphrase. Returns the list left.
#[tauri::command]
fn server_remove(app: AppHandle, host: String, port: u16, username: String) -> Vec<Profile> {
    let (host, username, port) = (host.trim().to_string(), username.trim().to_string(), if port == 0 { 22 } else { port });
    secrets::forget(&username, &host, port);
    let mut s = Store::load(&app);
    s.remove_server(&host, port, &username);
    if let Some(p) = s.profile.as_mut().filter(|p| p.same_login(&host, port, &username)) {
        p.remember = false;
    }
    let _ = s.save(&app);
    s.servers
}

// ---------- Windows ----------
// A pane dragged out of a window opens in a window of its own. Its SSH
// session lives here on the Rust side, so it simply carries on: only the
// window that shows it changes.

/// A new pane id, unique across all windows.
#[tauri::command]
fn pane_id(state: State<'_, AppState>) -> u32 {
    state.next_pane.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
}

#[derive(Deserialize)]
struct WindowRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The pane ids in a list of panes sent by the window.
fn pane_ids(panes: &serde_json::Value) -> Result<Vec<u32>, String> {
    let list = panes.as_array().filter(|l| !l.is_empty() && l.len() <= 64).ok_or("No panes.")?;
    list.iter()
        .map(|p| p["id"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or_else(|| "Bad pane.".to_string()))
        .collect()
}

fn build_window<M: Manager<tauri::Wry>>(
    manager: &M,
    label: &str,
    title: &str,
    rect: Option<&WindowRect>,
) -> tauri::Result<tauri::WebviewWindow> {
    // The window only ever shows our own page: block navigation to anything
    // else (a link, or a file dropped onto the window).
    let mut b = tauri::WebviewWindowBuilder::new(manager, label, tauri::WebviewUrl::default())
        .title(title)
        .background_color(tauri::window::Color(0x0d, 0x11, 0x17, 0xff))
        .disable_drag_drop_handler()
        .on_navigation(|url| {
            // `tauri dev` serves ui/ from its own server on 127.0.0.1;
            // allow that only in debug builds.
            let dev_host = cfg!(debug_assertions) && url.host_str() == Some("127.0.0.1");
            (dev_host || matches!(url.host_str(), Some("localhost") | Some("tauri.localhost")))
                && matches!(url.scheme(), "tauri" | "http" | "https")
        });
    b = match rect {
        Some(r) => b
            .inner_size(r.width.clamp(640.0, 4000.0), r.height.clamp(420.0, 3000.0))
            .min_inner_size(640.0, 420.0)
            .position(r.x.clamp(-10000.0, 10000.0), r.y.clamp(-10000.0, 10000.0)),
        None => b.inner_size(1280.0, 800.0).min_inner_size(900.0, 560.0),
    };
    b.build()
}

/// Starts keeping back the output of panes about to move to another window.
#[tauri::command]
fn window_hold(state: State<'_, AppState>, ids: Vec<u32>) {
    let mut held = state.held.lock().unwrap();
    for id in ids.into_iter().take(64) {
        held.entry(id).or_default();
    }
}

/// Stops keeping output back; what was kept goes to the window as usual.
fn release(app: &AppHandle, state: &AppState, ids: &[u32]) {
    let mut held = state.held.lock().unwrap();
    for id in ids {
        for data in held.remove(id).unwrap_or_default() {
            let _ = app.emit("ssh-data", DataPayload { id: *id, data });
        }
    }
}

/// Takes the kept-back output of these panes, and stops keeping it.
fn take_held(state: &AppState, ids: &[u32]) -> HashMap<u32, Vec<String>> {
    let mut held = state.held.lock().unwrap();
    ids.iter().filter_map(|id| held.remove(id).map(|v| (*id, v))).collect()
}

#[tauri::command]
fn window_release(app: AppHandle, state: State<'_, AppState>, ids: Vec<u32>) {
    release(&app, &state, &ids);
}

/// Moves panes into a new window at the given place on screen.
#[tauri::command]
async fn window_open(
    app: AppHandle,
    state: State<'_, AppState>,
    panes: serde_json::Value,
    title: String,
    rect: WindowRect,
) -> Result<(), String> {
    let ids = pane_ids(&panes)?;
    let n = state.next_window.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let label = format!("w-{n}");
    let title: String = title.chars().filter(|c| !c.is_control()).take(200).collect();
    state.handoffs.lock().unwrap().insert(label.clone(), panes);
    if let Err(e) = build_window(&app, &label, &title, Some(&rect)) {
        state.handoffs.lock().unwrap().remove(&label);
        release(&app, &state, &ids);
        return Err(format!("Could not open a new window: {e}"));
    }
    let mut owners = state.owners.lock().unwrap();
    for id in ids {
        owners.insert(id, label.clone());
    }
    Ok(())
}

#[derive(Serialize, Clone)]
struct Handoff {
    panes: serde_json::Value,
    /// Output that arrived while the panes were moving, by pane id.
    held: HashMap<u32, Vec<String>>,
    /// Where in the window they were dropped (page coordinates), if dropped.
    at: Option<(f64, f64)>,
}

/// The app window (other than `except`) under a point on screen, and the
/// point inside it in page coordinates. `x`, `y` are the caller's screen
/// coordinates (CSS pixels of the calling window).
fn window_under(
    app: &AppHandle,
    state: &AppState,
    caller: &tauri::WebviewWindow,
    x: f64,
    y: f64,
) -> Option<(tauri::WebviewWindow, f64, f64)> {
    let scale = caller.scale_factor().ok()?;
    let (px, py) = (x * scale, y * scale);
    let focused = state.focused.lock().unwrap();
    let mut best: Option<(u64, tauri::WebviewWindow, f64, f64)> = None;
    for (label, w) in app.webview_windows() {
        if label == caller.label() || !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
            continue;
        }
        let (Ok(pos), Ok(size), Ok(ws)) = (w.inner_position(), w.inner_size(), w.scale_factor()) else { continue };
        let inside = px >= pos.x as f64
            && py >= pos.y as f64
            && px < pos.x as f64 + size.width as f64
            && py < pos.y as f64 + size.height as f64;
        if !inside {
            continue;
        }
        let rank = focused.get(&label).copied().unwrap_or(0);
        if best.as_ref().is_none_or(|b| rank >= b.0) {
            best = Some((rank, w, (px - pos.x as f64) / ws, (py - pos.y as f64) / ws));
        }
    }
    best.map(|(_, w, cx, cy)| (w, cx, cy))
}

#[derive(Serialize, Clone)]
struct DropHover {
    x: f64,
    y: f64,
    title: String,
}

/// While a pane is dragged outside its window: shows it over the app window
/// under the pointer, and clears it from the others. Returns that window's
/// label. No point (None) clears them all.
#[tauri::command]
fn window_hover(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    x: Option<f64>,
    y: Option<f64>,
    title: String,
) -> Option<String> {
    let hit = match (x, y) {
        (Some(x), Some(y)) => window_under(&app, &state, &window, x, y),
        _ => None,
    };
    let title: String = title.chars().filter(|c| !c.is_control()).take(200).collect();
    for (label, w) in app.webview_windows() {
        if label == window.label() {
            continue;
        }
        let payload = match &hit {
            Some((t, cx, cy)) if t.label() == label => Some(DropHover { x: *cx, y: *cy, title: title.clone() }),
            _ => None,
        };
        let _ = w.emit_to(label.as_str(), "drop-hover", payload);
    }
    hit.map(|(w, _, _)| w.label().to_string())
}

/// The panes a new window was opened for (once), with their latest output.
#[tauri::command]
fn window_handoff(window: tauri::WebviewWindow, state: State<'_, AppState>) -> Option<Handoff> {
    let panes = state.handoffs.lock().unwrap().remove(window.label())?;
    let held = take_held(&state, &pane_ids(&panes).unwrap_or_default());
    Some(Handoff { panes, held, at: None })
}

/// Moves panes into another window: the one under the given screen point,
/// or the main window when no point is given.
#[tauri::command]
fn window_move_to(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    panes: serde_json::Value,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<bool, String> {
    let ids = pane_ids(&panes)?;
    let target = match (x, y) {
        (Some(x), Some(y)) => window_under(&app, &state, &window, x, y).map(|(w, cx, cy)| (w, Some((cx, cy)))),
        _ => app.get_webview_window("main").filter(|w| w.label() != window.label()).map(|w| (w, None)),
    };
    let Some((target, at)) = target else {
        release(&app, &state, &ids);
        return Ok(false);
    };
    let label = target.label().to_string();
    {
        let mut owners = state.owners.lock().unwrap();
        for id in &ids {
            owners.insert(*id, label.clone());
        }
    }
    // Output after this goes to the target window, after the panes it adopts.
    let held = take_held(&state, &ids);
    target.emit_to(label.as_str(), "pane-adopt", Handoff { panes, held, at }).map_err(|e| e.to_string())?;
    let _ = target.set_focus();
    Ok(true)
}

/// Moves the calling window so its top-left is at a screen point (its own CSS pixels).
#[tauri::command]
fn window_move_self(window: tauri::WebviewWindow, x: f64, y: f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let _ = window.set_position(tauri::PhysicalPosition::new(
        (x.clamp(-20000.0, 20000.0) * scale) as i32,
        (y.clamp(-20000.0, 20000.0) * scale) as i32,
    ));
    let _ = window.set_focus();
}

/// Closes the calling window (one that has no panes left). Never the main one.
#[tauri::command]
fn window_close(window: tauri::WebviewWindow) {
    if window.label() != "main" {
        let _ = window.close();
    }
}

// ---------- Files app ----------

async fn sftp_for(state: &AppState, id: u32) -> Result<Arc<SftpSession>, String> {
    let session = state.sessions.lock().await.get(&id).cloned();
    session.ok_or_else(|| "Not connected.".to_string())?.sftp().await
}

#[derive(Serialize, Clone)]
struct ProgressPayload {
    id: u32,
    #[serde(flatten)]
    progress: files::Progress,
}

fn progress_sink(app: &AppHandle, id: u32) -> impl Fn(files::Progress) {
    let app = app.clone();
    move |progress| {
        let _ = app.emit("fs-progress", ProgressPayload { id, progress });
    }
}

#[tauri::command]
async fn fs_list(state: State<'_, AppState>, id: u32, path: String) -> Result<files::Listing, String> {
    let listing = files::list(&*sftp_for(&state, id).await?, &path).await?;
    index_listing(&state, id, &listing);
    Ok(listing)
}

/// Every folder we list anyway refreshes that part of the index, for free.
fn index_listing(state: &AppState, id: u32, listing: &files::Listing) {
    let pane_ix = state.indexes.lock().unwrap().get(&id).cloned();
    if let Some(p) = pane_ix.filter(|p| p.enabled.load(std::sync::atomic::Ordering::Relaxed)) {
        let entries: Vec<(&str, u8, u64, u32)> = listing
            .entries
            .iter()
            .map(|e| {
                let kind = match (e.link, e.kind) {
                    (true, _) => index::KIND_LINK,
                    (_, "dir") => index::KIND_DIR,
                    (_, "file") => index::KIND_FILE,
                    _ => index::KIND_OTHER,
                };
                (e.name.as_str(), kind, e.size, e.mtime.unwrap_or(0))
            })
            .collect();
        p.ix.lock().unwrap().update_dir(&listing.path, &entries);
    }
}

/// Moves (cuts) a file or folder into another folder. The index learns about
/// the new place too, so Search finds it there.
#[tauri::command]
async fn fs_move(state: State<'_, AppState>, id: u32, dir: String, name: String, dest: String) -> Result<String, String> {
    let sftp = sftp_for(&state, id).await?;
    let to = files::move_to(&sftp, &dir, &name, &dest).await?;
    for folder in [&dir, &to] {
        if let Ok(listing) = files::list(&sftp, folder).await {
            index_listing(&state, id, &listing);
        }
    }
    Ok(to)
}

// ---------- File index and search ----------

/// Scans the server, sending progress to the window. Never fails: a failed
/// or skipped scan gives an incomplete index, which the Files app shows.
async fn run_scan(app: &AppHandle, state: &AppState, id: u32, session: &SshSession, key: &str) -> Index {
    let roots = index_roots(app, key);
    let cancel = Arc::new(AtomicBool::new(false));
    state.scans.lock().unwrap().insert(id, cancel.clone());
    let progress = |count: usize, path: &str| {
        let _ = app.emit("index-progress", IndexProgress { id, count, path: path.to_string() });
    };
    let ix = index::scan(session, &roots, &cancel, progress).await.unwrap_or_else(|_| Index::new());
    let mut scans = state.scans.lock().unwrap();
    if scans.get(&id).is_some_and(|c| Arc::ptr_eq(c, &cancel)) {
        scans.remove(&id);
    }
    ix
}

/// Puts a finished scan in place of a pane's index and saves it. A stopped
/// scan only replaces an index that was never built. Returns the index info.
async fn use_scan(state: &AppState, id: u32, fresh: Index) -> Option<index::Info> {
    let p = state.indexes.lock().unwrap().get(&id).cloned()?;
    p.enabled.store(true, std::sync::atomic::Ordering::Relaxed);
    {
        let mut ix = p.ix.lock().unwrap();
        if fresh.complete || ix.indexed_at == 0 {
            *ix = fresh;
        }
    }
    save_index(state, id).await;
    let info = p.ix.lock().unwrap().info();
    Some(info)
}

fn stop_scan(state: &AppState, id: u32) {
    if let Some(c) = state.scans.lock().unwrap().get(&id) {
        c.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

/// Writes a pane's index to this PC if it changed.
async fn save_index(state: &AppState, id: u32) {
    let Some(p) = state.indexes.lock().unwrap().get(&id).cloned() else { return };
    let _ = tokio::task::spawn_blocking(move || save_pane_index(&p)).await;
}

/// A pane's index is done with (disconnect, reconnect, app closing): saved
/// for next time, or deleted from this PC if the user does not keep it.
async fn close_index(state: &AppState, id: u32) {
    let Some(p) = state.indexes.lock().unwrap().remove(&id) else { return };
    let _ = tokio::task::spawn_blocking(move || close_pane_index(&p)).await;
}

fn close_pane_index(p: &PaneIndex) {
    if p.keep {
        save_pane_index(p);
    } else if let Some(file) = &p.file {
        let _ = std::fs::remove_file(file);
    }
}

fn save_pane_index(p: &PaneIndex) {
    let Some(file) = &p.file else { return };
    if !p.keep || !p.enabled.load(std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let mut ix = p.ix.lock().unwrap();
    if ix.dirty && ix.save(file).is_ok() {
        ix.dirty = false;
    }
}

/// Stops the scan running for a pane (the Skip button).
#[tauri::command]
fn index_skip(state: State<'_, AppState>, id: u32) {
    stop_scan(&state, id);
}

#[tauri::command]
fn index_info(state: State<'_, AppState>, id: u32) -> Option<index::Info> {
    state.indexes.lock().unwrap().get(&id).map(|p| p.ix.lock().unwrap().info())
}

/// Scans the server again while the pane stays usable; the old index serves
/// searches until the new one is ready. A skipped rescan keeps the old one.
#[tauri::command]
async fn index_rescan(app: AppHandle, state: State<'_, AppState>, id: u32) -> Result<index::Info, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    if state.scans.lock().unwrap().contains_key(&id) {
        return Err("Already scanning.".into());
    }
    let Some(p) = state.indexes.lock().unwrap().get(&id).cloned() else { return Err("Not connected.".into()) };
    let fresh = run_scan(&app, &state, id, &session, &p.key).await;
    use_scan(&state, id, fresh).await.ok_or_else(|| "Not connected.".to_string())
}

/// One of the Docker app's lists: containers, stats, images, volumes, networks.
#[tauri::command]
async fn docker_list(state: State<'_, AppState>, id: u32, kind: String) -> Result<Vec<serde_json::Value>, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    docker::list(&session, &kind).await
}

/// Cleans up one Docker list (a fixed prune command); `more` widens it.
#[tauri::command]
async fn docker_prune(state: State<'_, AppState>, id: u32, kind: String, more: bool) -> Result<docker::Pruned, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    docker::prune(&session, &kind, more).await
}

/// Starts, stops or restarts one container (fixed commands, checked ID).
#[tauri::command]
async fn docker_act(state: State<'_, AppState>, id: u32, action: String, container: String) -> Result<(), String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    docker::act(&session, &action, &container).await
}

/// The last lines one container printed.
#[tauri::command]
async fn docker_logs(state: State<'_, AppState>, id: u32, container: String) -> Result<String, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    docker::logs(&session, &container).await
}

/// The Ports app: can this PC reach one port of the pane's server?
#[tauri::command]
async fn port_reach(state: State<'_, AppState>, id: u32, port: u16) -> Result<bool, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    session.reach(port).await
}

/// The Monitor app: busiest programs and disk space (one fixed command).
#[tauri::command]
async fn sys_overview(state: State<'_, AppState>, id: u32) -> Result<sysinfo::Overview, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    sysinfo::read(&session).await
}

/// The Logs app: the last lines of one of the server's logs (a fixed command).
#[tauri::command]
async fn logs_read(state: State<'_, AppState>, id: u32, kind: String) -> Result<logs::Report, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    logs::read(&session, &kind).await
}

/// The Ports app: open ports, who owns them, and their connections.
#[tauri::command]
async fn ports_list(state: State<'_, AppState>, id: u32) -> Result<ports::Report, String> {
    let session = state.sessions.lock().await.get(&id).cloned().ok_or("Not connected.")?;
    ports::list(&session).await
}

/// The folders indexed for this pane's server.
#[tauri::command]
fn index_roots_get(app: AppHandle, state: State<'_, AppState>, id: u32) -> Result<Vec<String>, String> {
    let key = state.indexes.lock().unwrap().get(&id).map(|p| p.key.clone()).ok_or("Not connected.")?;
    Ok(index_roots(&app, &key))
}

/// Saves the folders to index for this pane's server. The window rescans
/// afterwards. An empty list means the defaults.
#[tauri::command]
fn index_roots_set(app: AppHandle, state: State<'_, AppState>, id: u32, roots: Vec<String>) -> Result<Vec<String>, String> {
    let key = state.indexes.lock().unwrap().get(&id).map(|p| p.key.clone()).ok_or("Not connected.")?;
    let mut s = Store::load(&app);
    if roots.iter().all(|r| r.trim().is_empty()) {
        s.index_roots.remove(&key);
    } else {
        s.index_roots.insert(key.clone(), index::valid_roots(&roots)?);
    }
    s.save(&app).map_err(|e| e.to_string())?;
    Ok(index_roots(&app, &key))
}

#[tauri::command]
fn fs_search(state: State<'_, AppState>, id: u32, query: String, under: Option<String>) -> Result<index::SearchResult, String> {
    if query.len() > 300 {
        return Err("Search text too long.".into());
    }
    let p = state.indexes.lock().unwrap().get(&id).cloned().ok_or("No index for this server.")?;
    let ix = p.ix.lock().unwrap();
    Ok(ix.search(&query, under.as_deref(), 500))
}

#[tauri::command]
async fn fs_mkdir(state: State<'_, AppState>, id: u32, dir: String, name: String) -> Result<(), String> {
    files::mkdir(&*sftp_for(&state, id).await?, &dir, &name).await
}

#[tauri::command]
async fn fs_rename(state: State<'_, AppState>, id: u32, dir: String, from: String, to: String) -> Result<(), String> {
    files::rename(&*sftp_for(&state, id).await?, &dir, &from, &to).await
}

#[tauri::command]
async fn fs_delete(state: State<'_, AppState>, id: u32, dir: String, name: String) -> Result<(), String> {
    files::delete(&*sftp_for(&state, id).await?, &dir, &name).await
}

/// Asks where to save, then downloads. Returns the saved file's name, or None
/// if the user cancelled.
#[tauri::command]
async fn fs_download(app: AppHandle, state: State<'_, AppState>, id: u32, path: String) -> Result<Option<String>, String> {
    let sftp = sftp_for(&state, id).await?;
    let name = path.rsplit('/').next().unwrap_or("download").to_string();
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title("Save file").set_file_name(&name).save_file(move |p| {
        let _ = tx.send(p.and_then(|p| p.into_path().ok()));
    });
    let Some(local) = rx.await.ok().flatten() else { return Ok(None) };
    files::download(&sftp, &path, &local, progress_sink(&app, id)).await?;
    Ok(local.file_name().map(|n| n.to_string_lossy().into_owned()))
}

// ---------- Copy from the server, paste on this PC ----------
//
// Windows Explorer pastes files that are on this PC, so a copy is first
// brought into a folder of the app's own cache, then put on the clipboard.

fn clips_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_cache_dir().ok().map(|d| d.join("clipboard"))
}

/// Deletes copies that are no longer needed, except what the clipboard still
/// holds. When starting: those left behind over a day ago (another running
/// copy of the app may be using newer ones). When closing: this run's own.
fn tidy_clips(app: &AppHandle, closing: bool) {
    let Some(entries) = clips_dir(app).and_then(|d| std::fs::read_dir(d).ok()) else { return };
    let held: Vec<PathBuf> = with_clipboard(&app.state::<AppState>(), |c| c.get().file_list().ok()).unwrap_or_default();
    let mine = format!("{}-", std::process::id());
    for e in entries.flatten() {
        let name = e.file_name();
        if held.iter().any(|p| p.components().any(|c| c.as_os_str() == name)) {
            continue;
        }
        let old = || {
            let age = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
            age.is_some_and(|a| a.as_secs() > 24 * 3600)
        };
        if if closing { name.to_string_lossy().starts_with(&mine) } else { old() } {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

fn stop_copy(state: &AppState, id: u32) {
    if let Some(stop) = state.copies.lock().unwrap().get(&id) {
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
    }
}

#[derive(Serialize)]
struct CopyResult {
    files: u32,
    skipped: u32,
}

/// Copies a file or folder of the server so it can be pasted in Windows
/// Explorer (or Finder, or a Linux file manager). None if stopped.
/// The window never learns where the copy is on this PC.
#[tauri::command]
async fn fs_copy(app: AppHandle, state: State<'_, AppState>, id: u32, path: String) -> Result<Option<CopyResult>, String> {
    let sftp = sftp_for(&state, id).await?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut copies = state.copies.lock().unwrap();
        if copies.contains_key(&id) {
            return Err("Another copy is still running.".into());
        }
        copies.insert(id, stop.clone());
    }
    let result = copy_to_clipboard(&app, &state, id, &sftp, &path, &stop).await;
    state.copies.lock().unwrap().remove(&id);
    match result {
        Ok(r) => Ok(Some(r)),
        Err(e) if e == files::STOPPED => Ok(None),
        Err(e) => Err(e),
    }
}

async fn copy_to_clipboard(
    app: &AppHandle,
    state: &AppState,
    id: u32,
    sftp: &SftpSession,
    path: &str,
    stop: &AtomicBool,
) -> Result<CopyResult, String> {
    let n = state.next_upload.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let dir = clips_dir(app).ok_or("No folder for copies on this PC.")?.join(format!("{}-{now}-{n}", std::process::id()));
    tokio::fs::create_dir_all(&dir).await.map_err(|e| format!("Cannot save on this PC: {e}"))?;
    let result = files::copy_down(sftp, path, &dir, stop, progress_sink(app, id)).await.and_then(|c| {
        with_clipboard(state, |b| b.set().file_list(&[&c.path]).ok())
            .map(|()| CopyResult { files: c.files, skipped: c.skipped })
            .ok_or_else(|| "The clipboard is busy. Please copy again.".to_string())
    });
    if result.is_err() {
        let _ = tokio::fs::remove_dir_all(&dir).await;
        return result;
    }
    // The one before stays too: it may still be being pasted.
    let gone: Vec<PathBuf> = {
        let mut clips = state.clips.lock().unwrap();
        clips.push(dir);
        let extra = clips.len().saturating_sub(2);
        clips.drain(..extra).collect()
    };
    for d in gone {
        let _ = tokio::fs::remove_dir_all(d).await;
    }
    result
}

#[tauri::command]
fn fs_copy_stop(state: State<'_, AppState>, id: u32) {
    stop_copy(&state, id);
}

#[derive(Serialize)]
struct UploadPick {
    token: u32,
    names: Vec<String>,
}

/// Lets the user pick local files to upload. Returns their names and a token
/// for fs_upload, or None if the user cancelled.
#[tauri::command]
async fn fs_upload_pick(app: AppHandle, state: State<'_, AppState>) -> Result<Option<UploadPick>, ()> {
    let (tx, rx) = oneshot::channel();
    app.dialog().file().set_title("Upload files").pick_files(move |p| {
        let paths: Vec<PathBuf> = p.unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).collect();
        let _ = tx.send(paths);
    });
    let paths = rx.await.unwrap_or_default();
    if paths.is_empty() {
        return Ok(None);
    }
    let names = paths.iter().map(|p| p.file_name().unwrap_or_default().to_string_lossy().into_owned()).collect();
    let token = state.next_upload.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    state.uploads.lock().unwrap().insert(token, paths);
    Ok(Some(UploadPick { token, names }))
}

/// Files and folders copied in Windows Explorer (or Finder, or a Linux file
/// manager), read from the clipboard, ready for fs_upload. Like fs_upload_pick,
/// the window only learns their names, never where they are on this PC.
/// None when the clipboard holds no files.
#[tauri::command]
fn fs_paste_pick(state: State<'_, AppState>) -> Option<PastePick> {
    let paths: Vec<PathBuf> = with_clipboard(&state, |c| c.get().file_list().ok())?
        .into_iter()
        .filter(|p| p.exists())
        .collect();
    if paths.is_empty() {
        return None;
    }
    let folders = paths.iter().filter(|p| p.is_dir()).count() as u32;
    let names = paths.iter().map(|p| p.file_name().unwrap_or_default().to_string_lossy().into_owned()).collect();
    let token = state.next_upload.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    state.uploads.lock().unwrap().insert(token, paths);
    Some(PastePick { token, names, folders })
}

#[derive(Serialize)]
struct PastePick {
    token: u32,
    names: Vec<String>,
    /// How many of them are folders.
    folders: u32,
}

#[derive(Serialize)]
struct UploadResult {
    uploaded: u32,
    /// Names left alone because they already existed (overwrite off).
    skipped: Vec<String>,
}

#[tauri::command]
async fn fs_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    id: u32,
    token: u32,
    dir: String,
    overwrite: bool,
) -> Result<UploadResult, String> {
    let Some(paths) = state.uploads.lock().unwrap().remove(&token) else {
        return Err("Nothing to upload.".into());
    };
    let sftp = sftp_for(&state, id).await?;
    let mut result = UploadResult { uploaded: 0, skipped: Vec::new() };
    for local in paths {
        if files::upload_any(&sftp, &local, &dir, overwrite, progress_sink(&app, id)).await? {
            result.uploaded += 1;
        } else {
            result.skipped.push(local.file_name().unwrap_or_default().to_string_lossy().into_owned());
        }
    }
    Ok(result)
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
            build_window(app, "main", "Central Servers", None)?;
            let handle = app.handle().clone();
            std::thread::spawn(move || tidy_clips(&handle, false));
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
            fs_paste_pick,
            fs_list,
            fs_mkdir,
            fs_rename,
            fs_move,
            fs_delete,
            fs_download,
            fs_upload_pick,
            fs_upload,
            fs_copy,
            fs_copy_stop,
            fs_search,
            index_skip,
            index_info,
            index_rescan,
            index_roots_get,
            index_roots_set,
            docker_list,
            docker_prune,
            ports_list,
            logs_read,
            docker_act,
            docker_logs,
            sys_overview,
            port_reach,
            pane_id,
            secret_saved,
            server_remove,
            window_open,
            window_handoff,
            window_hold,
            window_release,
            window_move_to,
            window_move_self,
            window_hover,
            window_close,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Central Servers")
        .run(|app, event| {
            // Keep what the Files app learned about each server for next time,
            // or delete it where the user chose not to keep it.
            // Closing the main window closes them all; closing another window
            // disconnects the servers shown in it.
            if let tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Focused(true), .. } = &event {
                let state = app.state::<AppState>();
                let n = state.focus_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                state.focused.lock().unwrap().insert(label.clone(), n);
            }
            if let tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } = &event {
                if label == "main" {
                    app.exit(0);
                } else {
                    let state = app.state::<AppState>();
                    state.handoffs.lock().unwrap().remove(label);
                    state.focused.lock().unwrap().remove(label);
                    let ids: Vec<u32> =
                        state.owners.lock().unwrap().iter().filter(|(_, l)| *l == label).map(|(id, _)| *id).collect();
                    take_held(&state, &ids);
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app.state::<AppState>();
                        for id in ids {
                            drop_pane(&state, id).await;
                        }
                    });
                }
            }
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<AppState>();
                let panes: Vec<PaneIndex> = state.indexes.lock().unwrap().drain().map(|(_, p)| p).collect();
                for p in panes {
                    close_pane_index(&p);
                }
                tidy_clips(app, true);
            }
        });
}
