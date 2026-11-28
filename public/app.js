const $ = selector => document.querySelector(selector);
const localDay = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
const state = { date: localDay(new Date()), project: '', q: '', role: 'conversation', focus: '', provider: '', selected: '', offset: 0, detailOffset: 0, overview: null, reportType: 'daily', reportDate: localDay(new Date()) };
let overviewController, detailController, reportController, searchTimer;
const number = value => new Intl.NumberFormat('zh-CN').format(value);
const projectName = value => value?.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '未知项目';
const coverageLabels = { full: '会话记录', history: '仅指令历史', index: '仅索引' };
const providerShort = { codex: 'Codex', claude: 'Claude Code', copilot: 'VS Code Copilot', marvis: 'Marvis' };
const roles = { user: ['你', '用户指令'], assistant: ['AI', 'AI 回复'], tool: ['⌘', '工具记录'], context: ['·', '注入上下文'] };

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function query(extra = {}) {
  return new URLSearchParams({ date: state.date, project: state.project, q: state.q, role: state.role, focus: state.focus, provider: state.provider, offset: '0', ...extra });
}

async function request(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取失败');
  return data;
}

function time(value, includeDate = false) {
  if (!value) return '时间未知';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: state.overview?.timeZone,
    ...(includeDate ? { month: '2-digit', day: '2-digit' } : {}), hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(value));
}

function empty(title, text) {
  const box = element('div', 'empty');
  box.append(element('span', '', '▤'), element('h2', '', title), element('p', '', text));
  return box;
}

function syncControls() {
  $('#date').value = state.date;
  $('#role').value = state.role;
  $('#provider').value = state.provider;
  $('#report-type').value = state.reportType;
  $('#report-date').value = state.reportDate;
  $('#nav-today').classList.toggle('active', Boolean(state.date));
  $('#nav-all').classList.toggle('active', !state.date);
  $('#all-dates').classList.toggle('selected', !state.date);
  $('#breadcrumb').textContent = state.date ? '每日回顾' : '全部对话';
  $('#page-title').textContent = !state.date ? '每段对话，都有来处。' : state.date === (state.overview?.today || localDay(new Date())) ? '今天，做了些什么？' : `${state.date} 的工作记录`;
  $('#focus-note').hidden = !state.focus;
  document.querySelectorAll('[data-focus]').forEach(button => {
    const selected = button.dataset.focus === state.focus;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', selected);
  });
}

async function generateReport() {
  reportController?.abort();
  const controller = reportController = new AbortController();
  const button = $('#generate-report');
  button.disabled = true;
  $('#report-error').hidden = true;
  $('#report-output').hidden = true;
  $('#report-meta').hidden = true;
  $('#report-status').hidden = false;
  document.body.classList.add('busy');
  const params = new URLSearchParams({ type: state.reportType, date: state.reportDate, refresh: '1' });
  try {
    const data = await request(`/api/report?${params}`, controller.signal);
    $('#report-output').textContent = data.report;
    $('#report-output').hidden = false;
    const source = data.source;
    $('#report-meta').textContent = `${data.period.title} · ${source.sessionCount} 个会话 · ${source.messageCount} 条原文${source.truncated ? ' · 输入过长，已保留片段' : ''} · 模型 ${data.model}`;
    $('#report-meta').hidden = false;
  } catch (error) {
    if (error.name !== 'AbortError') {
      $('#report-error').textContent = error.message || '报告生成失败，请检查 .env 配置。';
      $('#report-error').hidden = false;
    }
  } finally {
    if (reportController === controller) {
      $('#report-status').hidden = true;
      button.disabled = false;
      document.body.classList.remove('busy');
    }
  }
}

function renderProjects(data) {
  const list = $('#projects'); list.replaceChildren();
  const items = [{ name: '', count: data.projectSessionCount }, ...data.projects];
  if (state.project && !data.projects.some(project => project.name === state.project)) items.push({ name: state.project, count: 0 });
  for (const project of items) {
    const button = element('button', `project-button${state.project === project.name ? ' selected' : ''}`);
    button.title = project.name || '全部项目';
    button.setAttribute('aria-pressed', state.project === project.name);
    button.append(element('span', 'project-icon', project.name ? '▱' : '▦'), element('span', 'project-name', project.name ? projectName(project.name) : '全部项目'), element('small', '', number(project.count)));
    button.addEventListener('click', () => { state.project = project.name; loadOverview(); });
    list.append(button);
  }
  $('#project-count').textContent = data.projects.length;
  const select = $('#project-select');
  select.replaceChildren(...items.map(project => {
    const option = element('option', '', project.name ? projectName(project.name) : '全部项目');
    option.value = project.name; return option;
  }));
  select.value = state.project;
}

