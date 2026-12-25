// SPDX-License-Identifier: GPL-3.0-only
// MineAgent: native browser modules; every application request is same-origin /api.

const $ = (id) => document.getElementById(id);
const state = {
  sessions: [], selectedId: null, snapshot: null, status: null, settings: null,
  source: null, selectionVersion: 0, streams: new Map(),
  drafts: new Map(), sending: new Set(), stopping: new Set(),
  changingMode: new Set(), modeRevision: 0,
  questionPending: new Set(), answeredQuestions: new Set(),
  approvalPending: new Set(), autoApprovePending: new Set(), decidedApprovals: new Set(),
  renderedQuestion: null, renderedApproval: null, autoApproveTools: false,
  creating: false, saving: false, modelBusy: false,
  renaming: false, listRequest: 0, listTimer: null, nearBottom: true, autoScroll: true,
  settingsVersion: 0, settingsLoading: false, renamingId: null,
  editingModelId: null, deletingModelId: null, newSessionModelId: null,
  newSessionLoading: false, newSessionLoaded: false, newSessionVersion: 0,
  editingPromptId: null, deletingPromptId: null, newSessionPromptId: '', promptBusy: false,
  portBusy: false,
};

const statusLabels = { idle: '准备就绪', running: '正在运行', waiting_user: '等待你的回答', error: '运行出错' };
const toolStatuses = { ok: '已完成', error: '执行出错', cancelled: '已取消', rejected: '已拒绝', unknown: '结果未知' };

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
}

function timeText(value, full = false) {
  if (!value) return '时间未知';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return full ? date.toLocaleString('zh-CN', { hour12: false }) : date.toLocaleTimeString('zh-CN', { hour12: false });
}

function timeNode(value, full = false) {
  const element = node('time', '', timeText(value, full));
  if (value && !Number.isNaN(new Date(value).getTime())) element.dateTime = value;
  element.title = timeText(value, true);
  return element;
}

function pretty(value) {
  if (typeof value === 'string') {
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
  }
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return String(value); }
}

function sessionPath(id = state.selectedId) {
  return `/api/sessions/${encodeURIComponent(id)}`;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function api(path, { method = 'GET', body, timeout = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(path, {
      method,
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
    });
    let data;
    try { data = await response.json(); } catch { throw new Error(`服务返回了无法读取的响应（HTTP ${response.status}）`); }
    if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `请求失败（HTTP ${response.status}）`);
    return data;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('请求超时，请检查服务连接后重试。');
    if (error instanceof TypeError) throw new Error('无法连接本地服务，请确认服务正在运行。');
    throw error;
  } finally { clearTimeout(timer); }
}

function notify(message, kind = '') {
  $('page-notice-text').textContent = message;
  $('page-notice').className = `notice ${kind}`;
  $('page-notice').hidden = false;
}

function settingsNotice(message, kind = '') {
  $('settings-notice').textContent = message;
  $('settings-notice').className = `notice ${kind}`;
  $('settings-notice').hidden = !message;
}

function readLastSession() {
  try { return localStorage.getItem('mineagent.lastSession'); } catch { return null; }
}

function rememberSession(id) {
  try { localStorage.setItem('mineagent.lastSession', id); } catch { /* Storage may be disabled. */ }
}

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function storedTheme() {
  try {
    const saved = localStorage.getItem('mineagent.theme');
    return saved === 'dark' || saved === 'light' ? saved : null;
  } catch { return null; }
}

function systemTheme() {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = theme;
  const button = $('theme-toggle');
  if (button) {
    button.textContent = dark ? '☀ 浅色模式' : '☾ 深色模式';
    const label = dark ? '切换浅色模式' : '切换深色模式';
    button.setAttribute('aria-label', label);
    button.title = label;
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#141414' : '#f6f6f6';
}

function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem('mineagent.theme', next); } catch { /* Storage may be disabled. */ }
}

function storedAutoScroll() {
  try { return localStorage.getItem('mineagent.autoScroll') !== 'off'; } catch { return true; }
}

function storedAutoApproveTools() {
  try { return localStorage.getItem('mineagent.autoApproveTools') === 'on'; } catch { return false; }
}

function applyAutoScroll() {
  const button = $('auto-scroll-toggle');
  if (!button) return;
  button.setAttribute('aria-pressed', String(state.autoScroll));
  button.textContent = state.autoScroll ? '✓ 自动滚动' : '自动滚动';
  button.title = state.autoScroll ? '已有新内容时自动滚动到底部' : '已关闭自动滚动';
}

function toggleAutoScroll() {
  state.autoScroll = !state.autoScroll;
  try { localStorage.setItem('mineagent.autoScroll', state.autoScroll ? 'on' : 'off'); } catch { /* Storage may be disabled. */ }
  applyAutoScroll();
  if (state.autoScroll) {
    state.nearBottom = true;
    $('scroll-bottom').hidden = true;
    scrollIfFollowing();
  }
}

function isMobileLayout() {
  return window.matchMedia('(max-width: 760px)').matches;
}

function sidebarIsOpen() {
  return isMobileLayout()
    ? document.body.classList.contains('sidebar-open')
    : !document.body.classList.contains('sidebar-collapsed');
}

function updateSidebarToggle() {
  const button = $('sidebar-toggle');
  if (!button) return;
  const open = sidebarIsOpen();
  button.setAttribute('aria-expanded', String(open));
  const label = open ? '折叠会话栏' : '展开会话栏';
  button.setAttribute('aria-label', label);
  button.title = label;
}

function setSidebar(open) {
  document.body.classList.toggle('sidebar-open', open);
  $('sidebar-backdrop').hidden = !open || !isMobileLayout();
  updateSidebarToggle();
}

function toggleSidebar() {
  if (isMobileLayout()) setSidebar(!document.body.classList.contains('sidebar-open'));
  else document.body.classList.toggle('sidebar-collapsed');
  updateSidebarToggle();
}

function setService(name, label, kind, detail = '') {
  $(`${name}-status`).textContent = label;
  $(`${name}-status`).title = detail;
  $(`${name}-dot`).className = `dot ${kind}`;
}

function modelConfigured() {
  if (state.snapshot) return state.snapshot.model?.ready === true;
  if (state.settings) return state.settings.models.some((model) => model.ready);
  return state.status?.modelConfigured === true;
}

function modelProblem(model) {
  if (!model || model.missing) return '模型不存在，请在设置中检查模型配置。';
  if (!model.hasApiKey) return '未配置 API Key';
  if (!model.ready) return '模型配置不完整';
  return '';
}

function renderModelAvailability() {
  const snapshot = state.snapshot;
  let message = '';
  if (snapshot && !snapshot.model?.ready) message = `当前会话模型${snapshot.model?.name ? `“${snapshot.model.name}”` : ''}不可用：${modelProblem(snapshot.model)}。请在设置中检查该模型。`;
  else if (snapshot?.imagePolicy && !snapshot.model?.supportsImages) message = '当前会话创建时启用了图片，但绑定模型现已关闭图片支持。请在设置中恢复该模型的图片能力；后端会校验发送请求。';
  else if (!snapshot && (state.settings || state.status) && !modelConfigured()) message = '尚无可用模型，请在设置里添加模型或配置 API Key。';
  $('configuration-text').textContent = message;
  $('configuration-notice').hidden = !message;
  updateComposer();
}

function renderServiceStatus() {
  const status = state.status;
  if (status) {
    setService('server', status.ok ? '本地服务已连接' : '本地服务异常', status.ok ? 'good' : 'bad');
    const mc = status.mc;
    setService('mc', mc?.ok ? 'Minecraft 已连接' : 'Minecraft 暂未连接', mc?.ok ? 'good' : 'warn', mc?.error || mc?.url || '');
  }
  const listener = status?.eventListener ?? state.snapshot?.eventListener;
  if (listener) {
    const label = !listener.enabled
      ? '事件投递已关闭'
      : listener.error
        ? '事件监听出错'
        : listener.listening
          ? `事件监听中 · ${listener.subscriptions ?? 0} 个订阅`
          : '无事件订阅';
    const kind = !listener.enabled ? '' : listener.error ? 'bad' : listener.listening ? 'good' : '';
    setService('event', label, kind, listener.error || listener.address || '');
    const parts = [label];
    if (listener.address) parts.push(`监听地址：${listener.address}`);
    else if (Array.isArray(listener.addresses) && listener.addresses.length > 0) {
      parts.push(`监听地址：${listener.addresses.join('、')}`);
    }
    if (listener.error) parts.push(`错误：${listener.error}`);
    $('settings-listener').textContent = parts.join('\n');
  }
  renderModelAvailability();
}

let statusPending = false;
async function refreshStatus() {
  if (statusPending) return;
  statusPending = true;
  try {
    state.status = await api('/api/status');
    renderServiceStatus();
  } catch (error) {
    setService('server', '本地服务连接失败', 'bad', errorMessage(error));
  } finally { statusPending = false; }
}

async function refreshSessions() {
  const request = ++state.listRequest;
  const { sessions } = await api('/api/sessions');
  if (request !== state.listRequest) return;
  state.sessions = Array.isArray(sessions) ? sessions : [];
  renderSessionList();
}

function scheduleListRefresh() {
  clearTimeout(state.listTimer);
  state.listTimer = setTimeout(() => refreshSessions().catch((error) => notify(errorMessage(error), 'error')), 650);
}

function renderSessionList() {
  const list = $('session-list');
  const fragment = document.createDocumentFragment();
  if (state.sessions.length === 0) fragment.append(node('p', 'muted', '还没有会话。从一个新想法开始吧。'));
  for (const session of state.sessions) {
    const active = session.id === state.selectedId;
    const item = node('div', `session-item${active ? ' active' : ''}`);
    const button = node('button', 'session-item-select');
    button.type = 'button';
    if (active) button.setAttribute('aria-current', 'page');
    const title = node('span', 'session-item-title', session.title || '新会话');
    button.title = session.title || '新会话';
    button.append(title, node('span', 'session-item-meta', timeText(session.updatedAt, true)));
    if (session.modelName) button.append(node('span', `session-item-model${session.modelReady === false ? ' unavailable' : ''}`, `${session.modelName}${session.modelReady === false ? ' · 不可用' : ''}`));
    button.addEventListener('click', () => { selectSession(session.id); setSidebar(false); });
    item.append(button);
    if (active) {
      const actions = node('div', 'session-item-actions');
      const rename = node('button', 'text-button session-action', '重命名');
      rename.type = 'button';
      rename.id = 'rename-session';
      rename.disabled = state.renaming || !state.snapshot;
      rename.addEventListener('click', openRename);
      const raw = node('a', 'text-button session-action', '打开原始 JSONL ↗');
      raw.id = 'raw-log';
      raw.target = '_blank';
      raw.rel = 'noopener noreferrer';
      raw.href = `${sessionPath(session.id)}/log`;
      raw.hidden = !state.snapshot;
      actions.append(rename, raw);
      item.append(actions);
    }
    fragment.append(item);
  }
  list.replaceChildren(fragment);
  $('new-session').disabled = state.creating;
  $('empty-new-session').disabled = state.creating;
  $('new-session').textContent = state.creating ? '正在创建…' : '＋ 新建会话';
}

