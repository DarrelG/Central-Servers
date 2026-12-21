'use strict';
// Bridge between the window and the Rust side (Tauri commands and events).
// Same shape as the old Electron preload, so renderer.js barely changed.
(function () {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const on = (name) => (cb) => listen(name, (e) => cb(e.payload));
  // Events sent to one window only (emit_to). A plain listen hears those sent
  // to every window, so each listener must say which window it is.
  const label = ((window.__TAURI_INTERNALS__ || {}).metadata || { currentWindow: { label: 'main' } }).currentWindow.label;
  const onHere = (name) => (cb) => listen(name, (e) => cb(e.payload), { target: label });
  window.api = {
    loadSettings: () => invoke('settings_load'),
    pickKeyFile: () => invoke('keyfile_pick'),
    forgetHost: (hostId) => invoke('host_forget', { hostId }),
    // Remembered passwords: the window only learns whether one is saved.
    secretSaved: (host, port, username, kind) => invoke('secret_saved', { host, port, username, kind }).catch(() => false),
    // "Saved connections": takes one off the list (and forgets its password). Returns the list left.
    serverRemove: (host, port, username) => invoke('server_remove', { host, port, username }),
    // Every session belongs to one pane in the window, named by its id.
    answerHostKey: (id, accept) => invoke('host_key_answer', { id, accept }),
    connect: (id, opts) => invoke('ssh_connect', { id, opts }),
    disconnect: (id) => invoke('ssh_disconnect', { id }),
    input: (id, data) => invoke('ssh_input', { id, data }).catch(() => {}),
    resize: (id, cols, rows) => invoke('ssh_resize', { id, cols, rows }).catch(() => {}),
    // Files app (SFTP). Local files are picked in dialogs on the Rust side.
    fsList: (id, path) => invoke('fs_list', { id, path }),
    fsMkdir: (id, dir, name) => invoke('fs_mkdir', { id, dir, name }),
    fsRename: (id, dir, from, to) => invoke('fs_rename', { id, dir, from, to }),
    // Cut: moves `name` from folder `dir` into folder `dest`. Returns where it went.
    fsMove: (id, dir, name, dest) => invoke('fs_move', { id, dir, name, dest }),
    fsDelete: (id, dir, name) => invoke('fs_delete', { id, dir, name }),
    fsDownload: (id, path) => invoke('fs_download', { id, path }),
    fsUploadPick: () => invoke('fs_upload_pick'),
    // Files copied in Windows Explorer: names only, and a token for fsUpload.
    fsPastePick: () => invoke('fs_paste_pick'),
    // Copies a file or folder of the server to this PC's clipboard, for
    // Windows Explorer. Returns { files, skipped }, or null when stopped.
    fsCopy: (id, path) => invoke('fs_copy', { id, path }),
    fsCopyStop: (id) => invoke('fs_copy_stop', { id }),
    fsUpload: (id, token, dir, overwrite) => invoke('fs_upload', { id, token, dir, overwrite }),
    onProgress: on('fs-progress'), // { id, name, done, total }
    // File index on this PC: search never touches the server.
    fsSearch: (id, query, under) => invoke('fs_search', { id, query, under }),
    indexSkip: (id) => invoke('index_skip', { id }),
    indexInfo: (id) => invoke('index_info', { id }),
    indexRescan: (id) => invoke('index_rescan', { id }),
    indexRootsGet: (id) => invoke('index_roots_get', { id }),
    indexRootsSet: (id, roots) => invoke('index_roots_set', { id, roots }),
    onIndexProgress: on('index-progress'), // { id, count, path }
    onIndexDone: on('index-done'), // { id, info }: a background scan finished
    // Docker app: kind is containers, stats, images, volumes or networks.
    dockerList: (id, kind) => invoke('docker_list', { id, kind }),
    // Fixed clean-up per list; more = the wider one. Returns { removed, reclaimed }.
    dockerPrune: (id, kind, more) => invoke('docker_prune', { id, kind, more }),
    // Ports app: open ports with owner, reach and connection count.
    portsList: (id) => invoke('ports_list', { id }),
  // Logs app: the last lines of one log (system, errors, logins or kernel).
  logsRead: (id, kind) => invoke('logs_read', { id, kind }),
  // Docker: start / stop / restart one container, and what it printed.
  dockerAct: (id, action, container) => invoke('docker_act', { id, action, container }),
  dockerLogs: (id, container) => invoke('docker_logs', { id, container }),
  // Monitor: busiest programs and disk space.
  sysOverview: (id) => invoke('sys_overview', { id }),
  // Ports: can this PC reach a port of the server?
  portReach: (id, port) => invoke('port_reach', { id, port }),
    // Windows: panes can be dragged out into windows of their own.
    isMainWindow: label === 'main',
    paneId: () => invoke('pane_id'),
    windowHold: (ids) => invoke('window_hold', { ids }),
    windowRelease: (ids) => invoke('window_release', { ids }),
    windowOpen: (panes, title, rect) => invoke('window_open', { panes, title, rect }),
    windowHandoff: () => invoke('window_handoff'),
    // Into the window under a screen point (x, y), or the main one (null).
    windowMoveTo: (panes, x, y) => invoke('window_move_to', { panes, x, y }),
    windowMoveSelf: (x, y) => invoke('window_move_self', { x, y }),
    // While dragging outside: show the tab over the window under the pointer.
    windowHover: (x, y, title) => invoke('window_hover', { x, y, title }).catch(() => null),
    onDropHover: onHere('drop-hover'),
    windowClose: () => invoke('window_close'),
    onPaneAdopt: onHere('pane-adopt'),
    clipboardRead: () => invoke('clipboard_read'),
    clipboardWrite: (text) => invoke('clipboard_write', { text }),
    onData: on('ssh-data'), // { id, data }
    onStats: on('ssh-stats'), // { id, stats }
    onStatus: on('ssh-status'), // { id, state, message }
    onHostKeyPrompt: on('host-key-prompt'),
  };
})();
