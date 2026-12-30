const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createAuditBootstrap, createBridge, framePrefix, FrameParser } = require('./bridge.cjs');

const OUTPUT_LIMIT = 1024 * 1024;

class Session {
  constructor(profile, directory, publish, tab = { id: profile.id, number: 1 }) {
    this.profile = profile;
    this.tabId = tab.id;
    this.tabNumber = tab.number;
    this.windowId = tab.windowId;
    this.id = randomUUID();
    this.publish = publish;
    this.mode = 'manual';
    this.run = null;
    this.runs = new Map();
    this.requests = new Map();
    this.sequence = 0;
    this.prefix = framePrefix();
    this.auditBootstrap = createAuditBootstrap(this.prefix);
    this.bridge = createBridge(this.prefix);
    this.parser = new FrameParser(this.prefix, data => this.output(data), frame => this.frame(frame));
    const label = Array.from(this.tabName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 40).join('').replace(/[. ]+$/, '') || 'tab';
    const timestamp = new Date().toISOString().replaceAll(':', '-');
    this.logPath = path.join(directory, `relay-${timestamp}-win${this.windowId ?? 0}-tab${this.tabNumber}-${label}-${this.id}.jsonl`);
    const { kind = 'ssh', host, port, user } = profile;
    this.record('session_opened', { kind, host, port, user });
  }

  get tabName() {
    return this.profile.name + (this.tabNumber === 1 ? '' : ' (' + this.tabNumber + ')');
  }

  record(type, fields = {}) {
    const event = {
      seq: ++this.sequence, time: new Date().toISOString(), type,
      windowId: this.windowId, tabId: this.tabId, tab: this.tabName,
      tabNumber: this.tabNumber, sessionId: this.id, ...fields
    };
    try {
      fs.appendFileSync(this.logPath, JSON.stringify(event) + '\n', { mode: 0o600 });
    } catch (error) {
      if (!this.logError) this.publish('notice', '无法写入历史日志：' + error.message);
      this.logError = error.message;
      if (type === 'session_opened') throw new Error('无法创建标签页日志：' + error.message);
      if (type === 'accepted') throw new Error('无法写入历史，命令未提交');
      if (type === 'upload_started') throw new Error('无法写入历史，上传未开始');
      this.releasing = true;
    }
    return event;
  }

  append(run, type, fields = {}) {
    const event = this.record(type, { source: 'agent', executionId: run.id, ...fields });
    run.events.push(event);
    this.publish('run', event);
  }

  output(data) {
    if (!data) return;
    this.publish('terminal', data);
    const run = this.run;
    if (!run || !run.started || run.cut) return;
    const bytes = Buffer.from(data);
    const remain = OUTPUT_LIMIT - run.bytes;
    const text = bytes.length > remain ? bytes.subarray(0, remain).toString('utf8') : data;
    run.bytes += Buffer.byteLength(text);
    if (text) this.append(run, 'output', { text });
    if (bytes.length > remain) {
      run.cut = true;
      this.append(run, 'truncated', { limitBytes: OUTPUT_LIMIT });
    }
  }

  connect(terminal) {
    this.terminal = terminal;
    terminal.onData(data => {
      if (this.terminal !== terminal) return;
      this.parser.write(data);
    });
    terminal.onExit(({ exitCode, reason }) => {
      if (this.terminal !== terminal) return;
      this.terminal = null;
      this.transfer?.abort(new Error('SSH disconnected'));
      this.finishArming(new Error('终端已退出，交接中止'));
      this.parser.flush();
      this.finish('unknown', { reason: this.profile.kind ? 'Terminal exited' : 'SSH disconnected' });
      this.lease = null;
      this.pair = null;
      clearTimeout(this.recovery);
      clearTimeout(this.auditTimer);
      this.record('terminal_exited', { exitCode, reason });
      this.setMode('disconnected');
      this.publish('notice', reason || (this.profile.kind ? '终端已退出' : 'SSH 已退出') + '（' + exitCode + '）');
    });
  }

  setMode(mode) {
    if (this.mode !== mode) this.record('mode_changed', { from: this.mode, to: mode });
    this.mode = mode;
    this.publish('mode', mode);
  }

