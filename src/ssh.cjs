const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { posix } = require('node:path');
const { Client, utils } = require('ssh2');

const fingerprint = key => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');

function hostKeyState(file, name, key) {
  if (!fs.existsSync(file)) return 'new';
  const encoded = key.toString('base64');
  const entries = fs.readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim().split(/\s+/));
  let matched = false;
  let trusted = false;
  for (const entry of entries) {
    const marker = entry[0]?.startsWith('@') ? entry.shift() : '';
    if (!entry[0]?.toLowerCase().split(',').includes(name)) continue;
    matched = true;
    if (entry[2] !== encoded) continue;
    if (marker === '@revoked') return 'changed';
    if (!marker) trusted = true;
  }
  return trusted ? 'known' : matched ? 'changed' : 'new';
}

async function verifyHost(file, profile, key, approve, live) {
  const host = profile.host.toLowerCase();
  const name = profile.port === 22 ? host : '[' + host + ']:' + profile.port;
  const before = hostKeyState(file, name, key);
  if (before === 'known') return true;
  if (before === 'changed') throw new Error('SSH 主机密钥已变化：' + name + ' · ' + fingerprint(key));
  if (!await approve(name, fingerprint(key)) || !live()) return false;
  const after = hostKeyState(file, name, key);
  if (after === 'known') return true;
  if (after === 'changed') throw new Error('SSH 主机密钥已变化：' + name);
  const algorithm = utils.parseKey(key);
  if (algorithm instanceof Error) throw new Error('无法识别服务器主机密钥');
  fs.appendFileSync(file, name + ' ' + algorithm.type + ' ' + key.toString('base64') + '\n', { mode: 0o600 });
  return true;
}

class SshTerminal extends EventEmitter {
  constructor(profile, options) {
    super();
    this.profile = profile;
    this.options = options;
    this.client = new Client();
    this.size = { cols: 100, rows: 28 };
    this.active = true;
    this.attempts = 0;
    this.triedKey = false;
    this.triedKeyboard = false;
    this.secret = null;
    this.pendingSecret = null;
  }

  onData(listener) { this.on('data', listener); }
  onExit(listener) { this.once('exit', listener); }
  write(text) { this.channel?.write(text); }

