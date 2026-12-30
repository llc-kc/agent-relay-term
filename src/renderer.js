const api = window.relay;
const $ = id => document.getElementById(id);
const tabs = new Map();
const saved = new Map();
const local = new Map();
const prompts = new Map();
let activePrompt;
const modes = {
  connecting: '正在连接', manual: '手工控制', arming: '等待 Bash 就绪', agent_ready: '已交接 · 等待命令',
  agent_running: 'Agent 执行中', recovering: '正在收回或等待恢复', disconnected: '未连接'
};
const statuses = {
  accepted: '已提交', running: '运行中', succeeded: '成功', failed: '失败',
  unknown: '结果未知', cancelled: '已中断', interrupt_requested: '已请求中断', truncated: '输出已截断'
};
let activeId;
let sidebar;
let historyRequest = 0;

function notice(message) {
  $('notice').hidden = !message;
  $('notice').textContent = message || '';
}

function handle(action) {
  return async event => {
    try { await action(event); } catch (error) { notice(error.message); }
  };
}

function addTab({ id, profile, number }) {
  const box = document.createElement('div');
  box.className = 'term';
  box.hidden = true;
  $('terminals').append(box);
  const terminal = new Terminal({
    scrollback: 5000, fontFamily: 'Consolas, Ubuntu Mono, monospace', fontSize: 14,
    theme: { background: '#111619', foreground: '#d8e5df', cursor: '#91e4b6', selectionBackground: '#335747' },
    cursorBlink: true, rightClickSelectsWord: false
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  const view = { id, profile, number, terminal, fit, box, mode: 'disconnected', runs: new Map() };
  tabs.set(id, view);
  terminal.open(box);
  terminal.onData(value => api.input({ id, value }).catch(error => notice(error.message)));
  terminal.onResize(({ cols, rows }) => api.resize({ id, cols, rows }).catch(error => notice(error.message)));
  const copySelection = handle(async () => {
    const selection = terminal.getSelection();
    if (selection) await api.copy(selection);
  });
  const paste = handle(async () => {
    const text = await api.clipboard();
    if (tabs.get(id) === view && activeId === id && !document.querySelector('dialog[open]')) {
      terminal.focus();
      terminal.paste(text);
    }
  });
  terminal.onSelectionChange(copySelection);
  box.addEventListener('mousedown', event => {
    if (event.button === 2) event.stopPropagation();
  }, true);
  box.addEventListener('contextmenu', event => {
    if (event.button !== 2) return;
    event.preventDefault();
    event.stopPropagation();
    paste();
  }, true);
  terminal.attachCustomKeyEventHandler(event => {
    if (event.type !== 'keydown') return true;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey && event.shiftKey && key === 'v') || (event.shiftKey && event.key === 'Insert')) {
      event.preventDefault();
      paste();
      return false;
    }
    if (event.ctrlKey && event.shiftKey && key === 'c') {
      event.preventDefault();
      copySelection();
      return false;
    }
    return true;
  });
  return view;
}

function size(view) {
  if (view && !view.box.hidden) {
    view.fit.fit();
    api.resize({ id: view.id, cols: view.terminal.cols, rows: view.terminal.rows }).catch(error => notice(error.message));
  }
}

function renderToolbar() {
  const view = tabs.get(activeId);
  $('toolbar').hidden = !view;
  $('empty').hidden = !!view;
  if (!view) return;
  const profile = view.profile;
  $('target').textContent = profile.kind ? profile.name : profile.user + '@' + profile.host + ':' + profile.port;
  $('rename').hidden = !!profile.kind;
  $('mode').textContent = modes[view.mode];
  $('connect').textContent = view.mode === 'disconnected' ? '连接' : '断开';
  $('handoff').disabled = !['manual', 'agent_ready'].includes(view.mode);
  $('handoff').textContent = view.mode === 'agent_ready' ? '复制接入命令' : '交给 Agent';
  $('release').disabled = !['arming', 'agent_ready', 'agent_running'].includes(view.mode);
}

