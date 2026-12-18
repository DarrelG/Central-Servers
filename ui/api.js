'use strict';
// Bridge between the window and the Rust side (Tauri commands and events).
// Same shape as the old Electron preload, so renderer.js barely changed.
(function () {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const on = (name) => (cb) => listen(name, (e) => cb(e.payload));
  window.api = {
    loadSettings: () => invoke('settings_load'),
    pickKeyFile: () => invoke('keyfile_pick'),
    forgetHost: (hostId) => invoke('host_forget', { hostId }),
    answerHostKey: (accept) => invoke('host_key_answer', { accept }),
    connect: (opts) => invoke('ssh_connect', { opts }),
    disconnect: () => invoke('ssh_disconnect'),
    input: (data) => invoke('ssh_input', { data }).catch(() => {}),
    resize: (cols, rows) => invoke('ssh_resize', { cols, rows }).catch(() => {}),
    clipboardRead: () => invoke('clipboard_read'),
    clipboardWrite: (text) => invoke('clipboard_write', { text }),
    onData: on('ssh-data'),
    onStats: on('ssh-stats'),
    onStatus: on('ssh-status'),
    onHostKeyPrompt: on('host-key-prompt'),
  };
})();