  async upload(destination, chunks, signal, checkLease) {
    signal.throwIfAborted();
    const sftp = await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      this.client.sftp((error, channel) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) channel?.end();
        else if (error) reject(error);
        else resolve(channel);
      });
    });
    const directory = posix.dirname(destination);
    const temporary = (directory === '/' ? '' : directory) + '/.agent-relay-' + randomUUID() + '.part';
    const channel = new AbortController();
    const stop = error => channel.abort(error);
    sftp.once('close', () => stop(new Error('SFTP channel closed')));
    sftp.on('error', stop);
    const call = (method, ...args) => new Promise((resolve, reject) => {
      channel.signal.throwIfAborted();
      const abort = () => reject(channel.signal.reason);
      channel.signal.addEventListener('abort', abort, { once: true });
      const done = (error, value) => {
        channel.signal.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      try { sftp[method](...args, done); } catch (error) { done(error); }
    });
    let cleanupTimer;
    const abort = () => {
      cleanupTimer = setTimeout(() => stop(signal.reason), 5000).unref();
    };
    signal.addEventListener('abort', abort, { once: true });
    let handle;
    let temporaryExists = false;
    let offset = 0;
    try {
      signal.throwIfAborted();
      handle = await call('open', temporary, 'wx', 0o600);
      temporaryExists = true;
      const transferSignal = AbortSignal.any([signal, channel.signal]);
      for await (const chunk of chunks(transferSignal)) {
        transferSignal.throwIfAborted();
        await call('write', handle, chunk, 0, chunk.length, offset);
        offset += chunk.length;
      }
      signal.throwIfAborted();
      await call('close', handle);
      handle = null;
      checkLease();
      await call('rename', temporary, destination);
      temporaryExists = false;
      return offset;
    } finally {
      try {
        if (handle) await call('close', handle).catch(() => {});
        if (temporaryExists) await call('unlink', temporary).catch(() => {});
      } finally {
        signal.removeEventListener('abort', abort);
        clearTimeout(cleanupTimer);
        sftp.end();
      }
    }
  }

  resize(cols, rows) {
    this.size = { cols, rows };
    this.channel?.setWindow(rows, cols, 0, 0);
  }

  finish(code, reason) {
    if (!this.active) return;
    this.active = false;
    this.secret = null;
    this.pendingSecret = null;
    this.emit('exit', { exitCode: code, reason });
  }

  kill() {
    this.finish(0);
    this.client.destroy();
  }

  fail(error) {
    if (!this.active) return;
    this.finish(1, error.message);
    this.client.destroy();
  }

  async findKey() {
    const raw = fs.readFileSync(this.profile.keyPath);
    try {
      let key = utils.parseKey(raw);
      if (!(key instanceof Error)) return key;
      if (!/passphrase|encrypted/i.test(key.message)) throw key;
      const saved = this.secret?.kind === 'passphrase' ? this.secret : null;
      if (saved) {
        key = utils.parseKey(raw, saved.value);
        if (!(key instanceof Error)) return key;
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const answer = await this.options.prompt('passphrase', '私钥口令', true, saved || attempt > 0);
        if (!answer || !this.active) return null;
        key = utils.parseKey(raw, answer.value);
        if (!(key instanceof Error)) {
          this.pendingSecret = { kind: 'passphrase', ...answer };
          return key;
        }
      }
      throw new Error('无法解锁私钥，请检查口令');
    } finally {
      raw.fill(0);
    }
  }

  async auth(methods, partial, next) {
    const username = this.profile.user;
    if (!methods) return next({ type: 'none', username });
    if (this.pendingSecret?.kind === 'password') this.pendingSecret = null;
    this.keyAccepted ||= partial && this.triedKey;
    if (this.profile.keyPath && !this.triedKey && methods.includes('publickey')) {
      this.triedKey = true;
      const key = await this.findKey();
      return next(this.active && key ? { type: 'publickey', username, key } : false);
    }
    if (this.profile.keyPath && !this.keyAccepted && this.triedKey) return next(false);
    if ((!this.profile.keyPath || this.keyAccepted) && methods.includes('password') && this.attempts < 3) {
      const saved = this.attempts++ === 0 && this.secret?.kind === 'password' ? this.secret : null;
      const answer = saved || await this.options.prompt('password', 'SSH 密码', !this.profile.keyPath, this.attempts > 1);
      if (!this.active || !answer) return next(false);
      if (!saved && !this.profile.keyPath) this.pendingSecret = { kind: 'password', ...answer };
      return next({ type: 'password', username, password: answer.value });
    }
    if (methods.includes('keyboard-interactive') && !this.triedKeyboard) {
      this.triedKeyboard = true;
      return next({
        type: 'keyboard-interactive', username,
        prompt: (_name, _instructions, _language, prompts, finish) => {
          this.challenge(prompts).then(answers => {
            if (answers && this.active) finish(answers);
            else this.kill();
          }).catch(error => this.fail(error));
        }
      });
    }
    next(false);
  }

  async challenge(prompts) {
    const answers = [];
    for (const item of prompts) {
      const answer = await this.options.prompt(item.echo ? 'text' : 'challenge', item.prompt, false, false);
      if (!answer || !this.active) return null;
      answers.push(answer.value);
    }
    return answers;
  }

  start() {
    const { host, port, user } = this.profile;
    this.secret = this.options.readSecret();
    this.client.on('error', error => this.fail(error));
    this.client.once('close', () => this.finish(0));
    this.client.once('ready', () => {
      if (!this.active) return;
      if (this.pendingSecret) {
        try { this.options.persistSecret(this.pendingSecret); }
        catch (error) { this.emit('notice', '已登录，无法保存凭据：' + error.message); }
      }
      this.secret = null;
      this.pendingSecret = null;
      this.client.shell({ term: 'xterm-256color', ...this.size }, (error, channel) => {
        if (error) return this.fail(error);
        if (!this.active) { channel.close(); return; }
        this.channel = channel;
        const stdout = new StringDecoder('utf8');
        const stderr = new StringDecoder('utf8');
        channel.on('data', chunk => this.emit('data', stdout.write(chunk)));
        channel.stderr.on('data', chunk => this.emit('data', stderr.write(chunk)));
        channel.on('error', reason => this.fail(reason));
        channel.on('close', (code) => {
          const remainder = stdout.end() + stderr.end();
          if (remainder) this.emit('data', remainder);
          this.finish(code ?? 0);
          this.client.end();
        });
        this.resize(this.size.cols, this.size.rows);
        this.emit('ready');
      });
    });
    this.client.connect({
      host, port, username: user, readyTimeout: 180_000, keepaliveInterval: 30_000, keepaliveCountMax: 3,
      hostVerifier: (key, callback) => {
        verifyHost(this.options.knownHosts, this.profile, key, this.options.approve, () => this.active)
          .then(accepted => callback(accepted && this.active)).catch(error => this.fail(error));
      },
      authHandler: (methods, partial, next) => {
        this.auth(methods, partial, next).catch(error => this.fail(error));
      }
    });
  }
}

module.exports = { SshTerminal, hostKeyState };