  startAudit() {
    this.auditTimer = setTimeout(() => {
      this.record('bash_audit_unconfirmed');
      this.publish('notice', '未收到 Bash 命令日志就绪确认。');
    }, 5000);
    this.auditTimer.unref();
    this.terminal.write(this.auditBootstrap + '\r');
  }

  arm() {
    if (!this.terminal || this.mode !== 'manual') throw new Error('终端当前无法交接');
    this.record('handoff_requested');
    this.releasing = false;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finishArming(new Error('未收到 Bash 的就绪确认。请回到空闲 Bash 提示符后重试。'));
        this.release();
      }, 5000);
      timer.unref();
      this.pendingArm = { resolve, reject, timer };
      this.setMode('arming');
      try {
        this.terminal.write(this.bridge.bootstrap + '\r');
      } catch (error) {
        this.finishArming(error);
        this.release();
      }
    });
  }

  finishArming(error) {
    const pending = this.pendingArm;
    if (!pending) return;
    this.pendingArm = null;
    clearTimeout(pending.timer);
    if (error) {
      this.record('handoff_failed', { reason: error.message });
      pending.reject(error);
    } else {
      this.record('handoff_ready');
      pending.resolve();
    }
  }

  frame(frame) {
    if (frame.kind === 'A') {
      clearTimeout(this.auditTimer);
      this.record('bash_audit_ready');
      return;
    }
    if (frame.kind === 'M') {
      if (frame.command !== this.bridge.bootstrap && frame.command !== this.auditBootstrap) {
        this.record('command', { source: 'manual', command: frame.command });
      }
      return;
    }
    if (frame.kind === 'R' && this.mode === 'arming') {
      this.setMode('agent_ready');
      this.finishArming();
      return;
    }
    if (frame.kind === 'R' && this.mode === 'manual' && this.releasing) {
      this.setMode('recovering');
      this.terminal?.write('leave\r');
      return;
    }
    if (frame.kind === 'L') {
      this.transfer?.abort(new Error('Bash bridge exited'));
      this.record('handoff_ended');
      this.finishArming(new Error('Bash 已退出交接'));
      this.finish('unknown', { reason: 'Bash bridge exited' });
      this.lease = null;
      this.pair = null;
      this.releasing = false;
      clearTimeout(this.recovery);
      this.setMode('manual');
      return;
    }
    const run = this.run;
    if (!run || frame.id !== run.id) return;
    if (frame.kind === 'S' && !run.started) {
      run.started = true;
      this.append(run, 'running');
    }
    if (frame.kind === 'D' && run.started) {
      const status = run.cancelRequested && frame.code === 130 ? 'cancelled' : frame.code === 0 ? 'succeeded' : 'failed';
      this.finish(status, { exitCode: frame.code });
      this.setMode('agent_ready');
      if (this.releasing || this.logError) this.release();
    }
  }

  getOrIssuePair(config, now = Date.now()) {
    if (this.lease) throw new Error('Agent 已接入。收回控制后可重新交接。');
    if (this.mode !== 'agent_ready') throw new Error('终端当前无法交接');
    if (!this.pair) {
      const { pairingCodeTtlSeconds, agentLeaseTtlSeconds } = config;
      this.pair = {
        code: randomBytes(24).toString('hex'),
        expires: now + pairingCodeTtlSeconds * 1000,
        agentLeaseTtlSeconds
      };
      this.record('pairing_issued', { expiresAt: new Date(this.pair.expires).toISOString() });
    }
    this.expirePair(now);
    return this.pair;
  }

  expirePair(now = Date.now()) {
    if (this.pair && !this.pair.expired && this.pair.expires <= now) {
      // Retain the issued code until the handoff ends, even after it expires.
      this.pair.expired = true;
      this.record('pairing_expired');
    }
  }

  canClaimPair(code, now = Date.now()) {
    return this.mode === 'agent_ready' && !this.lease && !!this.pair &&
      !this.pair.expired && this.pair.code === code && this.pair.expires > now;
  }

  grantLease(token, expires) {
    this.requests.clear();
    this.pair = null;
    this.lease = { token, expires };
  }

  async upload(remotePath, bytes, transport) {
    const lease = this.lease;
    if (!lease || lease.expires <= Date.now()) throw new Error('Lease expired or revoked');
    if (this.profile.kind || !this.terminal?.upload) throw new Error('Upload requires an SSH session with SFTP');
    if (this.mode !== 'agent_ready' || this.transfer || this.logError) throw new Error('Session is not ready');
    if (typeof remotePath !== 'string' || !remotePath.startsWith('/') ||
        remotePath.endsWith('/') || remotePath.includes('\0') ||
        ['.', '..'].includes(path.posix.basename(remotePath))) {
      throw new Error('Upload requires an absolute remote file path');
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid upload size');

    const fields = { source: 'agent', remotePath, bytes };
    this.record('upload_started', fields);
    const transfer = this.transfer = new AbortController();
    const signal = AbortSignal.any([transfer.signal, transport.signal]);
    const checkLease = () => {
      signal.throwIfAborted();
      if (this.lease !== lease || lease.expires <= Date.now()) throw new Error('Lease expired or revoked');
    };
    try {
      const written = await this.terminal.upload(remotePath, transport.readUpload, signal, checkLease);
      this.record('upload_succeeded', fields);
      return { status: 'succeeded', remotePath, bytes: written };
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      this.record('upload_failed', { ...fields, reason: failure.message });
      throw failure;
    } finally {
      this.transfer = null;
      if (this.logError && this.lease === lease) this.release('history_error');
    }
  }

  execute(requestId, command) {
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(requestId)) throw new Error('Invalid requestId');
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command) > 2800) {
      throw new Error('Command must contain 1–2800 UTF-8 bytes');
    }
    const previous = this.requests.get(requestId);
    if (previous) {
      if (previous.command !== command) throw new Error('requestId was already used with another command');
      return { executionId: previous.id };
    }
    if (this.mode !== 'agent_ready' || this.run || this.transfer || !this.terminal || this.logError) throw new Error('Session is not ready');
    const run = { id: randomBytes(6).toString('hex'), requestId, command, events: [], bytes: 0, status: 'accepted' };
    this.append(run, 'accepted', { command, requestId });
    this.run = run;
    this.runs.set(run.id, run);
    this.requests.set(requestId, run);
    this.setMode('agent_running');
    try {
      this.terminal.write(run.id + ' ' + Buffer.from(command).toString('base64') + '\r');
    } catch {
      this.finish('unknown', { reason: 'PTY write failed' });
      this.release();
    }
    return { executionId: run.id };
  }

  finish(status, fields) {
    if (!this.run) return;
    const run = this.run;
    run.status = status;
    this.run = null;
    clearTimeout(this.recovery);
    this.append(run, status, fields);
  }

  cancel() {
    if (!this.run || this.run.cancelRequested) return;
    this.run.cancelRequested = true;
    this.append(this.run, 'interrupt_requested');
    this.terminal?.write('\x03');
    this.recovery = setTimeout(() => {
      this.finish('unknown', { reason: 'Interrupt was not confirmed' });
      this.lease = null;
      this.pair = null;
      this.setMode('recovering');
    }, 5000);
    this.recovery.unref();
  }

  release(reason = 'requested') {
    if (this.mode !== 'manual' && this.mode !== 'disconnected') this.record('handoff_release', { reason });
    this.lease = null;
    this.transfer?.abort(new Error('Lease expired or revoked'));
    this.pair = null;
    this.releasing = true;
    if (this.run) {
      this.cancel();
    } else if (this.mode === 'agent_ready') {
      this.setMode('recovering');
      this.terminal?.write('leave\r');
    } else if (this.mode === 'arming') {
      this.finishArming(new Error('已取消交接'));
      this.setMode('manual');
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.transfer?.abort(new Error('Session closed'));
    this.record('session_closed');
    this.finishArming(new Error('终端已关闭，交接中止'));
    this.finish('unknown', { reason: 'Session closed' });
    this.lease = null;
    this.pair = null;
    clearTimeout(this.recovery);
    clearTimeout(this.auditTimer);
    const terminal = this.terminal;
    this.terminal = null;
    terminal?.kill();
    this.setMode('disconnected');
  }
}

module.exports = { Session };
