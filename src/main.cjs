const { app, BrowserWindow, dialog, ipcMain, clipboard } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { load: loadYaml, CORE_SCHEMA } = require('js-yaml');
const { listLocal, launchLocal } = require('./local.cjs');
const { SshTerminal } = require('./ssh.cjs');
const { Credentials, available: credentialStorageAvailable } = require('./credentials.cjs');
const { Session } = require('./session.cjs');

const secret = () => randomBytes(24).toString('hex');
const data = process.env.RELAY_HOME || path.join(app.getPath('appData'), 'agent-relay-term');
const legacyLogs = path.join(data, 'history');
const executableDirectory = app.isPackaged ? path.dirname(process.execPath) : app.getAppPath();
const logDirectory = path.join(executableDirectory, 'agent-relay-term-logs');
const profilePath = path.join(data, 'profiles.json');
const endpointPath = path.join(data, 'endpoint.json');
const knownHosts = path.join(data, 'known_hosts');
const credentials = new Credentials(path.join(data, 'credentials.json'));
const clientKey = secret();
const tabs = new Map();
const sessions = new Map();
const prompts = new Map();
let localProfiles = new Map();
let profiles = [];
let window;
let server;
let quitting = false;

function handoffConfig() {
  const file = path.join(executableDirectory, 'config.yaml');
  const defaults = { pairingCodeTtlSeconds: 120, agentLeaseTtlSeconds: 900, agentNodeTimeoutSeconds: 180 };
  try {
    const config = loadYaml(fs.readFileSync(file, 'utf8'), { schema: CORE_SCHEMA });
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('应为键值映射');
    for (const [key, value] of Object.entries(config)) {
      if (!Object.hasOwn(defaults, key)) throw new Error('未知设置 ' + key);
      if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(Date.now() + value * 1000)) {
        throw new Error(key + ' 必须是有效的正整数秒数');
      }
      defaults[key] = value;
    }
    return defaults;
  } catch (error) {
    if (error.code === 'ENOENT') return defaults;
    throw new Error('config.yaml：' + error.message);
  }
}

function send(tabId, type, value) {
  if (window && !window.isDestroyed()) window.webContents.send('relay:event', { tabId, type, value });
}

function saveProfiles() {
  const temp = profilePath + '.new';
  fs.writeFileSync(temp, JSON.stringify(profiles, null, 2), { mode: 0o600 });
  fs.renameSync(temp, profilePath);
}

function getProfile(id) {
  const profile = profiles.find(item => item.id === id);
  if (!profile) throw new Error('标签页不存在');
  return profile;
}

function summary(profile) {
  return profile.kind ? profile : { ...profile, remembered: credentials.has(profile.id) };
}

function settlePrompt(id, answer = null) {
  const entry = prompts.get(id);
  if (!entry) return;
  prompts.delete(id);
  entry.resolve(answer);
  send(entry.tabId, 'auth-end', id);
}

function promptCredential(session, kind, label, canRemember, retry) {
  if (sessions.get(session.tabId) !== session || !session.terminal) return Promise.resolve(null);
  const id = randomUUID();
  return new Promise(resolve => {
    prompts.set(id, { tabId: session.tabId, canRemember, resolve });
    send(session.tabId, 'auth', {
      id, kind, label, retry,
      labelForSession: session.tabName + ' · ' + session.profile.user + '@' + session.profile.host,
      canRemember,
      secureStorage: canRemember && credentialStorageAvailable()
    });
  });
}

function closeTab(id) {
  sessions.get(id)?.close();
  sessions.delete(id);
  tabs.delete(id);
}

function createSession(tab) {
  let session;
  session = new Session(tab.profile, logDirectory, (type, value) => {
    if (sessions.get(tab.id) === session) send(tab.id, type, value);
  }, tab);
  sessions.set(tab.id, session);
  return session;
}