function renderSessions(sessions, append = false) {
  const list = $('#sessions');
  if (!append) list.replaceChildren();
  if (!sessions.length && !append) list.append(empty('没有匹配的会话', '试试其他日期，或清除搜索与筛选。'));
  for (const session of sessions) {
    const button = element('button', `session-item${state.selected === session.id ? ' selected' : ''}`);
    button.dataset.id = session.id;
    button.setAttribute('aria-pressed', session.id === state.selected);
    const top = element('div', 'session-top');
    top.append(element('span', 'project-tag', session.projects.length ? projectName(session.projects[0]) : '未知项目'), element('span', '', time(session.lastAt, !state.date)));
    const bottom = element('div', 'session-bottom');
    bottom.append(element('span', `coverage-tag ${session.coverage}`, coverageLabels[session.coverage]), element('span', '', providerShort[session.provider] || 'Codex'), element('span', '', `${session.prompts} 条指令 · ${session.count} 条匹配`));
    button.append(top, element('h3', '', session.title), element('p', '', session.preview), bottom);
    button.addEventListener('click', () => selectSession(session.id));
    list.append(button);
  }
}

function renderOverview(data, append) {
  state.overview = data;
  syncControls();
  for (const key of ['prompts', 'projects', 'sessions', 'replies']) $(`#stat-${key}`).textContent = number(data.stats[key]);
  $('#library-count').textContent = number(data.coverage.total);
  $('#session-count').textContent = `${number(data.total)} 个会话`;
  renderProjects(data);
  renderSessions(data.sessions, append);
  $('#more-sessions').hidden = state.offset + data.sessions.length >= data.total;
  const c = data.coverage;
  $('#coverage').textContent = `本机已收录 ${number(c.total)} 个会话 · ${c.full} 个有会话文件 · ${c.history} 个仅指令历史 · ${c.index} 个仅索引 ｜ 时区 ${data.timeZone} ｜ 更新于 ${time(data.updatedAt)}`;
  $('#provider-stats').replaceChildren(...data.providers.map(p => element('p', '', `${p.label}：${number(p.sessions)} 个会话 · ${number(p.prompts)} 条指令 · ${number(p.replies)} 条回复`)));
  $('#sources').replaceChildren(...data.roots.map(root => element('p', '', `读取目录：${root}`)), element('p', '', `已扫描 ${c.files} 个会话文件；Copilot 与 Marvis 的 SQLite 状态每次刷新都会重新读取。历史记录无法恢复未保存在本机的回复。`));
  $('#warnings').replaceChildren(...data.warnings.map(warning => element('li', '', `${warning.file}${warning.line ? `:${warning.line}` : ''} — ${warning.message}`)));
  $('#diagnostics summary').textContent = data.warnings.length ? `数据来源与读取情况 · ${data.warnings.length} 条提示` : '数据来源与读取情况 · 未发现读取错误';
}

async function loadOverview({ refresh = false, append = false, keepSelected = false } = {}) {
  overviewController?.abort();
  if (!append) detailController?.abort();
  const controller = overviewController = new AbortController();
  const offset = append ? state.offset + 40 : 0;
  syncControls();
  $('#error').hidden = true; $('#status').hidden = false;
  $('#status').textContent = refresh ? '正在检查新增与变更记录…' : '正在读取记录…';
  $('#refresh').disabled = true; $('#more-sessions').disabled = true; document.body.classList.add('busy');
  try {
    const data = await request(`/api/overview?${query({ offset, refresh: refresh ? '1' : '0' })}`, controller.signal);
    state.offset = offset;
    if (!append && !keepSelected && !data.sessions.some(session => session.id === state.selected)) state.selected = data.sessions[0]?.id || '';
    renderOverview(data, append);
    if (!append) {
      if (state.selected) await selectSession(state.selected);
      else $('#conversation').replaceChildren(empty('这一页还没有记录', '选择“全部日期”查看历史，或调整搜索条件。'));
    }
  } catch (error) {
    if (error.name !== 'AbortError') { $('#error').textContent = `${error.message}。请点击“刷新记录”重试。`; $('#error').hidden = false; }
  } finally {
    if (overviewController === controller) { $('#status').hidden = true; $('#refresh').disabled = false; $('#more-sessions').disabled = false; document.body.classList.remove('busy'); }
  }
}

function renderMessage(message) {
  const item = element('article', `message ${message.role}`);
  const heading = element('div', 'message-heading');
  const [avatar, label] = roles[message.role];
  const at = element('time', '', time(message.at, !state.date));
  if (message.at) at.dateTime = message.at;
  at.title = `${message.timeBasis}：${message.at || '未知'}`;
  heading.append(element('span', 'avatar', avatar), element('strong', '', label), at);
  if (message.phase === 'final_answer') heading.append(element('span', '', '最终回复'));
  item.append(heading);
  if (message.text.length > 1400) {
    item.append(element('pre', 'message-body', `${message.text.slice(0, 650)}…`));
    const details = element('details', 'full-text');
    details.append(element('summary', '', `展开完整原文（${number(message.text.length)} 字符）`), element('pre', 'message-body', message.text));
    item.append(details);
  } else item.append(element('pre', 'message-body', message.text));
  const source = element('div', 'message-source');
  const location = element('details');
  location.append(element('summary', '', `来源 · 第 ${message.source.line} 行`), element('p', 'source-path', message.source.file), element('p', 'source-path', `项目：${message.project}`));
  const link = element('a', '', message.role === 'tool' ? '查看完整执行记录' : '查看源记录');
  link.href = `/api/source?${new URLSearchParams({ id: message.source.id })}`;
  link.target = '_blank'; link.rel = 'noopener';
  source.append(location, link);
  if (message.role === 'tool') source.append(element('span', '', '仅展示前 1,200 字符'));
  item.append(source);
  return item;
}

