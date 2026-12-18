'use strict';

const { Client } = require('ssh2');
const crypto = require('crypto');
const { REMOTE_STATS_SCRIPT, parseBlock, toView, createBlockReader } = require('./stats');

// One SSH connection carrying two channels: an interactive shell for the
// terminal and an exec channel streaming stats once per second.
class SshSession {
  constructor({ onData, onStats, onStatus, verifyHostKey }) {
    this.onData = onData;
    this.onStats = onStats;
    this.onStatus = onStatus;
    this.verifyHostKey = verifyHostKey; // async (fingerprint) => boolean
    this.client = null;
    this.shell = null;
    this.statsStream = null;
    this.prevSample = null;
  }

  connect({ host, port, username, password, privateKey, passphrase, cols, rows }) {
    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;
      let settled = false;
      const fail = (err) => {
        if (!settled) { settled = true; reject(err); }
      };

      client.on('ready', () => {
        client.shell({ term: 'xterm-256color', cols: cols || 100, rows: rows || 30 }, (err, stream) => {
          if (err) return fail(err);
          this.shell = stream;
          stream.on('data', (d) => this.onData(d.toString('utf8')));
          stream.stderr.on('data', (d) => this.onData(d.toString('utf8')));
          stream.on('close', () => {
            this.onStatus({ state: 'closed', message: 'Shell closed' });
            this.disconnect();
          });
          this.startStats();
          settled = true;
          resolve();
        });
      });
      client.on('error', (err) => {
        this.onStatus({ state: 'error', message: err.message });
        fail(err);
      });
      client.on('close', () => {
        this.onStatus({ state: 'closed', message: 'Disconnected' });
      });

      client.connect({
        host,
        port: Number(port) || 22,
        username,
        password: password || undefined,
        privateKey: privateKey || undefined,
        passphrase: passphrase || undefined,
        readyTimeout: 15000,
        keepaliveInterval: 15000,
        hostVerifier: (key, cb) => {
          const fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          Promise.resolve(this.verifyHostKey(fp)).then((ok) => cb(!!ok), () => cb(false));
        },
      });
    });
  }

  startStats() {
    this.client.exec(REMOTE_STATS_SCRIPT, (err, stream) => {
      if (err) {
        this.onStatus({ state: 'warn', message: 'Stats unavailable: ' + err.message });
        return;
      }
      this.statsStream = stream;
      const read = createBlockReader((block) => {
        const sample = parseBlock(block);
        if (!sample.cpuTimes) return;
        this.onStats(toView(sample, this.prevSample));
        this.prevSample = sample;
      });
      stream.on('data', read);
      stream.stderr.on('data', () => {});
    });
  }

  write(data) {
    if (this.shell) this.shell.write(data);
  }

  resize(cols, rows) {
    if (this.shell) this.shell.setWindow(rows, cols, 0, 0);
  }

  disconnect() {
    const c = this.client;
    this.client = null;
    this.shell = null;
    this.statsStream = null;
    this.prevSample = null;
    if (c) c.end();
  }
}

module.exports = { SshSession };
