const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FrameParser } = require('../src/bridge.cjs');
const { Session } = require('../src/session.cjs');

test('control frames survive split chunks and ordinary terminal text is preserved', () => {
  let visible = '';
  const frames = [];
  const parser = new FrameParser('~ARabc:', text => { visible += text; }, frame => frames.push(frame));
  const stream = 'one~ARabc:R~two~ARabc:S:abcdef012345~three~ARabc:D:abcdef012345:17~four~ARabc:invalid~';
  for (const char of stream) parser.write(char);
  parser.flush();
  assert.equal(visible, 'onetwothreefour~ARabc:invalid~');
  assert.deepEqual(frames.map(frame => [frame.kind, frame.id, frame.code]), [
    ['R', undefined, undefined],
    ['S', 'abcdef012345', undefined],
    ['D', 'abcdef012345', 17]
  ]);
});

async function waitUntil(check) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for terminal');
}

test('same Bash preserves manual cwd and environment, persists Agent history and returns control', {
  skip: process.platform !== 'linux'
}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  let terminal;
  const data = [];
  const session = new Session({ id: 'test-tab', name: 'test' }, directory, (type, value) => {
    if (type === 'terminal') data.push(value);
  });
  try {
    terminal = require('node-pty').spawn('/bin/bash', ['--noprofile', '--norc', '-i'], {
      name: 'xterm-256color', cols: 120, rows: 30, cwd: directory, env: { ...process.env, PS1: 'relay-test$ ' }
    });
    session.connect(terminal);
    await waitUntil(() => data.join('').includes('relay-test$'));
    session.startAudit();
    const readEvents = () => fs.readFileSync(session.logPath, 'utf8').trim().split('\n').map(JSON.parse);
    await waitUntil(() => readEvents().some(event => event.type === 'bash_audit_ready'));
    terminal.write('cd /tmp; export RELAY_TEST_VALUE=before; printf "[manual %s]\\n" "$PWD"\r');
    await waitUntil(() => data.join('').includes('[manual /tmp]'));
    await session.arm();
    assert.equal(session.mode, 'agent_ready');
    session.grantLease('first-test-lease', Date.now() + 60_000);
    const command = 'printf "[agent %s %s]\\n" "$PWD" "$RELAY_TEST_VALUE"; export RELAY_TEST_VALUE=after; false';
    const { executionId } = session.execute('req-1', command);
    assert.equal(session.execute('req-1', command).executionId, executionId);
    assert.throws(() => session.execute('req-1', 'echo another'), /already used/);
    await waitUntil(() => !session.run);
    const run = session.runs.get(executionId);
    assert.equal(run.status, 'failed');
    assert.equal(run.events.at(-1).exitCode, 1);
    assert.match(run.events.filter(event => event.type === 'output').map(event => event.text).join(''), /\[agent \/tmp before\]/);
    const next = session.execute('req-2', 'sleep 30');
    await waitUntil(() => session.run?.started);
    session.cancel();
    await waitUntil(() => !session.run);
    assert.equal(session.runs.get(next.executionId).status, 'cancelled');
    session.release();
    await waitUntil(() => session.mode === 'manual');
    terminal.write('printf "[returned %s]\\n" "$RELAY_TEST_VALUE"\r');
    await waitUntil(() => data.join('').includes('[returned after]'));
    const events = readEvents();
    assert.equal(events.filter(event => event.type === 'accepted').length, 2);
    const manual = events.filter(event => event.source === 'manual');
    assert.deepEqual(manual.map(event => event.command), [
      'cd /tmp; export RELAY_TEST_VALUE=before; printf "[manual %s]\\n" "$PWD"',
      'printf "[returned %s]\\n" "$RELAY_TEST_VALUE"'
    ]);
    assert.ok(manual.every(event => Number.isFinite(Date.parse(event.time))));
    assert.ok(events.some(event => event.type === 'handoff_ready'));
    assert.ok(events.some(event => event.type === 'handoff_ended'));
    assert.ok(!events.some(event => event.text?.includes('[manual')));

    await session.arm();
    session.grantLease('second-test-lease', Date.now() + 60_000);
    const repeated = session.execute('req-1', command);
    assert.notEqual(repeated.executionId, executionId);
    assert.deepEqual(session.execute('req-1', command), repeated);
    await waitUntil(() => !session.run);
    assert.match(session.runs.get(repeated.executionId).events
      .filter(event => event.type === 'output').map(event => event.text).join(''), /\[agent \/tmp after\]/);
    const changed = session.execute('req-2', 'true');
    assert.notEqual(changed.executionId, next.executionId);
    await waitUntil(() => !session.run);
    assert.equal(session.runs.get(changed.executionId).status, 'succeeded');
    assert.equal(session.runs.get(executionId), run);
    session.release();
    await waitUntil(() => session.mode === 'manual');
  } finally {
    session.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
