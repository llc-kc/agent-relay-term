const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { registerDesktop } = require('../src/linux-desktop.cjs');

test('Linux launcher follows moved builds and preserves a custom launcher', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-desktop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'applications/agent-relay-term.desktop');
  const image = path.join(root, 'icons/hicolor/256x256/apps/agent-relay-term.png');
  registerDesktop(Buffer.from('first'), '/opt/old/agent-relay-term', root);
  registerDesktop(Buffer.from('second'), '/opt/new build/100%/agent-relay-term', root);
  const launcher = fs.readFileSync(entry, 'utf8');
  assert.match(launcher, /^Exec="\/opt\/new build\/100%%\/agent-relay-term"$/m);
  assert.match(launcher, /^Icon=agent-relay-term$/m);
  assert.equal(fs.readFileSync(image, 'utf8'), 'second');

  fs.writeFileSync(entry, '[Desktop Entry]\nName=Custom\n');
  registerDesktop(Buffer.from('third'), '/opt/other/agent-relay-term', root);
  assert.equal(fs.readFileSync(entry, 'utf8'), '[Desktop Entry]\nName=Custom\n');
});
