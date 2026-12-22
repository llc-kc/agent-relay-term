const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBridge, FrameParser } = require('./bridge.cjs');

const OUTPUT_LIMIT = 1024 * 1024;
const MAX_RUNS = 100;

class Session {
  constructor(profile, directory, publish, tab = { id: profile.id, number: 1 }) {
    this.profile = profile;
    this.tabId = tab.id;
    this.tabNumber = tab.number;
    this.id = randomUUID();
    this.directory = directory;
    this.publish = publish;
    this.mode = 'manual';
    this.run = null;
    this.runs = new Map();
    this.requests = new Map();
    this.sequence = 0;
  }

  get tabName() {
    return this.profile.name + (this.tabNumber === 1 ? '' : ' (' + this.tabNumber + ')');
  }

  get logPath() {
    return path.join(this.directory, this.id + '.jsonl');
  }

  append(run, type, fields = {}) {
    const event = {
      seq: ++this.sequence, time: new Date().toISOString(), type,
      tabId: this.tabId, tab: this.tabName, sessionId: this.id,
      executionId: run.id, ...fields
    };
    try {
      fs.appendFileSync(this.logPath, JSON.stringify(event) + '\n', { mode: 0o600 });
    } catch (error) {
      this.logError = error.message;
      this.publish('notice', '无法写入历史日志：' + error.message);
      if (type === 'accepted') throw new Error('无法写入历史，命令未提交');
      this.releasing = true;
    }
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
      if (this.parser) this.parser.write(data);
      else this.output(data);
    });
    terminal.onExit(({ exitCode, reason }) => {
      if (this.terminal !== terminal) return;
      this.terminal = null;
      this.finishArming(new Error('终端已退出，交接中止'));
      this.parser?.flush();
      this.finish('unknown', { reason: this.profile.kind ? 'Terminal exited' : 'SSH disconnected' });
      this.lease = null;
      this.pair = null;
      clearTimeout(this.recovery);
      this.setMode('disconnected');
      this.publish('notice', reason || (this.profile.kind ? '终端已退出' : 'SSH 已退出') + '（' + exitCode + '）');
    });
  }

  setMode(mode) {
    this.mode = mode;
    this.publish('mode', mode);
  }

  arm() {
    if (!this.terminal || this.mode !== 'manual') throw new Error('终端当前无法交接');
    const bridge = createBridge();
    this.parser = new FrameParser(bridge.prefix, data => this.output(data), frame => this.frame(frame));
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
        this.terminal.write(bridge.bootstrap + '\r');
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
    if (error) pending.reject(error);
    else pending.resolve();
  }

  frame(frame) {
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
    if (this.mode !== 'agent_ready' || this.run || !this.terminal || this.logError) throw new Error('Session is not ready');
    if (this.requests.size >= MAX_RUNS) throw new Error('Session history limit reached. Reconnect to start a new session.');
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

  release() {
    this.lease = null;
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
    this.finishArming(new Error('终端已关闭，交接中止'));
    this.finish('unknown', { reason: 'Session closed' });
    this.lease = null;
    this.pair = null;
    clearTimeout(this.recovery);
    const terminal = this.terminal;
    this.terminal = null;
    terminal?.kill();
    this.setMode('disconnected');
  }
}

module.exports = { Session };