function updateSummary(snapshot) {
  const summary = {
    id: snapshot.id, title: snapshot.title, createdAt: snapshot.createdAt,
    updatedAt: snapshot.updatedAt, entryCount: snapshot.entryCount ?? snapshot.entries.length,
    contextTokens: snapshot.contextTokens ?? null,
    imagePolicy: snapshot.imagePolicy, modelId: snapshot.model?.id,
    modelName: snapshot.model?.name, modelReady: snapshot.model?.ready,
    mcPort: snapshot.mcPort, eventPort: snapshot.eventPort, portReady: snapshot.portReady,
  };
  const index = state.sessions.findIndex((item) => item.id === snapshot.id);
  if (index === -1) state.sessions.unshift(summary);
  else state.sessions[index] = { ...state.sessions[index], ...summary };
  renderSessionList();
}

function applySnapshot(snapshot) {
  if (!snapshot || snapshot.id !== state.selectedId) return;
  state.snapshot = { ...snapshot, entries: Array.isArray(snapshot.entries) ? [...snapshot.entries] : [] };
  state.streams.clear();
  renderStreams();
  updateSummary(state.snapshot);
  renderCurrentSession();
}

async function selectSession(id, initialSnapshot) {
  if (id === state.selectedId && state.snapshot && !initialSnapshot) return;
  const version = ++state.selectionVersion;
  if (state.selectedId) state.drafts.set(state.selectedId, $('message-input').value);
  state.source?.close();
  state.source = null;
  state.selectedId = id;
  state.snapshot = null;
  state.streams.clear();
  state.renderedQuestion = null;
  state.renderedApproval = null;
  state.nearBottom = true;
  $('scroll-bottom').hidden = true;
  $('message-input').value = state.drafts.get(id) || '';
  resizeInput();
  const streamContainer = $('stream-messages');
  streamContainer.replaceChildren();
  $('messages').replaceChildren(streamContainer);
  $('question-panel').replaceChildren();
  $('question-panel').hidden = true;
  if ($('approval-panel')) {
    $('approval-panel').replaceChildren();
    $('approval-panel').hidden = true;
  }
  if ($('pending-inputs')) {
    $('pending-inputs').replaceChildren();
    $('pending-inputs').hidden = true;
  }
  $('empty-state').hidden = false;
  $('empty-description').textContent = '正在读取会话记录…';
  $('empty-new-session').hidden = true;
  $('session-title').textContent = state.sessions.find((session) => session.id === id)?.title || '正在读取会话…';
  $('session-model').textContent = '正在读取会话模型…';
  $('session-image-support').hidden = true;
  renderPortControls();
  const contextUsage = $('context-usage');
  if (contextUsage) { contextUsage.hidden = true; contextUsage.textContent = ''; }
  $('run-badge').textContent = '正在加载';
  $('run-badge').className = 'badge';
  $('activity-detail').hidden = true;
  $('connection-status').textContent = '正在连接';
  rememberSession(id);
  renderSessionList();
  updateComposer();
  try {
    const snapshot = initialSnapshot ?? (await api(sessionPath(id))).session;
    if (version !== state.selectionVersion || id !== state.selectedId) return;
    if (!snapshot || snapshot.id !== id) throw new Error('服务返回的会话不匹配，请刷新后重试。');
    applySnapshot(snapshot);
    connectEvents(id, version);
  } catch (error) {
    if (version !== state.selectionVersion) return;
    notify(errorMessage(error), 'error');
    $('connection-status').textContent = '读取失败，可重新选择会话重试';
    $('empty-description').textContent = '会话暂时无法读取，请检查本地服务后重试。';
    $('empty-new-session').hidden = false;
    $('run-badge').textContent = '读取失败';
  }
}

function connectEvents(id, version) {
  state.source?.close();
  let source;
  try { source = new EventSource(`${sessionPath(id)}/events`); }
  catch (error) { notify(`实时连接无法启动：${errorMessage(error)}`, 'error'); return; }
  state.source = source;
  const isCurrent = () => state.source === source && state.selectedId === id && state.selectionVersion === version;
  source.onopen = () => { if (isCurrent()) $('connection-status').textContent = '实时已连接'; };
  source.onerror = () => {
    if (!isCurrent()) return;
    $('connection-status').textContent = '连接中断，正在重连 · 任务继续运行';
    // EventSource reconnects automatically; a fresh snapshot replaces local state.
  };
  source.onmessage = ({ data }) => {
    if (!isCurrent()) return;
    let event;
    try { event = JSON.parse(data); }
    catch { notify('收到无法读取的实时事件，等待下一次同步。', 'error'); return; }
    try { handleEvent(event); }
    catch (error) { notify(`更新界面时出错：${errorMessage(error)}`, 'error'); }
  };
}

function handleEvent(event) {
  switch (event.type) {
    case 'snapshot':
      applySnapshot(event.session);
      break;
    case 'entry':
      addEntry(event.entry);
      break;
    case 'assistant_start':
      if (!event.streamId) break;
      state.streams.set(event.streamId, { text: '', reasoning: '', at: new Date().toISOString() });
      renderStreams();
      scrollIfFollowing();
      break;
    case 'assistant_delta':
    case 'assistant_reasoning': {
      if (!event.streamId || typeof event.text !== 'string') break;
      // A start can have been missed during transport reconnection.
      if (!state.streams.has(event.streamId)) state.streams.set(event.streamId, { text: '', reasoning: '', at: new Date().toISOString() });
      const stream = state.streams.get(event.streamId);
      stream[event.type === 'assistant_delta' ? 'text' : 'reasoning'] += event.text;
      updateStream(event.streamId, stream);
      scrollIfFollowing();
      break;
    }
    case 'assistant_abort':
      if (event.streamId) state.streams.delete(event.streamId);
      else state.streams.clear();
      renderStreams();
      if (event.message) notify(event.message, 'warning');
      break;
    case 'run':
      if (state.snapshot) {
        state.snapshot.status = event.status;
        state.snapshot.running = event.status === 'running' || event.status === 'waiting_user';
        state.snapshot.runMessage = event.message || '';
        renderSessionHeader();
        updateComposer();
      }
      if (event.status === 'error' && event.message) notify(event.message, 'error');
      if (event.status === 'idle' || event.status === 'error') scheduleListRefresh();
      break;
    case 'question':
      if (state.snapshot) { state.snapshot.question = event.question; renderQuestion(); updateComposer(); }
      break;
    case 'approval':
      if (state.snapshot) {
        state.snapshot.approval = event.approval ?? null;
        if (event.approval?.callId) state.decidedApprovals.delete(approvalKey(state.selectedId, event.approval.callId));
        renderApproval();
        renderSessionHeader();
        updateComposer();
        maybeAutoApprove();
      }
      break;
    case 'jobs':
      if (state.snapshot && Array.isArray(event.jobs)) {
        state.snapshot.jobs = event.jobs;
        renderSessionHeader();
        updateComposer();
      }
      break;
    case 'subscription':
      if (state.snapshot) {
        state.snapshot.subscription = event.subscription ?? null;
        renderSessionHeader();
      }
      break;
    case 'continuous_mode':
      if (state.snapshot) {
        state.modeRevision += 1;
        state.snapshot.continuousMode = event.continuousMode;
        updateComposer();
      }
      break;
    case 'ports':
      if (state.snapshot) {
        state.snapshot.mcPort = event.mcPort;
        state.snapshot.eventPort = event.eventPort;
        state.snapshot.portReady = event.portReady;
        updateSummary(state.snapshot);
        renderSessionHeader();
        updateComposer();
      }
      break;
    case 'error':
      notify(event.message || '会话发生错误。', 'error');
      break;
    default: break;
  }
}

function addEntry(entry) {
  if (!state.snapshot || !entry || typeof entry.type !== 'string') return;
  const entries = state.snapshot.entries;
  const duplicate = entries.some((item) => entry.seq !== undefined ? item.seq === entry.seq : entry.id && entry.id === item.id);
  if (duplicate) return;
  entries.push(entry);
  // seq is the persisted order, and also handles an HTTP response overtaking SSE.
  entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  state.snapshot.entryCount = entries.length;
  state.snapshot.updatedAt = entries.at(-1)?.at ?? state.snapshot.updatedAt;
  if (entry.type === 'session_renamed') state.snapshot.title = entry.title;
  if (entry.type === 'user_message' && !['running', 'waiting_user'].includes(state.snapshot.status)) {
    state.snapshot.status = 'running';
    state.snapshot.running = true;
  }
  if (entry.type === 'assistant_message') {
    if (Number.isInteger(entry.usage?.promptTokens) && entry.usage.promptTokens >= 0) {
      state.snapshot.contextTokens = entry.usage.promptTokens;
    }
    const streamId = entry.streamId && state.streams.has(entry.streamId)
      ? entry.streamId
      : (!entry.streamId && state.streams.size === 1 ? state.streams.keys().next().value : null);
    if (streamId) state.streams.delete(streamId);
    renderStreams();
  }
  updateSummary(state.snapshot);
  renderSessionHeader();
  updateComposer();
  renderChat();
  scheduleListRefresh();
}

async function createSession(event) {
  event?.preventDefault();
  if (state.creating) return;
  const model = state.settings?.models.find((item) => item.id === state.newSessionModelId);
  if (!model?.ready || state.newSessionLoading || !state.newSessionLoaded) {
    newSessionNotice('请选择一个已配置完整且可用的模型。', 'warning');
    return;
  }
  state.creating = true;
  renderSessionList();
  updateNewSessionButtons();
  try {
    const body = { modelId: model.id };
    if (state.settings.prompts.some((prompt) => prompt.id === state.newSessionPromptId)) body.promptId = state.newSessionPromptId;
    const mcPortText = $('new-session-mc-port').value.trim();
    const eventPortText = $('new-session-event-port').value.trim();
    if (mcPortText.length > 0) body.mcPort = Number(mcPortText);
    if (eventPortText.length > 0) body.eventPort = Number(eventPortText);
    const { session } = await api('/api/sessions', { method: 'POST', body });
    if (!session?.id) throw new Error('新建会话未返回有效的会话编号。');
    try { localStorage.setItem('mineagent.lastModel', model.id); } catch { /* Optional preference. */ }
    $('new-session-dialog').close();
    await selectSession(session.id, session);
    setSidebar(false);
    await refreshSessions();
    $('message-input').focus();
  } catch (error) {
    if ($('new-session-dialog').open) newSessionNotice(errorMessage(error), 'error');
    else notify(errorMessage(error), 'error');
  }
  finally { state.creating = false; renderSessionList(); updateNewSessionButtons(); }
}