function select(id) {
  activeId = id;
  $('tabs').replaceChildren();
  for (const [tabId, view] of tabs) {
    const selected = tabId === id;
    const button = document.createElement('button');
    button.textContent = view.profile.name + (view.number === 1 ? '' : ' (' + view.number + ')');
    button.title = button.textContent;
    button.setAttribute('aria-selected', String(selected));
    button.addEventListener('click', () => select(tabId));
    $('tabs').append(button);
    if (selected) button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    view.box.hidden = !selected;
  }
  notice('');
  renderToolbar();
  if (sidebar === 'activity') renderActivity();
  const view = tabs.get(id);
  if (view) {
    size(view);
    view.terminal.focus();
  }
}

function addRunEvent(runs, event) {
  let run = runs.get(event.executionId);
  if (!run) {
    run = { command: event.command || event.executionId, output: '', type: 'accepted' };
    runs.set(event.executionId, run);
  }
  if (event.type === 'output') {
    run.output = (run.output + event.text).slice(-16000);
  } else {
    run.type = event.type;
    run.exitCode = event.exitCode;
  }
  return run;
}

function drawRun(runs, id, run, parent) {
  let row = [...parent.children].find(item => item.dataset.run === id);
  if (!row) {
    row = document.createElement('details');
    row.className = 'run';
    row.dataset.run = id;
    row.open = runs.size < 6;
    const summary = document.createElement('summary');
    summary.textContent = run.command;
    const status = document.createElement('div');
    status.className = 'status';
    row.append(summary, status, document.createElement('pre'));
    parent.prepend(row);
  }
  row.children[1].textContent = (statuses[run.type] || run.type) + (run.exitCode === undefined ? '' : ' · exit ' + run.exitCode);
  row.children[2].textContent = run.output;
}

function renderActivity() {
  $('activity-title').textContent = 'Agent 执行记录';
  const body = $('activity-body');
  body.replaceChildren();
  const runs = tabs.get(activeId)?.runs;
  if (!runs?.size) {
    const text = document.createElement('p');
    text.className = 'muted';
    text.textContent = '当前标签页暂无 Agent 命令。';
    body.append(text);
    return;
  }
  for (const [id, run] of runs) drawRun(runs, id, run, body);
}

async function connect(view) {
  view.terminal.reset();
  await api.connect(view.id);
  size(view);
  if (view.id === activeId && tabs.has(view.id) && !$('auth-dialog').open) view.terminal.focus();
}

async function openProfile(profile) {
  const view = addTab(await api.openTab(profile.id));
  select(view.id);
  await connect(view);
}

function drawConnections(container, profiles) {
  container.replaceChildren();
  for (const profile of profiles.values()) {
    const row = document.createElement('div');
    row.className = 'connection-row';
    const entry = document.createElement('button');
    entry.className = 'connection-entry';
    entry.title = '双击新开标签页 · ' + profile.name;
    entry.dataset.session = profile.id;
    const name = document.createElement('span');
    name.textContent = profile.name;
    const detail = document.createElement('small');
    detail.textContent = profile.kind ? (profile.kind === 'wsl' ? 'WSL' : 'Linux') : profile.user + '@' + profile.host + (profile.remembered ? ' · 已记住' : '');
    entry.append(name, detail);
    entry.ondblclick = handle(() => openProfile(profile));
    entry.onclick = handle(event => {
      if (event.detail === 0) return openProfile(profile);
    });
    row.append(entry);
    if (!profile.kind) {
      const actions = document.createElement('div');
      actions.className = 'connection-actions';
      if (profile.remembered) {
        const forget = document.createElement('button');
        forget.textContent = '⌫';
        forget.title = '清除已记住的凭据';
        forget.setAttribute('aria-label', forget.title);
        forget.onclick = handle(async () => {
          if (!window.confirm('清除「' + profile.name + '」已记住的密码或私钥口令？')) return;
          updateSaved(await api.forget(profile.id));
        });
        actions.append(forget);
      }
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = '删除已保存的会话';
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = handle(async () => {
        if (!window.confirm('删除「' + profile.name + '」的配置和已记住的凭据，并关闭它的所有标签页？')) return;
        await api.remove(profile.id);
        saved.delete(profile.id);
        for (const view of tabs.values()) {
          if (view.profile.id === profile.id) discardTab(view.id);
        }
        drawConnections($('saved-sessions'), saved);
      });
      actions.append(remove);
      row.append(actions);
    }
    container.append(row);
  }
  if (!profiles.size) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = container.id === 'saved-sessions' ? '暂无已保存的 SSH 会话' : '未发现可用的 WSL 发行版';
    container.append(empty);
  }
}

