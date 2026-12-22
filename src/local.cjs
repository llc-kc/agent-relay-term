const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const pty = require('node-pty');

function parseWslList(buffer) {
  const encoding = buffer.includes(0) || (buffer[0] === 0xff && buffer[1] === 0xfe) ? 'utf16le' : 'utf8';
  return [...new Set(buffer.toString(encoding).replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
}

const wslPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');

async function listLocal() {
  if (process.platform === 'linux') return [{ id: 'local', name: '本机终端', kind: 'local' }];
  if (process.platform !== 'win32' || !fs.existsSync(wslPath())) return [];
  try {
    const { stdout } = await promisify(execFile)(wslPath(), ['--list', '--quiet'], {
      encoding: 'buffer', windowsHide: true, timeout: 5000
    });
    return parseWslList(stdout).map(distro => ({
      id: 'wsl:' + Buffer.from(distro).toString('base64url'), kind: 'wsl', name: distro
    }));
  } catch {
    return [];
  }
}

function launchLocal(profile, home) {
  const env = { ...process.env, TERM: 'xterm-256color' };
  delete env.RELAY_LEASE;
  delete env.ELECTRON_RUN_AS_NODE;
  let shell;
  let args;
  if (profile.kind === 'wsl') {
    shell = wslPath();
    args = ['--distribution', profile.name, '--cd', '~'];
  } else {
    shell = '/bin/bash';
    if (process.env.SHELL && path.isAbsolute(process.env.SHELL) && fs.existsSync(process.env.SHELL)) {
      shell = process.env.SHELL;
    }
    args = ['-l'];
  }
  return pty.spawn(shell, args, { name: 'xterm-256color', cols: 100, rows: 28, cwd: home, env });
}

module.exports = { listLocal, launchLocal, parseWslList };