function renderCurrentSession() {
  renderSessionHeader();
  renderChat();
  renderQuestion();
  renderApproval();
  renderServiceStatus();
  maybeAutoApprove();
}

function renderContextUsage() {
  const element = $('context-usage');
  if (!element) return;
  const tokens = state.snapshot?.contextTokens;
  if (!Number.isInteger(tokens) || tokens < 0) {
    element.hidden = true;
    element.textContent = '';
    return;
  }
  const k = tokens / 1_000;
  const rounded = k >= 100 ? Math.round(k) : Math.round(k * 10) / 10;
  element.hidden = false;
  element.textContent = `上下文 ${rounded}K`;
  element.title = `最近一次模型请求的上下文用量：${tokens.toLocaleString('zh-CN')} tokens`;
}

function renderSessionHeader() {
  const snapshot = state.snapshot;
  if (!snapshot) return;
  renderContextUsage();
  $('session-title').textContent = snapshot.title || '新会话';
  const model = snapshot.model;
  $('session-model').textContent = model ? `${model.name || model.model || '会话模型'}${model.ready ? '' : ' · 不可用'}` : '会话模型缺失';
  $('session-model').title = model ? `${model.model || ''} · ${model.ready ? '本会话固定使用此模型' : modelProblem(model)}` : '请打开设置检查模型';
  $('session-model').classList.toggle('unavailable', !model?.ready);
  const imageSupport = $('session-image-support');
  if (imageSupport) {
    const policy = snapshot.imagePolicy === true;
    const available = policy && model?.supportsImages === true;
    imageSupport.hidden = false;
    imageSupport.textContent = policy ? (available ? '支持图片' : '图片不可用') : '纯文本';
    imageSupport.className = `session-image-support${policy ? (available ? ' supported' : ' unavailable') : ''}`;
    imageSupport.title = policy
      ? (available ? '当前会话与模型支持图片' : '会话创建时启用了图片，但当前模型不支持图片')
      : '当前会话仅支持纯文本';
  }
  document.title = `${snapshot.title || '新会话'} · MineAgent`;
  $('run-badge').textContent = snapshot.status === 'waiting_user' && snapshot.approval
    ? '等待你的批准'
    : statusLabels[snapshot.status] || snapshot.status || '准备就绪';
  $('run-badge').className = `badge ${['running', 'waiting_user', 'error'].includes(snapshot.status) ? snapshot.status : ''}`;
  const allowTools = $('auto-allow-tools');
  if (allowTools) {
    const enabled = state.autoApproveTools === true;
    allowTools.hidden = false;
    allowTools.setAttribute('aria-pressed', String(enabled));
    allowTools.textContent = enabled ? '✓ 自动允许工具调用：开' : '自动允许工具调用：关';
    allowTools.className = `text-button${enabled ? ' active' : ''}`;
    allowTools.title = enabled
      ? '浏览器会自动批准所有待批准的工具调用（仅保存在本机浏览器）；点击改为逐次手动批准'
      : '浏览器不会自动批准工具调用；点击改为自动允许（仅保存在本机浏览器）';
  }
  const rawLog = $('raw-log');
  if (rawLog) {
    rawLog.href = `${sessionPath()}/log`;
    rawLog.hidden = false;
  }
  const renameButton = $('rename-session');
  if (renameButton) renameButton.disabled = state.renaming;
  const detail = [];
  if (snapshot.runMessage) detail.push(snapshot.runMessage);
  if (Array.isArray(snapshot.jobs) && snapshot.jobs.length) {
    detail.push(`后台任务：${snapshot.jobs.map((job) => `${job.name || job.id}（${timeText(job.startedAt)}）`).join('、')}`);
  }
  renderPortControls();
  const subscription = snapshot.subscription;
  if (subscription) {
    detail.push(`事件订阅 · ${subscription.mode || '监听'} · 收到 ${subscription.received ?? 0} / 已投递 ${subscription.delivered ?? 0} / 待处理 ${subscription.pending ?? 0} / 丢弃 ${subscription.dropped ?? 0}`);
    if (subscription.expires_at) detail.push(`到期 ${timeText(subscription.expires_at, true)}`);
  }
  $('activity-detail').textContent = detail.join('　·　');
  $('activity-detail').hidden = detail.length === 0;
  renderModelAvailability();
}

function portStateReady(snapshot) {
  return snapshot !== null && snapshot !== undefined && Number.isInteger(snapshot.eventPort);
}

function renderPortControls() {
  const snapshot = state.snapshot;
  const ports = $('session-ports');
  const release = $('release-port');
  const set = $('set-port');
  if (!ports || !release || !set) return;
  if (!snapshot) {
    ports.hidden = true;
    release.hidden = true;
    set.hidden = true;
    return;
  }
  const ready = portStateReady(snapshot);
  ports.hidden = false;
  ports.textContent = ready
    ? `MC 端口 ${snapshot.mcPort ?? '默认'} · 事件端口 ${snapshot.eventPort}`
    : `MC 端口 ${snapshot.mcPort ?? '默认'} · 事件端口未设置`;
  ports.classList.toggle('unavailable', !ready);
  ports.title = ready
    ? '当前会话访问 Minecraft HTTP 与接收游戏事件使用的端口'
    : '请先设置事件接收端口再继续会话';
  release.hidden = !ready;
  set.hidden = false;
  const busy = state.portBusy
    || snapshot.running === true
    || ['running', 'waiting_user'].includes(snapshot.status)
    || (Array.isArray(snapshot.jobs) && snapshot.jobs.length > 0)
    || snapshot.question !== null && snapshot.question !== undefined
    || snapshot.approval !== null && snapshot.approval !== undefined;
  release.disabled = busy;
  release.title = ready ? (busy ? '会话正在运行，先停止后再释放端口' : '释放当前会话的事件接收端口') : '';
  set.disabled = busy || Boolean(snapshot.subscription);
  set.title = snapshot.subscription ? '请先停止事件订阅，或释放端口后再设置' : busy ? '会话正在运行，先停止后再修改端口' : '';
  set.textContent = ready ? '更换端口' : '设置端口';
}

function portNotice(message, kind = '') {
  $('port-notice').textContent = message;
  $('port-notice').className = `notice ${kind}`;
  $('port-notice').hidden = !message;
}

function openPortDialog() {
  if (!state.snapshot || state.portBusy) return;
  $('port-title').textContent = portStateReady(state.snapshot) ? '更换事件接收端口' : '设置事件接收端口';
  $('port-input').value = Number.isInteger(state.snapshot.eventPort) ? String(state.snapshot.eventPort) : '';
  portNotice('');
  $('port-dialog').showModal();
  $('port-input').focus();
  $('port-input').select();
}

async function saveEventPort(event) {
  event.preventDefault();
  const id = state.selectedId;
  if (!id || state.portBusy) return;
  const raw = $('port-input').value.trim();
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    portNotice('事件端口必须是 1–65535 之间的整数。', 'warning');
    return;
  }
  state.portBusy = true;
  portNotice('');
  $('save-port').disabled = true;
  $('save-port').textContent = '正在保存…';
  renderPortControls();
  updateComposer();
  try {
    const { session } = await api(`${sessionPath(id)}/event-port`, { method: 'PUT', body: { eventPort: port } });
    if (id === state.selectedId) applySnapshot(session);
    $('port-dialog').close();
    await refreshSessions().catch(() => {});
    notify(`事件端口已设置为 ${port}，会话可以继续。`);
  } catch (error) { portNotice(errorMessage(error), 'error'); }
  finally {
    state.portBusy = false;
    $('save-port').disabled = false;
    $('save-port').textContent = '保存端口';
    renderPortControls();
    updateComposer();
  }
}

async function releaseEventPort() {
  const id = state.selectedId;
  const snapshot = state.snapshot;
  if (!id || !snapshot || state.portBusy || !portStateReady(snapshot)) return;
  const port = snapshot.eventPort;
  if (!window.confirm(`确定释放事件接收端口 ${port}？释放后其他会话可以使用它，本会话继续前必须先重新设置事件端口。`)) return;
  state.portBusy = true;
  renderPortControls();
  updateComposer();
  try {
    const { session } = await api(`${sessionPath(id)}/event-port`, { method: 'DELETE' });
    if (id === state.selectedId) applySnapshot(session);
    await refreshSessions().catch(() => {});
    notify(`已释放事件端口 ${port}。要继续这个会话，请先重新设置事件端口。`, 'warning');
  } catch (error) { notify(`释放端口失败：${errorMessage(error)}`, 'error'); }
  finally {
    state.portBusy = false;
    renderPortControls();
    updateComposer();
  }
}

function renderText(container, text) {
  // Intentionally small formatting surface: fenced code + plain text, never HTML.
  const value = typeof text === 'string' ? text : pretty(text);
  const pattern = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > offset) container.append(node('p', 'content-text', value.slice(offset, match.index)));
    const pre = node('pre', 'code-block');
    if (match[1].trim()) pre.append(node('span', 'code-language', match[1].trim()));
    pre.append(node('code', '', match[2]));
    container.append(pre);
    offset = match.index + match[0].length;
  }
  if (offset < value.length || value.length === 0) container.append(node('p', 'content-text', value.slice(offset)));
}

