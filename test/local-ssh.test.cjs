const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseWslList } = require('../src/local.cjs');
const { hostKeyState } = require('../src/ssh.cjs');

test('decodes UTF-16 WSL discovery including names with spaces and removes empty duplicates', () => {
  assert.deepEqual(parseWslList(Buffer.from('\uFEFFUbuntu-24.04\r\n\nLab Linux\r\nUbuntu-24.04\r\n', 'utf16le')), [
    'Ubuntu-24.04', 'Lab Linux'
  ]);
  assert.deepEqual(parseWslList(Buffer.from('Ubuntu\r\nDebian\n')), ['Ubuntu', 'Debian']);
});

test('recognizes previously trusted host keys and refuses a changed or revoked key', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-hostkeys-'));
  const file = path.join(directory, 'known_hosts');
  const key = Buffer.from('original-key-fixture');
  const target = '[127.0.0.1]:2222';
  const line = target + ' ssh-ed25519 ' + key.toString('base64') + '\n';
  try {
    assert.equal(hostKeyState(file, target, key), 'new');
    fs.writeFileSync(file, line);
    assert.equal(hostKeyState(file, target, key), 'known');
    assert.equal(hostKeyState(file, target, Buffer.from('different')), 'changed');
    assert.equal(hostKeyState(file, '[127.0.0.1]:2223', key), 'new');
    fs.appendFileSync(file, '@revoked ' + line);
    assert.equal(hostKeyState(file, target, key), 'changed');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