function connect(id) {
  const tab = tabs.get(id);
  if (!tab) throw new Error('标签页不存在');
  if (sessions.get(id)?.terminal) return;
  const { profile } = tab;
  const previous = sessions.get(id);
  if (previous?.started || previous?.closed) previous.close();
  const session = previous && !previous.closed ? previous : createSession(tab);
  session.started = true;
  session.record('connection_started');
  if (profile.kind) {
    try {
      session.connect(launchLocal(profile, app.getPath('home')));
      session.startAudit();
      session.setMode('manual');
    } catch (error) {
      session.record('connection_failed', { reason: error.message });
      session.close();
      throw error;
    }
    return;
  }
  const terminal = new SshTerminal(profile, {
    knownHosts,
    approve: async (name, fingerprint) => {
      const decision = await dialog.showMessageBox(window, {
        type: 'question', title: '确认 SSH 主机密钥', message: name,
        detail: '请通过可信渠道核对服务器指纹后继续。\\n' + fingerprint,
        buttons: ['拒绝', '信任并连接'], defaultId: 0, cancelId: 0
      });
      return decision.response === 1;
    },
    prompt: (...args) => promptCredential(session, ...args),
    readSecret: () => {
      try { return credentials.read(profile.id); }
      catch (error) {
        send(id, 'notice', '无法读取已保存凭据，本次请手动输入：' + error.message);
        return null;
      }
    },
    persistSecret: answer => {
      if (answer.remember) credentials.save(profile.id, answer);
      else if (credentialStorageAvailable()) credentials.clear(profile.id);
      send(id, 'profile', summary(profile));
    }
  });
  session.connect(terminal);
  terminal.onExit(() => {
    for (const [promptId, prompt] of prompts) {
      if (prompt.tabId === id) settlePrompt(promptId);
    }
  });
  terminal.once('ready', () => {
    try {
      session.startAudit();
      session.setMode('manual');
    } catch (error) {
      terminal.fail(error);
    }
  });
  session.setMode('connecting');
  try { terminal.start(); } catch (error) { terminal.fail(error); }
}

function historyFiles(directory, namePattern) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const match = entry.isFile() && namePattern.exec(entry.name);
    if (!match) return [];
    const file = path.join(directory, entry.name);
    return [{ id: match[1], filename: entry.name, file, modified: fs.statSync(file).mtimeMs }];
  });
}

function listHistory() {
  const sessionLogName = /^relay-.*-([a-f0-9-]{36})\.jsonl$/;
  return [
    ...historyFiles(logDirectory, sessionLogName),
    ...historyFiles(executableDirectory, sessionLogName),
    ...historyFiles(legacyLogs, /^([a-f0-9-]{36})\.jsonl$/)
  ].sort((a, b) => b.modified - a.modified);
}

function readHistory(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('历史编号无效');
  const file = listHistory().find(record => record.id === id)?.file;
  if (!file) throw new Error('找不到历史日志');
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const offset = Math.max(0, size - 1024 * 1024);
    const buffer = Buffer.alloc(size - offset);
    fs.readSync(fd, buffer, 0, buffer.length, offset);
    const lines = buffer.toString('utf8').split('\n');
    if (offset) lines.shift();
    return lines.flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  } finally {
    fs.closeSync(fd);
  }
}

function cliInvocation() {
  const quote = value => process.platform === 'win32' ? "'" + value.replaceAll("'", "''") + "'" : "'" + value.replaceAll("'", "'\\''") + "'";
  if (!app.isPackaged) {
    return 'node ' + quote(path.join(app.getAppPath(), 'cli', 'relay.cjs'));
  }
  const cliDirectory = path.join(process.resourcesPath, 'relay-cli');
  return process.platform === 'win32' ? '& ' + quote(path.join(cliDirectory, 'relay.cmd')) : 'sh ' + quote(path.join(cliDirectory, 'relay.sh'));
}