function discardTab(id) {
  const view = tabs.get(id);
  if (!view) return;
  view.terminal.dispose();
  view.box.remove();
  tabs.delete(id);
  select(activeId === id ? tabs.keys().next().value : activeId);
}

function updateSaved(profile) {
  saved.set(profile.id, profile);
  for (const view of tabs.values()) {
    if (view.profile.id === profile.id) view.profile = profile;
  }
  drawConnections($('saved-sessions'), saved);
}

async function refreshLocal() {
  local.clear();
  for (const profile of await api.localProfiles()) local.set(profile.id, profile);
  $('local-title').textContent = [...local.values()].some(profile => profile.kind === 'local') ? '本地终端' : 'WSL 发行版';
  drawConnections($('local-sessions'), local);
}

function showAuth() {
  if (activePrompt || !prompts.size) return;
  const request = prompts.values().next().value;
  activePrompt = request.id;
  $('auth-title').textContent = request.labelForSession;
  $('auth-label').textContent = request.label;
  $('auth-retry').hidden = !request.retry;
  $('auth-value').type = request.kind === 'text' ? 'text' : 'password';
  $('auth-value').value = '';
  $('auth-remember').checked = false;
  $('remember-label').hidden = !request.secureStorage;
  $('auth-storage').hidden = !request.canRemember || request.secureStorage;
  $('auth-dialog').showModal();
  $('auth-value').focus();
}

function endAuth(id) {
  prompts.delete(id);
  if (id !== activePrompt) return;
  activePrompt = undefined;
  $('auth-value').value = '';
  $('auth-remember').checked = false;
  $('auth-dialog').close();
  showAuth();
}

api.events(({ tabId, type, value }) => {
  if (type === 'profile') { updateSaved(value); return; }
  if (type === 'auth') { prompts.set(value.id, value); showAuth(); return; }
  if (type === 'auth-end') { endAuth(value); return; }
  const view = tabs.get(tabId);
  if (!view) return;
  if (type === 'terminal') view.terminal.write(value);
  if (type === 'mode') {
    view.mode = value;
    if (tabId === activeId) renderToolbar();
  }
  if (type === 'notice' && tabId === activeId) notice(value);
  if (type === 'run') {
    const run = addRunEvent(view.runs, value);
    if (tabId === activeId && sidebar === 'activity') {
      $('activity-body').querySelector('.muted')?.remove();
      drawRun(view.runs, value.executionId, run, $('activity-body'));
    }
  }
});

for (const id of ['new', 'empty-new', 'sidebar-new']) $(id).onclick = () => $('new-dialog').showModal();
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => $(button.dataset.close).close();
$('pick-key').onclick = handle(async () => {
  const file = await api.key();
  if (file) $('new-form').elements.keyPath.value = file;
});
$('new-form').onsubmit = handle(async event => {
  event.preventDefault();
  const profile = await api.create(Object.fromEntries(new FormData(event.currentTarget)));
  updateSaved(profile);
  $('new-dialog').close();
  $('new-form').reset();
  await openProfile(profile);
});
$('connect').onclick = handle(async () => {
  const view = tabs.get(activeId);
  if (view.mode === 'disconnected') await connect(view);
  else await api.disconnect(activeId);
});
$('rename').onclick = () => {
  $('new-name').value = tabs.get(activeId).profile.name;
  $('rename-dialog').showModal();
};
$('rename-form').onsubmit = handle(async event => {
  event.preventDefault();
  updateSaved(await api.rename({ id: tabs.get(activeId).profile.id, name: $('new-name').value }));
  $('rename-dialog').close();
  select(activeId);
});
$('close').onclick = handle(async () => {
  const view = tabs.get(activeId);
  if (view.mode !== 'disconnected' && !window.confirm('关闭这个标签页并结束连接？')) return;
  const id = activeId;
  await api.closeTab(id);
  discardTab(id);
});
$('handoff').onclick = handle(async () => {
  const view = tabs.get(activeId);
  if (view.mode === 'manual' && view.terminal.buffer.active.type === 'alternate') {
    throw new Error('请先退出当前全屏程序，回到空闲 Bash 提示符。');
  }
  notice('');
  try {
    const seconds = await api.handoff(view.id);
    if (view.id === activeId) notice(seconds > 0
      ? '接入命令已复制，剩余有效期 ' + seconds + ' 秒。'
      : '原接入命令已复制，但已过期。请先收回控制，再交给 Agent 生成新命令。');
  } catch (error) {
    if (view.id === activeId) notice(error.message);
  }
});
$('release').onclick = handle(async () => {
  await api.release(activeId);
  notice('已撤销 Agent 权限。若会话无法恢复，请断开后重连。');
});
function showSidebar(panel) {
  sidebar = panel;
  historyRequest++;
  $('activity').hidden = !panel;
  $('layout').classList.toggle('has-activity', !!panel);
  $('activity-toggle').setAttribute('aria-expanded', String(panel === 'activity'));
  $('history').setAttribute('aria-expanded', String(panel === 'history'));
}