function renderContent(container, content) {
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content ?? '' }];
  for (const block of blocks) {
    if (block?.type === 'text') renderText(container, block.text ?? '');
    else if (block?.type === 'image' && typeof block.assetId === 'string') {
      const link = node('a');
      link.href = `${sessionPath()}/assets/${encodeURIComponent(block.assetId)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const image = node('img', 'asset-image');
      image.src = link.href;
      image.alt = '会话中的游戏截图，点击查看原图';
      image.loading = 'lazy';
      image.addEventListener('load', () => scrollIfFollowing());
      image.addEventListener('error', () => {
        link.replaceChildren(node('span', 'asset-error', '图片暂时无法加载，点击重试打开原图。'));
      }, { once: true });
      link.append(image);
      container.append(link);
      const size = [block.width && block.height ? `${block.width} × ${block.height}` : '', Number.isFinite(block.bytes) ? `${Math.ceil(block.bytes / 1024)} KB` : ''].filter(Boolean).join(' · ');
      if (size) container.append(node('p', 'asset-caption', size));
    } else if (block) {
      container.append(node('pre', '', pretty(block)));
    }
  }
}

function detailsBlock(label, value, open = false) {
  const details = node('details');
  details.open = open;
  details.append(node('summary', '', label), node('pre', '', pretty(value)));
  return details;
}

function messageShell(role, at, extraClass = '') {
  const article = node('article', `message ${role}${extraClass ? ` ${extraClass}` : ''}`);
  const body = node('div', 'message-body');
  const header = node('div', 'message-header');
  header.append(timeNode(at));
  const content = node('div', 'message-content');
  body.append(header, content);
  article.append(body);
  return { article, body, header, content };
}

function contextLabel(source = {}) {
  const kind = source.kind || '';
  if (/event|subscription/.test(kind) || source.subscriptionId) return '事件上下文';
  if (/job|async/.test(kind) || source.jobId) return '异步结果上下文';
  return '上下文消息';
}

function toolCard(call, result, callAt) {
  const card = node('details', 'tool-card');
  const header = node('summary', 'tool-header');
  const awaitingApproval = !result && call?.id && state.snapshot?.approval?.callId === call.id;
  const status = result ? result.status : 'pending';
  header.append(node('span', 'tool-name', call?.name || result?.name || '工具调用'));
  header.append(node('span', `tool-status ${['ok', 'error', 'cancelled', 'rejected', 'unknown', 'pending'].includes(status) ? status : ''}`, result ? toolStatuses[status] || status : awaitingApproval ? '等待批准' : '等待结果'));
  header.append(timeNode(callAt || result?.at));
  const body = node('div', 'tool-body');
  if (call) {
    const heading = node('div', 'tool-result-heading');
    heading.append(node('span', '', '调用参数'));
    body.append(heading, node('pre', '', pretty(call.arguments ?? {})));
  }
  if (result) {
    const heading = node('div', 'tool-result-heading');
    heading.append(node('span', '', result.status === 'error' ? '错误详情' : '执行结果'), timeNode(result.at));
    body.append(heading);
    renderContent(body, result.content);
    if (result.meta) {
      const metaHeading = node('div', 'tool-result-heading');
      metaHeading.append(node('span', '', '结果元数据'), timeNode(result.at));
      body.append(metaHeading, node('pre', '', pretty(result.meta)));
    }
  } else body.append(node('p', 'muted', '等待工具返回结果…'));
  card.append(header, body);
  return card;
}

function contextShell(entry) {
  const asyncContext = contextLabel(entry.source) === '异步结果上下文';
  const details = node('details', `message context context-collapsible${asyncContext ? ' context-async' : ''}`);
  const summary = node('summary', 'message-header');
  summary.append(timeNode(entry.at));
  if (entry.model) summary.append(node('span', 'message-model', entry.model));
  if (entry.source) {
    const label = [entry.source.kind, entry.source.tool, entry.source.jobId].filter(Boolean).join(' · ');
    if (label) summary.append(node('span', 'source-label', label));
  }
  const content = node('div', 'message-content');
  renderContent(content, entry.content);
  details.append(summary, content);
  return details;
}

function saveDisclosureState(container) {
  const open = new Set();
  for (const details of container.querySelectorAll('details[data-disclosure]')) {
    if (details.open) open.add(details.dataset.disclosure);
  }
  return open;
}

function labelDisclosures(container, prefix, open) {
  const disclosures = [...container.querySelectorAll('details')];
  if (container.tagName === 'DETAILS') disclosures.unshift(container);
  disclosures.forEach((details, index) => {
    const key = `${prefix}:${index}`;
    details.dataset.disclosure = key;
    if (open.has(key)) details.open = true;
  });
}

function pendingInputEntries() {
  const entries = state.snapshot?.entries || [];
  const resolved = new Set();
  for (const entry of entries) {
    if (typeof entry.pendingId === 'string') resolved.add(entry.pendingId);
    if (entry.type === 'pending_discarded' && Array.isArray(entry.pendingIds)) {
      for (const id of entry.pendingIds) if (typeof id === 'string') resolved.add(id);
    }
  }
  return entries.filter((entry) => (
    entry.type === 'pending_input'
    && typeof entry.id === 'string'
    && !resolved.has(entry.id)
  ));
}

function renderPendingInputs() {
  const container = $('pending-inputs');
  if (!container) return;
  const pending = pendingInputEntries();
  container.hidden = pending.length === 0;
  if (pending.length === 0) {
    container.replaceChildren();
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of pending) {
    const isUser = entry.kind === 'user';
    const row = node('div', `pending-input ${isUser ? 'pending-user' : 'pending-context'}`);
    const header = node('div', 'pending-input-header');
    header.append(node('span', 'pending-input-label', isUser ? '用户消息 · 待发送' : '上下文 · 待注入'));
    if (!isUser) {
      const label = [entry.source?.kind, entry.source?.tool, entry.source?.subscriptionId].filter(Boolean).join(' · ');
      if (label) header.append(node('span', 'source-label', label));
    }
    header.append(node('span', 'pending-input-timing', '当前步骤结束后处理'));
    row.append(header);
    const body = node('div', 'pending-input-content');
    renderContent(body, entry.content);
    row.append(body);
    fragment.append(row);
  }
  container.replaceChildren(fragment);
}

function renderChat() {
  if (!state.snapshot) return;
  const container = $('messages');
  const openDetails = saveDisclosureState(container);
  const streamContainer = $('stream-messages');
  streamContainer.remove();
  const entries = state.snapshot.entries;
  const results = new Map();
  const callIds = new Set();
  for (const entry of entries) {
    if (entry.type === 'tool_result') results.set(entry.callId, entry);
    for (const call of entry.tool_calls || []) callIds.add(call.id);
  }
  const fragment = document.createDocumentFragment();
  let visibleEntries = 0;
  for (const entry of entries) {
    if ([
      'session_renamed',
      'session_event_port',
      'run_started',
      'run_finished',
      'assistant_started',
      'assistant_finished',
      'pending_input',
      'pending_discarded',
    ].includes(entry.type)) continue;
    let element;
    if (['user_message', 'assistant_message', 'context_message'].includes(entry.type)) {
      const role = entry.type === 'user_message' ? 'user' : entry.type === 'context_message' ? 'context' : 'assistant';
      if (role === 'context') {
        element = contextShell(entry);
      } else {
        const shell = messageShell(role, entry.at);
        if (entry.model) shell.header.append(node('span', 'message-model', entry.model));
        if (entry.reasoning) {
          const reasoning = node('details', 'reasoning');
          reasoning.append(node('summary', '', '思考过程'));
          const text = node('div');
          renderText(text, entry.reasoning);
          reasoning.append(text);
          shell.content.append(reasoning);
        }
        renderContent(shell.content, entry.content);
        for (const call of entry.tool_calls || []) shell.content.append(toolCard(call, results.get(call.id), entry.at));
        element = shell.article;
      }
    } else if (entry.type === 'tool_result') {
      if (callIds.has(entry.callId)) continue;
      element = toolCard(null, entry);
    } else if (entry.type === 'run_event') {
      element = node('div', 'run-event');
      element.append(timeNode(entry.at), document.createTextNode(entry.message || entry.event || '运行状态更新'));
    } else if (entry.type === 'log') {
      element = node('details', 'runtime-log');
      const summary = node('summary');
      summary.append(document.createTextNode(`运行日志 · ${entry.source || 'Agent'} · ${entry.level || '信息'} · `), timeNode(entry.at));
      element.append(summary, node('pre', '', entry.text ?? ''));
    } else {
      element = detailsBlock(`记录 · ${entry.type} · ${timeText(entry.at)}`, entry);
    }
    if (element) {
      labelDisclosures(element, String(entry.seq ?? entry.id ?? visibleEntries), openDetails);
      fragment.append(element);
      visibleEntries += 1;
    }
  }
  // 流式气泡始终在已提交记录末尾；用户消息和上下文只在步骤边界按 seq 写入主记录。
  fragment.append(streamContainer);
  const scrollTop = $('chat-scroll').scrollTop;
  container.replaceChildren(fragment);
  renderPendingInputs();
  $('empty-state').hidden = visibleEntries > 0 || state.streams.size > 0;
  $('empty-description').textContent = '会话已准备就绪。说说你想在 Minecraft 中完成什么。';
  $('empty-new-session').hidden = true;
  if (!state.autoScroll || !state.nearBottom) $('chat-scroll').scrollTop = scrollTop;
  scrollIfFollowing();
}

const streamElements = new Map();
function renderStreams() {
  streamElements.clear();
  $('stream-messages').replaceChildren();
  for (const [id, stream] of state.streams) updateStream(id, stream);
  if (state.streams.size) $('empty-state').hidden = true;
}

function updateStream(id, stream) {
  let parts = streamElements.get(id);
  if (!parts) {
    const shell = messageShell('assistant', stream.at);
    shell.header.append(node('span', 'message-model', '正在生成'));
    const reasoning = node('details', 'reasoning');
    reasoning.append(node('summary', '', '思考过程'));
    const reasoningText = node('p', 'content-text');
    reasoning.append(reasoningText);
    const text = node('span');
    const paragraph = node('p', 'content-text');
    const cursor = node('span', 'stream-cursor');
    cursor.setAttribute('aria-hidden', 'true');
    paragraph.append(text, cursor);
    shell.content.append(reasoning, paragraph);
    parts = { article: shell.article, reasoning, reasoningText, text };
    streamElements.set(id, parts);
    $('stream-messages').append(shell.article);
  }
  parts.reasoning.hidden = !stream.reasoning;
  parts.reasoningText.textContent = stream.reasoning;
  parts.text.textContent = stream.text;
  $('empty-state').hidden = true;
}

function scrollIfFollowing() {
  if (!state.autoScroll) return;
  requestAnimationFrame(() => {
    if (state.autoScroll) $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
  });
}

function updateScrollPosition() {
  const element = $('chat-scroll');
  state.nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 100;
  $('scroll-bottom').hidden = state.autoScroll || state.nearBottom;
}

function updateComposer() {
  const loaded = Boolean(state.snapshot);
  const portReady = portStateReady(state.snapshot);
  const configured = modelConfigured();
  const sending = state.sending.has(state.selectedId);
  const running = loaded && (state.snapshot.running || ['running', 'waiting_user'].includes(state.snapshot.status));
  $('message-input').disabled = !loaded || !portReady || state.portBusy;
  $('send-message').disabled = !loaded || !portReady || state.portBusy || !configured || sending || !$('message-input').value.trim();
  $('send-message').textContent = sending ? '发送中…' : running ? '插入发送 ↑' : '发送 ↑';
  const continuous = $('continuous-mode');
  const enabled = state.snapshot?.continuousMode === true;
  continuous.hidden = !loaded;
  continuous.disabled = (!enabled && !portReady) || state.changingMode.has(state.selectedId) || state.stopping.has(state.selectedId);
  continuous.setAttribute('aria-pressed', String(enabled));
  continuous.textContent = enabled ? '✓ 持续模式：开' : '持续模式：关';
  continuous.classList.toggle('active', enabled);
  $('stop-run').hidden = !loaded || !(
    running
    || enabled
    || state.snapshot?.jobs?.length
    || state.snapshot?.question
    || state.snapshot?.approval
    || state.snapshot?.subscription
  );
  $('stop-run').disabled = state.stopping.has(state.selectedId);
  $('stop-run').textContent = state.stopping.has(state.selectedId) ? '正在停止…' : '■ 停止';
  $('composer-hint').textContent = !loaded ? '选择或新建会话开始' : !portReady ? '请先设置这个会话的事件接收端口再继续' : !configured ? '请先在设置中配置模型' : running ? '任务进行中，新消息将在当前步骤结束后插入' : 'Enter 发送 · Shift + Enter 换行';
}

function resizeInput() {
  const input = $('message-input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

async function sendMessage(event) {
  event?.preventDefault();
  const id = state.selectedId;
  const text = $('message-input').value.trim();
  if (!id || !state.snapshot || !text || state.sending.has(id)) return;
  if (!portStateReady(state.snapshot)) { notify('这个会话还没有设置事件接收端口，请先设置端口再继续。', 'warning'); openPortDialog(); return; }
  if (!modelConfigured()) { notify(`当前会话模型不可用：${modelProblem(state.snapshot.model)}`, 'warning'); openSettings(); return; }
  const originalValue = $('message-input').value;
  const queued = state.snapshot.running || ['running', 'waiting_user'].includes(state.snapshot.status);
  state.sending.add(id);
  updateComposer();
  try {
    const { entry } = await api(`${sessionPath(id)}/messages`, { method: 'POST', body: { text } });
    if (id === state.selectedId) {
      addEntry(entry);
      if ($('message-input').value === originalValue) { $('message-input').value = ''; resizeInput(); }
      state.drafts.set(id, $('message-input').value);
      if (queued) notify('消息已记录，将在当前步骤结束后按顺序处理。');
      $('message-input').focus();
    } else if (state.drafts.get(id) === originalValue) state.drafts.set(id, '');
    scheduleListRefresh();
  } catch (error) { notify(`消息未能发送：${errorMessage(error)}`, 'error'); }
  finally { state.sending.delete(id); updateComposer(); }
}

async function toggleContinuousMode() {
  const id = state.selectedId;
  const snapshot = state.snapshot;
  if (!id || !snapshot || state.changingMode.has(id)) return;
  const enabled = !snapshot.continuousMode;
  const revision = state.modeRevision;
  state.changingMode.add(id);
  updateComposer();
  try {
    const result = await api(`${sessionPath(id)}/continuous-mode`, { method: 'PUT', body: { enabled } });
    // 请求期间可能已收到更新的 Agent 切换或停止事件。
    if (state.snapshot === snapshot && revision === state.modeRevision) snapshot.continuousMode = result.continuousMode;
  } catch (error) {
    notify(`持续模式切换失败：${errorMessage(error)}`, 'error');
  } finally {
    state.changingMode.delete(id);
    updateComposer();
  }
}

async function stopRun() {
  const id = state.selectedId;
  if (!id || state.stopping.has(id)) return;
  state.stopping.add(id);
  updateComposer();
  try {
    const { stopped } = await api(`${sessionPath(id)}/stop`, { method: 'POST' });
    if (id === state.selectedId) {
      notify(stopped ? '已请求停止当前会话的活动，记录会继续保留。' : '当前会话没有可停止的活动。');
      const version = state.selectionVersion;
      const { session } = await api(sessionPath(id));
      if (version === state.selectionVersion && id === state.selectedId) applySnapshot(session);
    }
  } catch (error) { notify(`停止失败：${errorMessage(error)}`, 'error'); }
  finally { state.stopping.delete(id); updateComposer(); }
}

function approvalKey(id, callId) { return `${id}:${callId}`; }

function toggleAutoAllowTools() {
  if (!state.snapshot) return;
  state.autoApproveTools = !state.autoApproveTools;
  try {
    localStorage.setItem('mineagent.autoApproveTools', state.autoApproveTools ? 'on' : 'off');
  } catch { /* Storage may be disabled. */ }
  renderSessionHeader();
  updateComposer();
  if (state.autoApproveTools) {
    notify('已在本机浏览器开启自动允许工具调用：所有会话都会自动批准工具调用。');
    maybeAutoApprove();
  } else {
    notify('已关闭自动允许工具调用：之后工具调用需要手动批准。');
  }
}

function maybeAutoApprove() {
  const approval = state.snapshot?.approval;
  const id = state.selectedId;
  if (!state.autoApproveTools || !id || !approval) return;
  const key = approvalKey(id, approval.callId);
  if (state.decidedApprovals.has(key) || state.approvalPending.has(key) || state.autoApprovePending.has(key)) return;
  state.autoApprovePending.add(key);
  if (state.renderedApproval === key) updateApprovalButtons(key);
  (async () => {
    try {
      await api(`${sessionPath(id)}/approvals/${encodeURIComponent(approval.callId)}/approve`, { method: 'POST', body: {} });
      state.decidedApprovals.add(key);
      if (id === state.selectedId && state.snapshot?.approval?.callId === approval.callId) {
        state.snapshot.approval = null;
        renderApproval();
        renderSessionHeader();
        updateComposer();
      }
      notify('已自动批准工具调用。');
    } catch (error) {
      if (id === state.selectedId) {
        const errorElement = $('approval-panel').querySelector('.error-text');
        if (errorElement) {
          errorElement.textContent = `自动批准失败：${errorMessage(error)}`;
          errorElement.hidden = false;
        }
        notify(`自动批准工具调用失败：${errorMessage(error)}`, 'error');
      }
    } finally {
      state.autoApprovePending.delete(key);
      if (state.renderedApproval === key) updateApprovalButtons(key);
    }
  })();
}

function renderApproval() {
  const approval = state.snapshot?.approval;
  const panel = $('approval-panel');
  if (!panel) return;
  const key = approval ? approvalKey(state.selectedId, approval.callId) : null;
  if (!approval || state.decidedApprovals.has(key)) {
    panel.hidden = true;
    panel.replaceChildren();
    state.renderedApproval = null;
    return;
  }
  if (state.renderedApproval === key) {
    panel.hidden = false;
    updateApprovalButtons(key);
    return;
  }
  state.renderedApproval = key;
  const id = state.selectedId;
  const form = node('form', 'question-form approval-form');
  form.append(
    node('h2', 'question-title', '模型请求调用工具，需要你的批准'),
    node('p', 'question-intro', '批准后才会执行这次工具调用。拒绝后不会执行，模型会收到拒绝结果并可继续说明或改选其他操作。'),
  );
  const card = node('div', 'question-fieldset approval-details');
  card.append(node('div', 'approval-tool-name', approval.name || '未命名工具'));
  card.append(node('p', 'muted', '调用参数'));
  card.append(node('pre', 'approval-arguments', pretty(approval.arguments ?? {})));
  form.append(card);
  const error = node('p', 'error-text');
  error.setAttribute('role', 'status');
  error.hidden = true;
  const actions = node('div', 'question-actions');
  actions.append(node('span', 'muted', `请求时间 ${timeText(approval.createdAt)}`));
  const reject = node('button', 'button stop', '拒绝');
  reject.type = 'button';
  const approve = node('button', 'button primary', '批准并执行');
  approve.type = 'submit';
  actions.append(reject, approve);
  form.append(error, actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitApproval(id, approval.callId, 'approve', error);
  });
  reject.addEventListener('click', () => submitApproval(id, approval.callId, 'reject', error));
  panel.replaceChildren(form);
  panel.hidden = false;
  updateApprovalButtons(key);
}

function updateApprovalButtons(key) {
  const panel = $('approval-panel');
  if (!panel) return;
  const autoPending = state.autoApprovePending.has(key);
  const pending = state.approvalPending.has(key) || autoPending;
  for (const control of panel.querySelectorAll('button,input,textarea')) control.disabled = pending;
  const approve = panel.querySelector('button[type="submit"]');
  if (approve) approve.textContent = pending
    ? (autoPending ? '正在自动批准…' : '正在提交…')
    : '批准并执行';
}

async function submitApproval(id, callId, action, errorElement) {
  const key = approvalKey(id, callId);
  if (state.approvalPending.has(key) || state.decidedApprovals.has(key)) return;
  state.approvalPending.add(key);
  errorElement.hidden = true;
  if (state.renderedApproval === key) updateApprovalButtons(key);
  try {
    await api(`${sessionPath(id)}/approvals/${encodeURIComponent(callId)}/${action}`, { method: 'POST', body: {} });
    state.decidedApprovals.add(key);
    if (id === state.selectedId && state.snapshot?.approval?.callId === callId) {
      state.snapshot.approval = null;
      renderApproval();
      renderSessionHeader();
      updateComposer();
    }
    notify(action === 'approve' ? '已批准，工具调用将执行。' : '已拒绝该工具调用，它不会执行。');
  } catch (error) {
    errorElement.textContent = errorMessage(error);
    errorElement.hidden = false;
    if (id !== state.selectedId) notify(`提交工具调用批准失败：${errorMessage(error)}`, 'error');
  } finally {
    state.approvalPending.delete(key);
    if (state.renderedApproval === key) updateApprovalButtons(key);
  }
}

function questionKey(id, callId) { return `${id}:${callId}`; }

function renderQuestion() {
  const question = state.snapshot?.question;
  const panel = $('question-panel');
  const key = question ? questionKey(state.selectedId, question.callId) : null;
  if (!question || state.answeredQuestions.has(key)) {
    panel.hidden = true;
    panel.replaceChildren();
    state.renderedQuestion = null;
    return;
  }
  // Keep input and selections intact as entries/run state arrive or SSE reconnects.
  if (state.renderedQuestion === key) { panel.hidden = false; updateQuestionButtons(key); return; }
  state.renderedQuestion = key;
  const id = state.selectedId;
  const form = node('form', 'question-form');
  form.append(node('h2', 'question-title', '助手需要你的回答'), node('p', 'question-intro', '逐题选择或补充说明；不选择且不填写表示跳过该题，不代表同意。'));
  const fields = [];
  for (const [index, item] of (question.questions || []).entries()) {
    const fieldset = node('fieldset', 'question-fieldset');
    const legend = node('legend');
    if (item.header) legend.append(node('span', 'question-header', item.header));
    legend.append(document.createTextNode(item.question || '问题'));
    fieldset.append(legend);
    const choices = [];
    for (const [optionIndex, option] of (item.options || []).entries()) {
      const label = node('label', 'question-option');
      const input = node('input');
      input.type = item.multi_select ? 'checkbox' : 'radio';
      input.name = `question-${index}`;
      input.value = String(optionIndex);
      const text = node('span', '', option.label);
      if (option.description) text.append(node('small', '', option.description));
      label.append(input, text);
      fieldset.append(label);
      choices.push({ input, label: option.label });
    }
    const customLabel = node('label', 'sr-only', `第 ${index + 1} 题的自定义回答`);
    const custom = node('textarea', 'question-custom');
    custom.id = `question-custom-${index}`;
    customLabel.htmlFor = custom.id;
    custom.rows = 1;
    custom.maxLength = 4000;
    custom.placeholder = '补充你的回答（选填）';
    const skip = node('button', 'text-button question-skip', '跳过此题 / 取消选择');
    skip.type = 'button';
    skip.addEventListener('click', () => { for (const choice of choices) choice.input.checked = false; custom.value = ''; });
    fieldset.append(customLabel, custom, skip);
    form.append(fieldset);
    fields.push({ id: item.id, choices, custom });
  }
  const error = node('p', 'error-text');
  error.setAttribute('role', 'status');
  error.hidden = true;
  const actions = node('div', 'question-actions');
  actions.append(node('span', 'muted', `提问时间 ${timeText(question.createdAt)}`));
  const cancel = node('button', 'button', '取消整次提问');
  cancel.type = 'button';
  const submit = node('button', 'button primary', '提交回答');
  submit.type = 'submit';
  actions.append(cancel, submit);
  form.append(error, actions);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const answers = fields.map((field) => ({
      id: field.id,
      selected: field.choices.filter((choice) => choice.input.checked).map((choice) => choice.label),
      ...(field.custom.value.trim() ? { custom: field.custom.value.trim() } : {}),
    }));
    submitQuestion(id, question.callId, 'answer', { answers }, error);
  });
  cancel.addEventListener('click', () => submitQuestion(id, question.callId, 'cancel', undefined, error));
  panel.replaceChildren(form);
  panel.hidden = false;
  updateQuestionButtons(key);
}

function updateQuestionButtons(key) {
  const pending = state.questionPending.has(key);
  for (const control of $('question-panel').querySelectorAll('button,input,textarea')) control.disabled = pending;
  const button = $('question-panel').querySelector('button[type="submit"]');
  if (button) button.textContent = pending ? '正在提交…' : '提交回答';
}

async function submitQuestion(id, callId, action, body, errorElement) {
  const key = questionKey(id, callId);
  if (state.questionPending.has(key) || state.answeredQuestions.has(key)) return;
  state.questionPending.add(key);
  errorElement.hidden = true;
  if (state.renderedQuestion === key) updateQuestionButtons(key);
  try {
    await api(`${sessionPath(id)}/questions/${encodeURIComponent(callId)}/${action}`, { method: 'POST', body });
    state.answeredQuestions.add(key);
    if (id === state.selectedId && state.snapshot?.question?.callId === callId) {
      state.snapshot.question = null;
      renderQuestion();
      updateComposer();
    }
    notify(action === 'answer' ? '回答已提交。未作答的问题已按跳过处理。' : '已取消整次提问。');
  } catch (error) {
    // Keep all fields and pending question visible on validation/network failure.
    errorElement.textContent = errorMessage(error);
    errorElement.hidden = false;
    if (id !== state.selectedId) notify(`提交回答失败：${errorMessage(error)}`, 'error');
  } finally {
    state.questionPending.delete(key);
    if (state.renderedQuestion === key) updateQuestionButtons(key);
  }
}

function populateSettings(settings) {
  const defaultPrompt = settings.defaultPrompt
    && typeof settings.defaultPrompt.content === 'string'
    ? {
      name: typeof settings.defaultPrompt.name === 'string' && settings.defaultPrompt.name.length > 0
        ? settings.defaultPrompt.name
        : '默认 prompt',
      content: settings.defaultPrompt.content,
    }
    : null;
  state.settings = {
    ...settings,
    models: Array.isArray(settings.models) ? settings.models : [],
    prompts: Array.isArray(settings.prompts) ? settings.prompts : [],
    defaultPrompt,
  };
  $('setting-events').checked = Boolean(settings.eventDeliveryEnabled);
  renderModels();
  renderPrompts();
  if ($('new-session-dialog').open && !state.newSessionLoading) renderNewSessionModels();
  renderServiceStatus();
}

function updateSettingsButtons() {
  const busy = state.settingsLoading || state.saving || state.modelBusy || state.promptBusy;
  $('save-settings').disabled = busy;
  $('save-settings').textContent = state.saving ? '正在保存…' : '保存事件开关';
  $('setting-events').disabled = busy;
  $('add-model').disabled = busy;
  $('save-model').disabled = busy;
  $('cancel-model-edit').disabled = state.modelBusy;
  for (const control of $('model-form').querySelectorAll('input')) control.disabled = busy;
  $('setting-api-key').disabled = busy || $('setting-clear-key').checked;
  for (const button of $('model-list').querySelectorAll('button')) button.disabled = busy;
  $('confirm-delete-model').disabled = busy;
  $('cancel-delete-model').disabled = state.modelBusy;
  $('close-delete-model').disabled = state.modelBusy;
  $('add-prompt').disabled = busy;
  $('save-prompt').disabled = busy;
  $('cancel-prompt-edit').disabled = state.promptBusy;
  for (const control of $('prompt-form').querySelectorAll('input,textarea')) control.disabled = busy;
  for (const button of $('prompt-list').querySelectorAll('button')) button.disabled = busy;
  $('confirm-delete-prompt').disabled = busy;
  $('cancel-delete-prompt').disabled = state.promptBusy;
  $('close-delete-prompt').disabled = state.promptBusy;
}

async function openSettings() {
  if (!$('settings-dialog').open) $('settings-dialog').showModal();
  if (state.settingsLoading || state.saving || state.modelBusy || state.promptBusy) return;
  settingsNotice('正在读取设置…');
  const version = ++state.settingsVersion;
  state.settingsLoading = true;
  updateSettingsButtons();
  try {
    const { settings } = await api('/api/settings');
    if (version !== state.settingsVersion) return;
    populateSettings(settings);
    settingsNotice('');
    refreshStatus();
  } catch (error) { settingsNotice(errorMessage(error), 'error'); }
  finally { state.settingsLoading = false; updateSettingsButtons(); }
}

async function saveSettings(event) {
  event.preventDefault();
  if (state.saving || state.modelBusy || state.settingsLoading || state.promptBusy) return;
  const eventDeliveryEnabled = $('setting-events').checked;
  state.saving = true;
  settingsNotice('');
  updateSettingsButtons();
  try {
    const { settings } = await api('/api/settings', { method: 'PUT', body: { eventDeliveryEnabled } });
    populateSettings(settings);
    settingsNotice(eventDeliveryEnabled ? '已启用事件投递；如需接收事件，请让助手订阅。' : '已关闭事件投递，现有事件订阅已结束。');
    await refreshModelDependents();
  } catch (error) { settingsNotice(errorMessage(error), 'error'); }
  finally { state.saving = false; updateSettingsButtons(); }
}

function renderModels() {
  const fragment = document.createDocumentFragment();
  const models = state.settings?.models || [];
  if (!models.length) fragment.append(node('p', 'muted', '还没有模型。点击“添加模型”，配置接口与 API Key 后即可开始会话。'));
  for (const model of models) {
    const card = node('section', 'model-card');
    const heading = node('div', 'model-card-heading');
    heading.append(node('strong', '', model.name || model.model), node('span', `badge ${model.ready ? 'running' : 'waiting_user'}`, model.ready ? '可用' : modelProblem(model)));
    const address = node('p', 'model-address', model.baseUrl || '未配置接口地址');
    address.title = model.baseUrl || '';
    card.append(heading, node('p', 'model-actual-name', model.model || '未配置实际模型名'), address,
      node('p', 'model-capabilities', `API Key：${model.hasApiKey ? '已配置' : '未配置 Key'}　·　${model.supportsImages ? '支持图片' : '纯文本'}　·　推理强度：${model.reasoningEffort || '提供方默认'}`));
    const actions = node('div', 'model-actions');
    for (const [label, action] of [['测试', () => testModel(model.id)], ['编辑', () => editModel(model.id)], ['删除', () => openDeleteModel(model.id)]]) {
      const button = node('button', 'button subtle', label);
      button.type = 'button';
      button.addEventListener('click', action);
      actions.append(button);
    }
    card.append(actions);
    fragment.append(card);
  }
  $('model-list').replaceChildren(fragment);
  updateSettingsButtons();
}

function modelFormNotice(message, kind = '') {
  $('model-form-notice').textContent = message;
  $('model-form-notice').className = `notice ${kind}`;
  $('model-form-notice').hidden = !message;
}

function editModel(id = null) {
  if (state.modelBusy || state.saving || state.settingsLoading || state.promptBusy) return;
  const model = id ? state.settings?.models.find((item) => item.id === id) : null;
  if (id && !model) return;
  state.editingModelId = id;
  $('model-editor-title').textContent = model ? '编辑模型' : '添加模型';
  $('save-model').textContent = model ? '保存模型' : '添加模型';
  $('model-edit-help').textContent = model ? '修改接口地址、实际模型名、推理强度、API Key 或图片能力，会立即影响所有使用此模型的会话。会话绑定的模型不会切换。' : '每个模型单独保存接口、推理强度与密钥。没有 API Key 时可先保存，之后补充配置。';
  $('setting-name').value = model?.name || '';
  $('setting-base-url').value = model?.baseUrl || '';
  $('setting-model').value = model?.model || '';
  $('setting-reasoning-effort').value = model?.reasoningEffort || '';
  $('setting-api-key').value = '';
  $('setting-api-key').placeholder = model ? '留空保留现有 Key' : '输入 API Key（可稍后配置）';
  $('key-state').textContent = model?.hasApiKey ? '已配置' : '未配置';
  $('setting-images').checked = Boolean(model?.supportsImages);
  $('setting-clear-key').checked = false;
  $('clear-key-row').hidden = !model;
  modelFormNotice('');
  $('model-form').hidden = false;
  updateSettingsButtons();
  $('setting-name').focus();
}

function cancelModelEdit() {
  if (state.modelBusy) return;
  state.editingModelId = null;
  $('setting-api-key').value = '';
  $('model-form').hidden = true;
}

async function refreshModelDependents() {
  const id = state.selectedId;
  const version = state.selectionVersion;
  await Promise.all([
    api('/api/settings').then(({ settings }) => populateSettings(settings)),
    refreshSessions(), refreshStatus(),
    id ? api(sessionPath(id)).then(({ session }) => {
      if (id === state.selectedId && version === state.selectionVersion) applySnapshot(session);
    }) : Promise.resolve(),
  ]);
}

async function saveModel(event) {
  event.preventDefault();
  if (state.modelBusy || state.saving || state.settingsLoading || state.promptBusy) return;
  const id = state.editingModelId;
  const body = {
    name: $('setting-name').value.trim(),
    baseUrl: $('setting-base-url').value.trim(),
    model: $('setting-model').value.trim(),
    reasoningEffort: $('setting-reasoning-effort').value.trim(),
    supportsImages: $('setting-images').checked,
  };
  if (id && $('setting-clear-key').checked) body.apiKey = '';
  else if ($('setting-api-key').value.trim()) body.apiKey = $('setting-api-key').value.trim();
  state.modelBusy = true;
  modelFormNotice('');
  updateSettingsButtons();
  try {
    const { settings } = await api(id ? `/api/models/${encodeURIComponent(id)}` : '/api/models', { method: id ? 'PATCH' : 'POST', body });
    populateSettings(settings);
    $('setting-api-key').value = '';
    $('model-form').hidden = true;
    settingsNotice(id ? '模型已更新，所有使用此模型的会话会立即使用新配置。' : '模型已添加。配置完整的模型可以用于新建会话。');
    await refreshModelDependents();
  } catch (error) {
    if ($('model-form').hidden) settingsNotice(`模型已保存，但刷新失败：${errorMessage(error)}`, 'error');
    else modelFormNotice(errorMessage(error), 'error');
  } finally { state.modelBusy = false; updateSettingsButtons(); }
}

async function testModel(id) {
  if (state.modelBusy || state.saving || state.settingsLoading || state.promptBusy) return;
  state.modelBusy = true;
  settingsNotice('正在测试该模型已保存的配置，表单中尚未保存的输入不会用于测试。');
  updateSettingsButtons();
  try {
    await api(`/api/models/${encodeURIComponent(id)}/test`, { method: 'POST', timeout: 60000 });
    settingsNotice('该模型连接测试成功。');
  } catch (error) { settingsNotice(`连接测试失败：${errorMessage(error)}`, 'error'); }
  finally { state.modelBusy = false; updateSettingsButtons(); }
}

function openDeleteModel(id) {
  if (state.modelBusy || state.saving || state.settingsLoading || state.promptBusy) return;
  const model = state.settings?.models.find((item) => item.id === id);
  if (!model) return;
  state.deletingModelId = id;
  $('delete-model-name').textContent = `确认删除模型“${model.name || model.model}”？`;
  $('delete-model-notice').hidden = true;
  $('delete-model-dialog').showModal();
}

async function deleteModel(event) {
  event.preventDefault();
  const id = state.deletingModelId;
  if (!id || state.modelBusy || state.saving || state.settingsLoading || state.promptBusy) return;
  state.modelBusy = true;
  updateSettingsButtons();
  try {
    const { settings } = await api(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
    populateSettings(settings);
    $('delete-model-dialog').close();
    if (state.editingModelId === id) { $('model-form').hidden = true; $('setting-api-key').value = ''; state.editingModelId = null; }
    settingsNotice('模型配置已删除。');
    await refreshModelDependents();
  } catch (error) {
    const target = $('delete-model-dialog').open ? $('delete-model-notice') : $('settings-notice');
    target.textContent = errorMessage(error);
    target.className = 'notice error';
    target.hidden = false;
  } finally { state.modelBusy = false; updateSettingsButtons(); }
}

function renderPrompts() {
  const fragment = document.createDocumentFragment();
  const prompts = state.settings?.prompts || [];
  const defaultPrompt = state.settings?.defaultPrompt;
  const renderCard = (prompt, actions) => {
    const card = node('section', 'model-card prompt-card');
    card.append(node('strong', 'prompt-card-name', prompt.name));
    card.append(node('p', 'prompt-summary', prompt.content.length > 220 ? `${prompt.content.slice(0, 220)}…` : prompt.content));
    if (actions !== undefined) card.append(actions);
    return card;
  };
  if (defaultPrompt) fragment.append(renderCard(defaultPrompt));
  if (!prompts.length) {
    fragment.append(node('p', 'muted', defaultPrompt
      ? '还没有自定义预设 prompt。你可以点击“添加预设”添加自己的系统指令。'
      : '还没有预设 prompt。你可以添加自己的系统指令，或在新建会话时继续使用内置默认系统 prompt。'));
  }
  for (const prompt of prompts) {
    const actions = node('div', 'model-actions');
    for (const [label, action] of [['编辑', () => editPrompt(prompt.id)], ['删除', () => openDeletePrompt(prompt.id)]]) {
      const button = node('button', 'button subtle', label);
      button.type = 'button';
      button.addEventListener('click', action);
      actions.append(button);
    }
    fragment.append(renderCard(prompt, actions));
  }
  $('prompt-list').replaceChildren(fragment);
  updateSettingsButtons();
}

function promptFormNotice(message, kind = '') {
  $('prompt-form-notice').textContent = message;
  $('prompt-form-notice').className = `notice ${kind}`;
  $('prompt-form-notice').hidden = !message;
}

function editPrompt(id = null) {
  if (state.promptBusy || state.modelBusy || state.saving || state.settingsLoading) return;
  const prompt = id ? state.settings?.prompts.find((item) => item.id === id) : null;
  if (id && !prompt) return;
  state.editingPromptId = id;
  $('prompt-editor-title').textContent = prompt ? '编辑预设 prompt' : '添加预设 prompt';
  $('save-prompt').textContent = prompt ? '保存预设' : '添加预设';
  $('prompt-name').value = prompt?.name || '';
  $('prompt-content').value = prompt?.content || '';
  promptFormNotice('');
  $('prompt-form').hidden = false;
  updateSettingsButtons();
  $('prompt-name').focus();
}

function cancelPromptEdit() {
  if (state.promptBusy) return;
  state.editingPromptId = null;
  $('prompt-name').value = '';
  $('prompt-content').value = '';
  $('prompt-form').hidden = true;
}

async function savePrompt(event) {
  event.preventDefault();
  if (state.promptBusy || state.modelBusy || state.saving || state.settingsLoading) return;
  const id = state.editingPromptId;
  const name = $('prompt-name').value.trim();
  const content = $('prompt-content').value;
  if (!name || name.length > 80 || !content.trim()) { promptFormNotice('请填写预设名称（不超过 80 字）和系统 prompt 内容。', 'warning'); return; }
  state.promptBusy = true;
  promptFormNotice('');
  updateSettingsButtons();
  try {
    const { settings } = await api(id ? `/api/prompts/${encodeURIComponent(id)}` : '/api/prompts', { method: id ? 'PATCH' : 'POST', body: { name, content } });
    populateSettings(settings);
    $('prompt-form').hidden = true;
    $('prompt-name').value = '';
    $('prompt-content').value = '';
    state.editingPromptId = null;
    settingsNotice(id ? '预设已更新；已创建会话的系统 prompt 不受影响。' : '预设已添加，可在新建会话时选择。');
    await refreshModelDependents();
  } catch (error) {
    if ($('prompt-form').hidden) settingsNotice(`预设已保存，但刷新失败：${errorMessage(error)}`, 'error');
    else promptFormNotice(errorMessage(error), 'error');
  } finally { state.promptBusy = false; updateSettingsButtons(); }
}

function openDeletePrompt(id) {
  if (state.promptBusy || state.modelBusy || state.saving || state.settingsLoading) return;
  const prompt = state.settings?.prompts.find((item) => item.id === id);
  if (!prompt) return;
  state.deletingPromptId = id;
  $('delete-prompt-name').textContent = `确认删除预设“${prompt.name}”？`;
  $('delete-prompt-notice').hidden = true;
  $('delete-prompt-dialog').showModal();
}

async function deletePrompt(event) {
  event.preventDefault();
  const id = state.deletingPromptId;
  if (!id || state.promptBusy || state.modelBusy || state.saving || state.settingsLoading) return;
  state.promptBusy = true;
  updateSettingsButtons();
  try {
    const { settings } = await api(`/api/prompts/${encodeURIComponent(id)}`, { method: 'DELETE' });
    populateSettings(settings);
    if (state.newSessionPromptId === id) state.newSessionPromptId = '';
    if (state.editingPromptId === id) {
      state.editingPromptId = null;
      $('prompt-form').hidden = true;
      $('prompt-name').value = '';
      $('prompt-content').value = '';
    }
    $('delete-prompt-dialog').close();
    settingsNotice('预设已删除，已创建会话的系统 prompt 保持不变。');
    await refreshModelDependents();
  } catch (error) {
    const target = $('delete-prompt-dialog').open ? $('delete-prompt-notice') : $('settings-notice');
    target.textContent = errorMessage(error);
    target.className = 'notice error';
    target.hidden = false;
  } finally { state.promptBusy = false; updateSettingsButtons(); }
}

function renderNewSessionPrompts() {
  const prompts = state.settings?.prompts || [];
  if (!prompts.some((prompt) => prompt.id === state.newSessionPromptId)) state.newSessionPromptId = '';
  const fragment = document.createDocumentFragment();
  const defaultOption = node('option', '', '内置默认系统 prompt（不选预设）');
  defaultOption.value = '';
  fragment.append(defaultOption);
  for (const prompt of prompts) {
    const option = node('option', '', prompt.name);
    option.value = prompt.id;
    fragment.append(option);
  }
  $('new-session-prompt').replaceChildren(fragment);
  $('new-session-prompt').value = state.newSessionPromptId;
  renderPromptPreview();
}

function renderPromptPreview() {
  const prompt = state.settings?.prompts.find((item) => item.id === state.newSessionPromptId);
  $('new-session-prompt-help').textContent = prompt
    ? '该预设将完全替换默认系统 prompt，工具说明仍由程序另外提供。内容会在创建时保存到新会话，之后编辑或删除预设不影响该会话。'
    : '不选预设，使用内置默认系统 prompt。';
  $('new-session-prompt-content').textContent = prompt?.content || '';
  $('new-session-prompt-preview').hidden = !prompt;
}

function newSessionNotice(message, kind = '') {
  $('new-session-notice').textContent = message;
  $('new-session-notice').className = `notice ${kind}`;
  $('new-session-notice').hidden = !message;
}

function updateNewSessionButtons() {
  const ready = state.settings?.models.some((item) => item.id === state.newSessionModelId && item.ready);
  $('start-session').disabled = state.newSessionLoading || !state.newSessionLoaded || state.creating || !ready;
  $('start-session').textContent = state.creating ? '正在创建…' : '开始会话';
  $('new-session-settings').disabled = state.creating;
  $('close-new-session').disabled = state.creating;
  $('new-session-prompt').disabled = state.creating || state.newSessionLoading || !state.newSessionLoaded;
  for (const id of ['new-session-mc-port', 'new-session-event-port']) {
    $(id).disabled = state.creating;
  }
  for (const input of $('new-session-models').querySelectorAll('input')) {
    const model = state.settings?.models.find((item) => item.id === input.value);
    input.disabled = state.creating || !model?.ready;
  }
}

function renderNewSessionModels() {
  const models = state.settings?.models || [];
  const ready = models.filter((model) => model.ready);
  if (!ready.some((model) => model.id === state.newSessionModelId)) {
    let last;
    try { last = localStorage.getItem('mineagent.lastModel'); } catch { /* Optional preference. */ }
    state.newSessionModelId = ready.find((model) => model.id === last)?.id || (ready.length === 1 ? ready[0].id : null);
  }
  const fragment = document.createDocumentFragment();
  fragment.append(node('legend', '', '已添加的模型'));
  if (!models.length) fragment.append(node('p', 'muted', '还没有添加模型，请先打开设置。'));
  for (const model of models) {
    const label = node('label', `model-choice${model.ready ? '' : ' disabled'}`);
    const input = node('input');
    input.type = 'radio'; input.name = 'new-session-model'; input.value = model.id;
    input.disabled = !model.ready; input.checked = model.id === state.newSessionModelId;
    input.addEventListener('change', () => { if (input.checked && model.ready) { state.newSessionModelId = model.id; updateNewSessionButtons(); } });
    const text = node('span', 'model-choice-text');
    text.append(node('strong', '', model.name || model.model), node('small', '', `${model.model || '未配置实际模型名'} · ${model.supportsImages ? '支持图片' : '纯文本'}`));
    const address = node('small', 'model-address', model.baseUrl || '未配置接口地址');
    address.title = model.baseUrl || '';
    text.append(address);
    if (!model.ready) text.append(node('small', 'error-text', modelProblem(model)));
    label.append(input, text);
    fragment.append(label);
  }
  $('new-session-models').replaceChildren(fragment);
  renderNewSessionPrompts();
  if (!ready.length) newSessionNotice('没有可用模型。请打开设置，为已有模型配置 API Key，或添加一个模型。', 'warning');
  updateNewSessionButtons();
}

async function openNewSession() {
  if (state.creating || state.newSessionLoading) return;
  $('new-session-mc-port').value = '';
  $('new-session-event-port').value = '';
  if (!$('new-session-dialog').open) $('new-session-dialog').showModal();
  const version = ++state.newSessionVersion;
  state.newSessionLoading = true;
  state.newSessionLoaded = false;
  renderNewSessionPrompts();
  $('new-session-models').replaceChildren(node('p', 'muted', '正在读取最新模型配置…'));
  newSessionNotice('');
  updateNewSessionButtons();
  try {
    await refreshStatus();
    const { settings } = await api('/api/settings');
    if (version !== state.newSessionVersion) return;
    const defaults = state.status?.defaultPorts;
    if (defaults) {
      if (!$('new-session-mc-port').value) $('new-session-mc-port').value = String(defaults.mcPort);
      if (!$('new-session-event-port').value) $('new-session-event-port').value = String(defaults.eventPort);
    }
    populateSettings(settings);
    state.newSessionLoading = false;
    state.newSessionLoaded = true;
    renderNewSessionModels();
  } catch (error) { newSessionNotice(errorMessage(error), 'error'); }
  finally { state.newSessionLoading = false; updateNewSessionButtons(); }
}

function openRename() {
  if (!state.snapshot) return;
  state.renamingId = state.selectedId;
  $('rename-input').value = state.snapshot.title || '新会话';
  $('rename-error').hidden = true;
  $('rename-dialog').showModal();
  $('rename-input').focus();
  $('rename-input').select();
}

async function renameSession(event) {
  event.preventDefault();
  const id = state.renamingId;
  const title = $('rename-input').value.trim();
  if (!id || !title || state.renaming) return;
  state.renaming = true;
  $('save-rename').disabled = true;
  $('rename-input').disabled = true;
  $('rename-error').hidden = true;
  try {
    const { session } = await api(sessionPath(id), { method: 'PATCH', body: { title } });
    if (id === state.selectedId) applySnapshot(session);
    await refreshSessions();
    $('rename-dialog').close();
  } catch (error) { $('rename-error').textContent = errorMessage(error); $('rename-error').hidden = false; }
  finally {
    state.renaming = false;
    $('save-rename').disabled = false;
    $('rename-input').disabled = false;
    const renameButton = $('rename-session');
    if (renameButton) renameButton.disabled = !state.snapshot;
  }
}

function attachEvents() {
  $('new-session').addEventListener('click', openNewSession);
  $('empty-new-session').addEventListener('click', openNewSession);
  $('new-session-form').addEventListener('submit', createSession);
  $('close-new-session').addEventListener('click', () => $('new-session-dialog').close());
  $('new-session-dialog').addEventListener('cancel', (event) => { if (state.creating) event.preventDefault(); });
  $('new-session-settings').addEventListener('click', () => { $('new-session-dialog').close(); openSettings(); });
  $('refresh-sessions').addEventListener('click', async () => {
    $('refresh-sessions').disabled = true;
    try { await refreshSessions(); } catch (error) { notify(errorMessage(error), 'error'); }
    finally { $('refresh-sessions').disabled = false; }
  });
  $('sidebar-toggle').addEventListener('click', toggleSidebar);
  $('sidebar-backdrop').addEventListener('click', () => setSidebar(false));
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') setSidebar(false); });
  window.addEventListener('resize', () => {
    if (!isMobileLayout()) {
      document.body.classList.remove('sidebar-open');
      $('sidebar-backdrop').hidden = true;
    }
    updateSidebarToggle();
  });
  $('dismiss-notice').addEventListener('click', () => { $('page-notice').hidden = true; });
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('auto-scroll-toggle').addEventListener('click', toggleAutoScroll);
  for (const button of document.querySelectorAll('.settings-trigger')) button.addEventListener('click', openSettings);
  $('close-settings').addEventListener('click', () => $('settings-dialog').close());
  $('settings-dialog').addEventListener('close', () => { $('setting-api-key').value = ''; if (!state.modelBusy) cancelModelEdit(); if (!state.promptBusy) cancelPromptEdit(); });
  $('settings-form').addEventListener('submit', saveSettings);
  $('add-model').addEventListener('click', () => editModel());
  $('cancel-model-edit').addEventListener('click', cancelModelEdit);
  $('model-form').addEventListener('submit', saveModel);
  $('delete-model-form').addEventListener('submit', deleteModel);
  $('close-delete-model').addEventListener('click', () => $('delete-model-dialog').close());
  $('cancel-delete-model').addEventListener('click', () => $('delete-model-dialog').close());
  $('delete-model-dialog').addEventListener('cancel', (event) => { if (state.modelBusy) event.preventDefault(); });
  $('add-prompt').addEventListener('click', () => editPrompt());
  $('cancel-prompt-edit').addEventListener('click', cancelPromptEdit);
  $('prompt-form').addEventListener('submit', savePrompt);
  $('delete-prompt-form').addEventListener('submit', deletePrompt);
  $('close-delete-prompt').addEventListener('click', () => $('delete-prompt-dialog').close());
  $('cancel-delete-prompt').addEventListener('click', () => $('delete-prompt-dialog').close());
  $('delete-prompt-dialog').addEventListener('cancel', (event) => { if (state.promptBusy) event.preventDefault(); });
  $('new-session-prompt').addEventListener('change', () => {
    state.newSessionPromptId = $('new-session-prompt').value;
    renderPromptPreview();
  });
  $('setting-clear-key').addEventListener('change', () => { $('setting-api-key').disabled = $('setting-clear-key').checked; });
  $('close-rename').addEventListener('click', () => $('rename-dialog').close());
  $('rename-form').addEventListener('submit', renameSession);
  $('release-port').addEventListener('click', releaseEventPort);
  $('set-port').addEventListener('click', openPortDialog);
  $('close-port').addEventListener('click', () => $('port-dialog').close());
  $('cancel-port').addEventListener('click', () => $('port-dialog').close());
  $('port-form').addEventListener('submit', saveEventPort);
  $('message-form').addEventListener('submit', sendMessage);
  $('message-input').addEventListener('input', () => {
    if (state.selectedId) state.drafts.set(state.selectedId, $('message-input').value);
    resizeInput();
    updateComposer();
  });
  $('message-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      sendMessage();
    }
  });
  $('stop-run').addEventListener('click', stopRun);
  $('continuous-mode').addEventListener('click', toggleContinuousMode);
  $('auto-allow-tools').addEventListener('click', toggleAutoAllowTools);
  $('chat-scroll').addEventListener('scroll', updateScrollPosition, { passive: true });
  $('scroll-bottom').addEventListener('click', () => {
    state.nearBottom = true;
    $('scroll-bottom').hidden = true;
    $('chat-scroll').scrollTop = $('chat-scroll').scrollHeight;
    scrollIfFollowing();
  });
  window.addEventListener('pagehide', () => state.source?.close());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && state.snapshot) connectEvents(state.selectedId, state.selectionVersion);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { refreshStatus(); refreshSessions().catch((error) => notify(errorMessage(error), 'error')); }
  });
}

async function init() {
  applyTheme(storedTheme() || systemTheme());
  state.autoScroll = storedAutoScroll();
  state.autoApproveTools = storedAutoApproveTools();
  applyAutoScroll();
  updateSidebarToggle();
  attachEvents();
  refreshStatus();
  api('/api/settings').then(({ settings }) => populateSettings(settings))
    .catch((error) => notify(`无法读取模型设置：${errorMessage(error)}`, 'error'));
  try {
    await refreshSessions();
    const lastId = readLastSession();
    const selected = state.sessions.find((session) => session.id === lastId) || state.sessions[0];
    if (selected) await selectSession(selected.id);
    else {
      $('connection-status').textContent = '';
      $('empty-state').hidden = false;
      $('empty-new-session').hidden = false;
      updateComposer();
    }
  } catch (error) {
    $('session-list').replaceChildren(node('p', 'muted', '会话加载失败，点击上方“刷新”重试。'));
    notify(errorMessage(error), 'error');
  }
  setInterval(() => { if (!document.hidden) refreshStatus(); }, 20000);
}

init().catch((error) => notify(`页面初始化失败：${errorMessage(error)}`, 'error'));