function registerUI() {
  const handlers = {
    profiles: () => profiles.map(summary),
    localProfiles: async () => {
      const detected = await listLocal();
      localProfiles = new Map(detected.map(profile => [profile.id, profile]));
      return detected;
    },
    auth: ({ id, answer }) => {
      const entry = prompts.get(id);
      if (!entry) return;
      if (answer === null) return settlePrompt(id);
      if (typeof answer?.value !== 'string' || Buffer.byteLength(answer.value) > 8192) {
        throw new Error('认证输入过长');
      }
      settlePrompt(id, { value: answer.value, remember: entry.canRemember && answer.remember === true });
    },
    forget: id => {
      const profile = getProfile(id);
      credentials.clear(id);
      return summary(profile);
    },
    create: form => {
      const name = String(form.name || '').trim();
      const host = String(form.host || '').trim();
      const user = String(form.user || '').trim();
      const port = Number(form.port || 22);
      const keyPath = String(form.keyPath || '').trim();
      if (!name || name.length > 80 || !/^[a-zA-Z0-9_.:%-]+$/.test(host) || !/^[a-zA-Z0-9_.@\\-]+$/.test(user) ||
          !Number.isInteger(port) || port < 1 || port > 65535 || (keyPath && !path.isAbsolute(keyPath))) {
        throw new Error('请填写有效的标签名、主机、用户、端口和绝对密钥路径');
      }
      const profile = { id: randomUUID(), name, host, port, user, keyPath };
      profiles.push(profile);
      saveProfiles();
      return profile;
    },
    rename: ({ id, name }) => {
      const label = String(name || '').trim();
      if (!label || label.length > 80) throw new Error('请输入 1–80 个字符的名称');
      const profile = getProfile(id);
      profile.name = label;
      saveProfiles();
      return summary(profile);
    },
    remove: id => {
      getProfile(id);
      credentials.clear(id);
      profiles = profiles.filter(profile => profile.id !== id);
      saveProfiles();
      for (const tab of tabs.values()) {
        if (tab.profile.id === id) closeTab(tab.id);
      }
    },
    openTab: profileId => {
      const profile = localProfiles.get(profileId) || getProfile(profileId);
      const numbers = [...tabs.values()].filter(tab => tab.profile.id === profileId).map(tab => tab.number);
      const tab = { id: randomUUID(), profile, number: Math.max(0, ...numbers) + 1, windowId: window.id };
      createSession(tab);
      tabs.set(tab.id, tab);
      return { ...tab, profile: summary(profile) };
    },
    connect,
    closeTab,
    disconnect: id => sessions.get(id)?.close(),
    key: async () => {
      const result = await dialog.showOpenDialog(window, { properties: ['openFile'] });
      return result.filePaths[0] || '';
    },
    clipboard: () => clipboard.readText(),
    copy: value => clipboard.writeText(String(value)),
    input: ({ id, value }) => {
      const session = sessions.get(id);
      if (typeof value === 'string' && session?.mode === 'manual') session.terminal?.write(value);
    },
    resize: ({ id, cols, rows }) => {
      if (Number.isInteger(cols) && Number.isInteger(rows) && cols >= 2 && rows >= 2 && cols <= 1000 && rows <= 500) {
        sessions.get(id)?.terminal?.resize(cols, rows);
      }
    },
    handoff: async id => {
      const session = sessions.get(id);
      if (!session) throw new Error('请先连接当前终端');
      if (session.lease) throw new Error('Agent 已接入。收回控制后可重新交接。');
      const { pairingCodeTtlSeconds, agentLeaseTtlSeconds } = handoffConfig();
      if (session.mode === 'manual') await session.arm();
      if (sessions.get(id) !== session || session.mode !== 'agent_ready') throw new Error('终端当前无法交接');
      const pair = { code: secret(), expires: Date.now() + pairingCodeTtlSeconds * 1000, agentLeaseTtlSeconds };
      clipboard.writeText(cliInvocation() + ' connect ' + pair.code);
      session.pair = pair;
      session.record('pairing_issued', { expiresAt: new Date(pair.expires).toISOString() });
      return pairingCodeTtlSeconds;
    },
    release: id => sessions.get(id)?.release(),
    logs: () => listHistory().map(({ id, filename, modified }) => ({ id, filename, modified })),
    history: id => ({ events: readHistory(id), active: [...sessions.values()].some(session => session.id === id && session.terminal) })
  };
  for (const [name, fn] of Object.entries(handlers)) {
    ipcMain.handle('relay:' + name, (event, arg) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid sender');
      return fn(arg);
    });
  }
}

function snapshot(session) {
  return { tabId: session.tabId, name: session.tabName, sessionId: session.id, mode: session.mode, expiresAt: session.lease?.expires };
}

