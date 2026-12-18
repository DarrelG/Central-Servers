'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { SshSession } = require('./ssh-session');

// Small JSON file in the app's data folder. Passwords are never saved.
const storePath = () => path.join(app.getPath('userData'), 'settings.json');
function loadStore() {
  try { return JSON.parse(fs.readFileSync(storePath(), 'utf8')); } catch { return {}; }
}
function saveStore(data) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2));
}

let win = null;
let session = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: '#0d1117',
    title: 'Server Console',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // The window only ever shows our own page: block navigation (including a file
  // dragged onto the window) and new windows, so no other page gets window.api.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

// Only accept IPC from our own window's main frame.
function fromApp(e) {
  return !!win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame;
}
const isStr = (v, max = 4096) => typeof v === 'string' && v.length <= max;
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Trust-on-first-use host key check, like OpenSSH's known_hosts.
async function verifyHostKey(hostId, fingerprint) {
  const store = loadStore();
  store.knownHosts = store.knownHosts || {};
  const known = store.knownHosts[hostId];
  if (known === fingerprint) return true;
  if (known && known !== fingerprint) {
    await dialog.showMessageBox(win, {
      type: 'error',
      title: 'Host key changed',
      message: `The server key for ${hostId} has changed. Connection refused.`,
      detail: `Saved:   ${known}\nNow:     ${fingerprint}\n\nIf you reinstalled the server, remove it under "Forget saved key" and connect again.`,
    });
    return false;
  }
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Trust and connect', 'Cancel'],
    defaultId: 1, // Enter cancels: trusting a new key should be a deliberate click
    cancelId: 1,
    title: 'New server',
    message: `First connection to ${hostId}.`,
    detail: `Key fingerprint:\n${fingerprint}\n\nYou can compare it on the server with:\nssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`,
  });
  if (response !== 0) return false;
  store.knownHosts[hostId] = fingerprint;
  saveStore(store);
  return true;
}

ipcMain.handle('settings:load', (e) => {
  if (!fromApp(e)) return { profile: null };
  const s = loadStore();
  return { profile: s.profile || null };
});

ipcMain.handle('keyfile:pick', async (e) => {
  if (!fromApp(e)) return null;
  const r = await dialog.showOpenDialog(win, { title: 'Choose SSH private key', properties: ['openFile', 'showHiddenFiles'] });
  return r.canceled ? null : r.filePaths[0];
});

// Returns true if the saved key was removed, false if cancelled or none saved.
ipcMain.handle('host:forget', async (e, hostId) => {
  if (!fromApp(e) || !isStr(hostId, 300)) return false;
  const s = loadStore();
  if (!s.knownHosts || !s.knownHosts[hostId]) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: ['Forget key', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: 'Forget saved key',
    message: `Forget the saved server key for ${hostId}?`,
    detail: 'Only do this if you reinstalled the server or changed its SSH keys. The next connection will ask you to trust a key again.',
  });
  if (response !== 0) return false;
  delete s.knownHosts[hostId];
  saveStore(s);
  return true;
});

ipcMain.handle('ssh:connect', async (e, opts) => {
  if (!fromApp(e)) return { ok: false, error: 'Rejected.' };
  if (!opts || !isStr(opts.host, 255) || !opts.host || !isStr(opts.username, 255) || !opts.username
      || !isInt(Number(opts.port) || 22, 1, 65535)
      || !['password', 'key'].includes(opts.authMethod)
      || (opts.authMethod === 'key' && (!isStr(opts.keyPath) || !opts.keyPath))) {
    return { ok: false, error: 'Please fill in host, port, username and login details.' };
  }
  if (session) session.disconnect();
  const hostId = `${opts.host}:${Number(opts.port) || 22}`;
  let privateKey;
  if (opts.authMethod === 'key') {
    try { privateKey = fs.readFileSync(opts.keyPath); }
    catch (err) { return { ok: false, error: `Cannot read key file: ${err.message}` }; }
  }
  session = new SshSession({
    onData: (d) => send('ssh:data', d),
    onStats: (s) => send('ssh:stats', s),
    onStatus: (st) => send('ssh:status', st),
    verifyHostKey: (fp) => verifyHostKey(hostId, fp),
  });
  try {
    await session.connect({
      host: opts.host,
      port: opts.port,
      username: opts.username,
      password: opts.authMethod === 'password' ? opts.password : undefined,
      privateKey,
      passphrase: opts.authMethod === 'key' ? opts.passphrase : undefined,
      cols: opts.cols,
      rows: opts.rows,
    });
    const store = loadStore();
    store.profile = { host: opts.host, port: opts.port, username: opts.username, authMethod: opts.authMethod, keyPath: opts.keyPath || '' };
    saveStore(store);
    return { ok: true };
  } catch (err) {
    session = null;
    const msg = /All configured authentication methods failed/.test(err.message)
      ? 'Wrong username, password or key.'
      : err.message;
    return { ok: false, error: msg };
  }
});

ipcMain.on('ssh:input', (e, data) => {
  if (fromApp(e) && session && isStr(data, 1 << 20)) session.write(data);
});
ipcMain.on('ssh:resize', (e, size) => {
  if (!fromApp(e) || !session || !size) return;
  if (isInt(size.cols, 1, 1000) && isInt(size.rows, 1, 1000)) session.resize(size.cols, size.rows);
});
ipcMain.handle('ssh:disconnect', (e) => {
  if (!fromApp(e)) return false;
  if (session) session.disconnect();
  session = null;
  return true;
});

app.whenReady().then(() => {
  // No default menu: its hidden Edit > Paste (Ctrl+V) accelerator would paste
  // a second time on top of the terminal's own paste handling.
  Menu.setApplicationMenu(null);
  createWindow();
});
app.on('window-all-closed', () => {
  if (session) session.disconnect();
  app.quit();
});
