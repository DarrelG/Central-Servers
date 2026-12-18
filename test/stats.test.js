'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseBlock, toView, createBlockReader, cpuPercent } = require('../src/stats');
const fmt = require('../src/renderer/format');

// Shape of what a Ryzen 5 4500U laptop prints.
const BLOCK_A = `
#CPU cpu  1000 0 500 8000 100 0 0 0 0 0
#MEM MemTotal: 7445000
#MEM MemAvailable: 6900000
#MEM SwapTotal: 4194300
#MEM SwapFree: 4194300
#GPU busy 12
#GPU vram_used 134217728
#GPU vram_total 536870912
#GPU temp 41000
#CPUTEMP 47250
#BAT 100 Full
#LOAD 0.12 0.30 0.25 1/300 999
#UP 12345.67 40000.00
#NPROC 6
`;
const BLOCK_B = BLOCK_A.replace('cpu  1000 0 500 8000 100', 'cpu  1300 0 600 8550 150');

test('parses a block', () => {
  const s = parseBlock(BLOCK_A);
  assert.deepStrictEqual(s.cpuTimes.slice(0, 4), [1000, 0, 500, 8000]);
  assert.strictEqual(s.mem.MemTotal, 7445000 * 1024);
  assert.strictEqual(s.gpu.busy, 12);
  assert.strictEqual(s.cpuTemp, 47.25);
  assert.deepStrictEqual(s.battery, { percent: 100, status: 'Full' });
  assert.strictEqual(s.nproc, 6);
});

test('cpu percent from deltas', () => {
  // busy delta = 300+100 = 400, idle delta = 550+50 = 600 -> 40%
  const v = toView(parseBlock(BLOCK_B), parseBlock(BLOCK_A));
  assert.strictEqual(Math.round(v.cpu), 40);
  assert.strictEqual(toView(parseBlock(BLOCK_A), null).cpu, null);
  assert.strictEqual(cpuPercent([1, 1, 1, 1], [1, 1, 1, 1]), null);
});

test('view numbers', () => {
  const v = toView(parseBlock(BLOCK_A), null);
  assert.strictEqual(v.mem.used, (7445000 - 6900000) * 1024);
  assert.strictEqual(v.swap.used, 0);
  assert.strictEqual(v.gpu.vramTotal, 536870912);
  assert.strictEqual(v.gpu.temp, 41);
  assert.strictEqual(v.cores, 6);
});

test('no GPU and no battery', () => {
  const v = toView(parseBlock(BLOCK_A.replace(/#GPU.*\n/g, '').replace(/#BAT.*\n/, '')), null);
  assert.strictEqual(v.gpu, null);
  assert.strictEqual(v.battery, null);
});

test('block reader handles split chunks', () => {
  const got = [];
  const feed = createBlockReader((b) => got.push(parseBlock(b)));
  const all = BLOCK_A + '#END\n' + BLOCK_B + '#END\n';
  for (let i = 0; i < all.length; i += 7) feed(Buffer.from(all.slice(i, i + 7)));
  assert.strictEqual(got.length, 2);
  assert.strictEqual(got[1].cpuTimes[0], 1300);
});

test('format helpers', () => {
  assert.strictEqual(fmt.bytes(7445000 * 1024), '7.1 GB');
  assert.strictEqual(fmt.pct(39.6), '40%');
  assert.strictEqual(fmt.duration(90061), '1d 1h');
  assert.strictEqual(fmt.temp(null), '–');
});