function agentRequest(message) {
  if (message.clientKey !== clientKey) throw new Error('Invalid local client');
  if (message.operation === 'settings') {
    return { nodeTimeoutMs: handoffConfig().agentNodeTimeoutSeconds * 1000 };
  }
  if (message.operation === 'claim') {
    if (typeof message.code !== 'string') throw new Error('Pairing code required');
    const session = [...sessions.values()].find(value => value.pair?.code === message.code && value.pair.expires > Date.now());
    if (!session || session.mode !== 'agent_ready' || session.lease) throw new Error('Pairing code expired or session unavailable');
    const { agentLeaseTtlSeconds } = session.pair;
    session.pair = null;
    session.lease = { token: secret(), expires: Date.now() + agentLeaseTtlSeconds * 1000 };
    session.record('agent_claimed', { expiresAt: new Date(session.lease.expires).toISOString() });
    send(session.tabId, 'notice', 'Agent 已接入，授权有效期 ' + agentLeaseTtlSeconds + ' 秒。');
    return { ...snapshot(session), lease: session.lease.token };
  }
  if (typeof message.lease !== 'string') throw new Error('RELAY_LEASE required');
  const session = [...sessions.values()].find(value => value.lease?.token === message.lease && value.lease.expires > Date.now());
  if (!session) throw new Error('Lease expired or revoked');
  if (message.operation === 'current') return snapshot(session);
  if (message.operation === 'exec') return session.execute(message.requestId, message.command);
  const run = session.runs.get(message.executionId);
  if (!run) throw new Error('Unknown executionId');
  if (message.operation === 'cancel') {
    if (session.run === run) session.cancel();
    return { executionId: run.id, status: run.status };
  }
  const done = session.run !== run;
  if (message.operation === 'events') {
    const after = Number.isSafeInteger(message.after) ? message.after : 0;
    return { done, events: run.events.filter(event => event.seq > after) };
  }
  if (message.operation === 'result') {
    const final = done ? run.events.at(-1) : null;
    const outputTail = run.events.filter(event => event.type === 'output').map(event => event.text).join('').slice(-16000);
    return { executionId: run.id, status: done ? run.status : run.started ? 'running' : 'accepted',
      exitCode: final?.exitCode ?? null, reason: final?.reason, outputTail, truncated: !!run.cut,
      acceptedAt: run.events[0].time, finishedAt: final?.time, historyId: session.id };
  }
  throw new Error('Unsupported operation');
}

async function listen() {
  let address = '\\\\.\\pipe\\agent-relay-' + secret();
  if (process.platform !== 'win32') {
    const parent = process.env.XDG_RUNTIME_DIR || '/tmp';
    address = path.join(fs.mkdtempSync(path.join(parent, 'art-')), 'relay.sock');
  }
  server = net.createServer(socket => {
    socket.setEncoding('utf8');
    socket.setTimeout(125_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    let payload = '';
    let received = false;
    socket.on('data', chunk => {
      if (received) return;
      payload += chunk;
      if (payload.length > 16_384) {
        socket.destroy();
        return;
      }
      const end = payload.indexOf('\n');
      if (end < 0) return;
      received = true;
      let response;
      try {
        response = { ok: true, value: agentRequest(JSON.parse(payload.slice(0, end))) };
      } catch (error) {
        response = { ok: false, error: error.message };
      }
      if (!socket.destroyed) socket.end(JSON.stringify(response) + '\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  if (process.platform !== 'win32') fs.chmodSync(address, 0o600);
  fs.writeFileSync(endpointPath, JSON.stringify({ address, clientKey }), { mode: 0o600 });
  const expiry = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.lease && session.lease.expires <= Date.now()) session.release('lease_expired');
      if (session.pair && session.pair.expires <= Date.now()) {
        session.pair = null;
        session.record('pairing_expired');
      }
    }
  }, 1000);
  expiry.unref();
  return address;
}

async function start() {
  if (process.platform === 'linux' && app.isPackaged) {
    try {
      const icon = require('electron').nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
      require('./linux-desktop.cjs').registerDesktop(icon.resize({ width: 256 }).toPNG());
    } catch (error) {
      console.warn('Unable to register desktop icon', error.message);
    }
  }
  fs.mkdirSync(logDirectory, { recursive: true, mode: 0o700 });
  fs.mkdirSync(legacyLogs, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    fs.chmodSync(data, 0o700);
    fs.chmodSync(legacyLogs, 0o700);
  }
  if (fs.existsSync(profilePath)) profiles = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const address = await listen();
  app.on('will-quit', () => {
    quitting = true;
    for (const session of sessions.values()) session.close();
    fs.rmSync(endpointPath, { force: true });
    server.close();
    if (process.platform !== 'win32') {
      fs.rmSync(address, { force: true });
      fs.rmdirSync(path.dirname(address));
    }
  });
  registerUI();
  window = new BrowserWindow({
    width: 1280, height: 820, minWidth: 870, minHeight: 540,
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#111619', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  await window.loadFile(path.join(__dirname, 'index.html'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!window || quitting) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(start).catch(error => {
    dialog.showErrorBox('Agent Relay Term', error.message);
    app.quit();
  });
}
