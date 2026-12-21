import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { startPi } from './pi.mjs';

function fakePi(t, timeout = 2) {
  const dir = mkdtempSync(tmpdir() + '/pi-rpc-');
  t.after(() => {
    if (existsSync(dir + '/pid')) process.kill(Number(readFileSync(dir + '/pid')));
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(dir + '/pi', `#!${process.execPath}
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = e => console.log(JSON.stringify(e));
function turn(stopReason) {
  const message = { role: 'assistant', content: [], stopReason,
    usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0 } };
  send({ type: 'message_end', message });
  send({ type: 'turn_end', message });
}
lines.on('line', line => {
  const { type, message } = JSON.parse(line);
  if (type === 'abort') {
    turn('aborted');
    send({ type: 'agent_settled', aborted: true });
    return;
  }
  if (message === 'empty') process.exit(0);
  if (message !== 'final') turn('toolUse');
  if (message === 'leak') {
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: ['ignore', 1, 'ignore'] });
    require('node:fs').writeFileSync('pid', String(child.pid));
    process.exit(0);
  }
  if (message === 'cut') return;
  turn('stop');
  send({ type: 'agent_settled' });
});
`, { mode: 0o700 });
  const pi = startPi({ HOME: dir, PATH: dir, PI_CODING_AGENT_DIR: dir }, 'fake', {
    smoke: true, model: 'fake', thinking: 'off', timeout,
  });
  return { pi, dir };
}

test('cut only at toolUse boundary; retain usage during abort', async t => {
  const { pi } = fakePi(t);
  t.after(() => pi.close());
  for (const args of [['final', 5], ['tools', 6], ['tools']]) {
    const row = await pi.prompt(...args);
    assert.equal(row.failure, undefined);
    assert.equal(row.complete, true);
  }
  const row = await pi.prompt('cut', 5);
  assert.equal(row.failure, 'token cutoff');
  assert.equal(row.tokens, 10);
  assert.equal(row.complete, false);
});

test('timeout releases inherited stdout after Pi exits', { timeout: 8500 }, async t => {
  const { pi } = fakePi(t, 0.5);
  const row = await pi.prompt('leak');
  assert.equal(await pi.close(), 0);
  assert.equal(row.failure, 'timeout');
  assert.equal(row.tokens, 5);
  assert.equal(row.complete, false);
});

test('missing usage is not zero', async t => {
  const { pi } = fakePi(t);
  t.after(() => pi.close());
  const row = await pi.prompt('empty');
  assert.equal(row.tokens, null);
  assert.equal(row.complete, false);
});