async function selectSession(id, append = false) {
  detailController?.abort();
  const controller = detailController = new AbortController();
  state.selected = id;
  const offset = append ? state.detailOffset + 60 : 0;
  document.querySelectorAll('.session-item').forEach(item => {
    item.classList.toggle('selected', item.dataset.id === id); item.setAttribute('aria-pressed', item.dataset.id === id);
  });
  const panel = $('#conversation');
  if (!append) panel.replaceChildren(empty('正在读取原文', '每条消息都保留对应的记录来源。'));
  try {
    const data = await request(`/api/session?${query({ id, offset })}`, controller.signal);
    state.detailOffset = offset;
    if (!append) {
      panel.replaceChildren();
      const header = element('div', 'conversation-header');
      const meta = element('div', 'conversation-meta');
      meta.append(element('span', `coverage-tag ${data.coverage}`, coverageLabels[data.coverage]), element('span', '', `${data.total} 条匹配记录`));
      if (data.origin) meta.append(element('span', '', data.origin));
      meta.append(element('span', '', providerShort[data.provider] || 'Codex'));
      if (state.q || state.focus || state.role !== 'conversation' || state.date || state.project || state.provider) {
        const full = element('button', 'button subtle', '查看整段对话');
        full.addEventListener('click', () => {
          state.q = ''; state.focus = ''; state.role = 'all'; state.date = ''; state.project = ''; state.provider = '';
          $('#search').value = ''; state.selected = id; loadOverview({ keepSelected: true });
        });
        meta.append(full);
      }
      header.append(element('h2', '', data.title), meta);
      panel.append(header);
      if (data.coverage !== 'full') panel.append(element('p', 'coverage-note', data.coverage === 'history' ? '这个会话只剩用户指令历史。AI 回复和执行过程未保存在当前数据目录中。' : '本机只保留了会话名称，尚未找到对应的指令或回复记录。'));
      panel.append(element('div', 'messages'));
      panel.scrollTop = 0;
    }
    panel.querySelector('.load-more')?.remove(); panel.querySelector('.detail-end')?.remove();
    panel.querySelector('.messages').append(...data.messages.map(renderMessage));
    if (state.detailOffset + data.messages.length < data.total) {
      const more = element('button', 'button load-more', '加载后续记录');
      more.addEventListener('click', () => { more.disabled = true; selectSession(id, true); });
      panel.append(more);
    } else panel.append(element('p', 'detail-end', data.total ? '已显示当前筛选下的全部记录' : '没有可展示的正文'));
  } catch (error) {
    if (error.name !== 'AbortError') panel.replaceChildren(empty('无法读取这段会话', `${error.message}。可重新选择会话重试。`));
  }
}

function changeDate(date) { state.date = date; state.project = ''; loadOverview(); }
$('#date').addEventListener('change', event => changeDate(event.target.value));
for (const id of ['today', 'nav-today']) $(`#${id}`).addEventListener('click', () => changeDate(state.overview?.today || localDay(new Date())));
for (const id of ['all-dates', 'nav-all']) $(`#${id}`).addEventListener('click', () => changeDate(''));
$('#refresh').addEventListener('click', () => loadOverview({ refresh: true }));
$('#role').addEventListener('change', event => { state.role = event.target.value; loadOverview(); });
$('#provider').addEventListener('change', event => { state.provider = event.target.value; state.selected = ''; loadOverview(); });
$('#project-select').addEventListener('change', event => { state.project = event.target.value; loadOverview(); });
$('#report-type').addEventListener('change', event => { state.reportType = event.target.value; });
$('#report-date').addEventListener('change', event => { state.reportDate = event.target.value; });
$('#generate-report').addEventListener('click', generateReport);
document.querySelectorAll('[data-focus]').forEach(button => button.addEventListener('click', () => { state.focus = button.dataset.focus; loadOverview(); }));
function search() { clearTimeout(searchTimer); state.q = $('#search').value.trim(); loadOverview(); }
$('#search-form').addEventListener('submit', event => { event.preventDefault(); search(); });
$('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(search, 250); });
$('#more-sessions').addEventListener('click', () => loadOverview({ append: true }));
syncControls();
loadOverview();