$('activity-close').onclick = () => showSidebar();
$('activity-toggle').onclick = () => {
  showSidebar(sidebar === 'activity' ? undefined : 'activity');
  if (sidebar === 'activity') renderActivity();
};
$('history').onclick = handle(async () => {
  if (sidebar === 'history') {
    showSidebar();
    return;
  }
  showSidebar('history');
  const request = historyRequest;
  $('activity-title').textContent = '本地历史';
  const body = $('activity-body');
  body.replaceChildren();
  const records = await api.logs();
  if (request !== historyRequest) return;
  for (const record of records) {
    const button = document.createElement('button');
    button.className = 'history-link';
    button.textContent = new Date(record.modified).toLocaleString() + ' · ' + record.filename;
    button.onclick = handle(async () => {
      const runs = new Map();
      const request = ++historyRequest;
      const history = await api.history(record.id);
      if (request !== historyRequest) return;
      for (const event of history.events) {
        if (event.executionId) addRunEvent(runs, event);
      }
      if (!history.active) {
        for (const run of runs.values()) {
          if (['accepted', 'running', 'interrupt_requested', 'truncated'].includes(run.type)) run.type = 'unknown';
        }
      }
      body.replaceChildren();
      const shown = new Set();
      for (const event of history.events) {
        if (event.executionId) {
          if (!shown.has(event.executionId)) {
            shown.add(event.executionId);
            drawRun(runs, event.executionId, runs.get(event.executionId), body);
          }
        } else {
          const row = document.createElement('pre');
          row.className = 'run';
          const detail = event.source === 'manual' ? '人工 · ' + event.command :
            [event.type, event.remotePath, event.remotePath && event.bytes + ' 字节',
              event.from && event.from + ' → ' + event.to, event.reason, event.expiresAt].filter(Boolean).join(' · ');
          row.textContent = new Date(event.time).toLocaleString() + ' · ' + detail;
          body.prepend(row);
        }
      }
    });
    body.append(button);
  }
  if (!body.children.length) body.textContent = '暂无已保存的执行历史。';
});
new ResizeObserver(() => size(tabs.get(activeId))).observe($('terminals'));
$('refresh-local').onclick = handle(refreshLocal);
$('auth-form').onsubmit = handle(async event => {
  event.preventDefault();
  const answer = { value: $('auth-value').value, remember: $('auth-remember').checked };
  $('auth-value').value = '';
  await api.auth({ id: activePrompt, answer });
});
$('cancel-auth').onclick = handle(() => api.auth({ id: activePrompt, answer: null }));
$('auth-dialog').oncancel = handle(async event => {
  event.preventDefault();
  await api.auth({ id: activePrompt, answer: null });
});
select();
api.profiles().then(profiles => {
  for (const profile of profiles) saved.set(profile.id, profile);
  drawConnections($('saved-sessions'), saved);
}).catch(error => notice(error.message));
refreshLocal().catch(error => notice(error.message));
