import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const string = value => typeof value === 'string' ? value : '';
const unknownProject = '未知项目';
const knownRecords = new Set(['session_meta', 'turn_context', 'response_item', 'event_msg', 'world_state', 'token_usage_record', 'compacted', 'inter_agent_communication_metadata']);
const knownResponses = new Set(['message', 'agent_message', 'function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output', 'reasoning', 'additional_tools', 'configuration_update']);
const injected = /^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<turn_aborted>|<user_instructions>|<INSTRUCTIONS>|<subagent_notification>|<system-reminder>)/i;
const focuses = {
  bugs: /\b(?:bugs?|errors?|fix(?:ed|es)?|fail(?:ed|ure)?)\b|报错|异常|故障|失败|修复/i,
  pending: /\b(?:todo|blocked|pending)\b|待办|待验证|下一步|尚未|未完成|阻塞/i,
};

export function defaultRoots() {
  return [...new Set([process.env.CODEX_HOME, path.join(homedir(), '.codex')]
    .filter(Boolean).map(root => path.resolve(root)))];
}

export function dayFormatter(timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return value => {
    if (!value || !Number.isFinite(Date.parse(value))) return '';
    const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map(p => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
}

function timestamp(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

// Byte offsets keep source reads exact even with Chinese text or an actively growing file.
export async function readJsonl(file, consume, warnings) {
  let pending = Buffer.alloc(0), offset = 0, line = 0;
  const parse = (buffer, tail = false) => {
    line++;
    const source = { id: `${hash(file)}:${offset}`, file, line, offset, bytes: buffer.length };
    offset += buffer.length + (tail ? 0 : 1);
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!text) return;
    let row;
    try { row = JSON.parse(text); }
    catch {
      warnings.push({ file, line, message: tail ? '末行尚未写完，将在刷新时重读' : '无法解析的 JSON 行，已跳过' });
      return;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      warnings.push({ file, line, message: '记录不是 JSON 对象，已跳过' });
      return;
    }
    consume(row, source);
  };
  try {
    for await (const chunk of createReadStream(file)) {
      pending = Buffer.concat([pending, chunk]);
      let start = 0, end;
      while ((end = pending.indexOf(10, start)) !== -1) {
        parse(pending.subarray(start, end));
        start = end + 1;
      }
      pending = pending.subarray(start);
    }
    if (pending.length) parse(pending, true);
  } catch (error) {
    warnings.push({ file, message: `读取失败：${error.code || error.message}` });
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (typeof part.text === 'string') return part.text;
    if (/image/i.test(part.type || '')) return '[图片附件]';
    if (/audio/i.test(part.type || '')) return '[音频附件]';
    return `[${string(part.type) || '非文本'}附件，参见源记录]`;
  }).filter(Boolean).join('\n\n');
}

function userParts(payload) {
  const content = Array.isArray(payload.content) ? payload.content : [];
  const metadata = payload.internal_chat_message_metadata_passthrough || {};
  const user = [], context = [];
  content.forEach((part, index) => {
    const text = contentText([part]);
    if (!text) return;
    const provenance = metadata.content_item_metadata?.[index]?.provenance?.type;
    const kind = string(metadata.content_item_kinds?.[index]);
    const trustedUser = provenance === 'user' || kind?.startsWith('user.');
    const isContext = !trustedUser && (Boolean(provenance || kind) || injected.test(text.trim()));
    (isContext ? context : user).push(text);
  });
  return { user: user.join('\n\n'), context: context.join('\n\n') };
}

function mergeRepresentations(primary, secondary) {
  const used = new Set();
  for (const candidate of secondary) {
    const match = primary.findIndex((entry, index) => !used.has(index) && entry.role === candidate.role && (
      (candidate.eventId && entry.eventId === candidate.eventId) ||
      (entry.text === candidate.text && ((entry.turn && entry.turn === candidate.turn) ||
        (entry.at && candidate.at && Math.abs(Date.parse(entry.at) - Date.parse(candidate.at)) < 3000)))
    ));
    if (match >= 0) used.add(match);
    else primary.push(candidate);
  }
  return primary;
}

export async function parseSession(file) {
  const result = { id: hash(file), cwd: '', origin: '', files: [file], messages: [], warnings: [], startedAt: '' };
  const secondary = [], seen = new Set(), unsupported = new Set();
  let cwd = '', turn = '', hasMeta = false, inheritedBefore = 0;
  const add = (row, payload, source, role, text, target = result.messages, eventId = payload.id, at) => {
    if (!text) return;
    const metadata = payload.internal_chat_message_metadata_passthrough || {};
    const created = typeof metadata.create_time === 'number' ? timestamp(metadata.create_time * 1000) : '';
    const time = created || timestamp(at) || timestamp(row.timestamp);
    if (Number.isInteger(row.ordinal) && row.ordinal < inheritedBefore) role = 'context';
    const key = eventId ? `${target === secondary ? 'secondary' : 'primary'}:${role}:${eventId}` : `${role}:${source.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!time) result.warnings.push({ file, line: source.line, message: '缺少有效时间，记录仅在“全部日期”中显示' });
    target.push({ eventId: string(eventId), at: time, timeBasis: created ? '消息时间' : '记录时间',
      turn: string(metadata.turn_id) || turn, project: cwd || unknownProject, role, text,
      phase: string(payload.phase), source });
  };
  await readJsonl(file, (row, source) => {
    const p = row.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      result.warnings.push({ file, line: source.line, message: '缺少有效 payload，记录已跳过' });
      return;
    }
    const unknown = !knownRecords.has(row.type) ? string(row.type) || '(缺少类型)' : row.type === 'response_item' && !knownResponses.has(p.type) ? `response_item/${string(p.type) || '(缺少类型)'}` : '';
    if (unknown && !unsupported.has(unknown)) {
      unsupported.add(unknown);
      result.warnings.push({ file, line: source.line, message: `暂不支持的记录类型 ${unknown}，未纳入统计` });
    }
    if (row.type === 'session_meta') {
      if (hasMeta) return;
      hasMeta = true;
      inheritedBefore = Number.isInteger(p.subagent_history_start_ordinal) ? p.subagent_history_start_ordinal : 0;
      result.id = string(p.id) || result.id;
      result.cwd = cwd = string(p.cwd);
      result.origin = typeof p.source === 'string' ? p.source : p.source?.subagent ? '子代理' : '未知来源';
      result.startedAt = timestamp(p.timestamp) || timestamp(row.timestamp);
    } else if (row.type === 'turn_context') {
      cwd = string(p.cwd) || cwd;
      turn = string(p.turn_id) || turn;
    } else if (row.type === 'response_item' && p.type === 'message') {
      if (p.role === 'user') {
        const parts = userParts(p);
        add(row, p, source, 'user', parts.user);
        add(row, p, source, 'context', parts.context);
      } else if (p.role === 'assistant') add(row, p, source, 'assistant', contentText(p.content));
    } else if (row.type === 'response_item' && /^(function_call|custom_tool_call|function_call_output|custom_tool_call_output)$/.test(p.type)) {
      const output = p.type.endsWith('_output');
      const value = output ? p.output : p.arguments ?? p.input;
      const body = typeof value === 'string' ? value : JSON.stringify(value ?? '');
      // Copy the preview so a short slice cannot retain a multi-megabyte tool output in memory.
      const preview = Buffer.from(body.slice(0, 1200)).toString('utf8');
      add(row, p, source, 'tool', `${output ? '执行结果' : `调用 ${string(p.name) || '工具'}`}\n${preview}`,
        result.messages, p.id || (p.call_id ? `${p.type}:${p.call_id}` : undefined));
    } else if (row.type === 'response_item' && p.type === 'agent_message') {
      add(row, p, source, 'context', contentText(p.content) || string(p.message) || string(p.text) || '[代理间消息，参见源记录]');
    } else if (row.type === 'event_msg') {
      if (p.type === 'task_started') turn = string(p.turn_id) || turn;
      if (p.type === 'user_message' || p.type === 'agent_message') {
        add(row, p, source, p.type === 'user_message' ? 'user' : 'assistant', string(p.message), secondary);
      } else if (p.type === 'item_completed') {
        const item = p.item || {};
        if (item.type === 'UserMessage' || item.type === 'AgentMessage') {
          add(row, { ...item, internal_chat_message_metadata_passthrough: { turn_id: p.turn_id } }, source,
            item.type === 'UserMessage' ? 'user' : 'assistant', contentText(item.content), secondary, item.id);
        }
      }
    }
  }, result.warnings);
  result.messages = mergeRepresentations(result.messages, secondary);
  if (!hasMeta) result.warnings.push({ file, message: '缺少会话元数据，暂用文件标识归组' });
  return result;
}

async function discover(root, warnings) {
  const files = [];
  async function walk(directory, optional = false) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (!optional || error.code !== 'ENOENT') warnings.push({ file: directory, message: `目录读取失败：${error.code}` });
      return;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push({ file, kind: 'session' });
    }
  }
  await walk(path.join(root, 'sessions'), true);
  await walk(path.join(root, 'archived_sessions'), true);
  for (const [name, kind] of [['history.jsonl', 'history'], ['session_index.jsonl', 'index']]) {
    const file = path.join(root, name);
    try { if ((await stat(file)).isFile()) files.push({ file, kind }); }
    catch (error) { if (error.code !== 'ENOENT') warnings.push({ file, message: `读取失败：${error.code}` }); }
  }
  return files;
}

export class CodexStore {
  constructor({ roots = defaultRoots(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    this.roots = roots;
    this.timeZone = timeZone;
    this.day = dayFormatter(timeZone);
    this.cache = new Map();
    this.sessions = new Map();
    this.sources = new Map();
    this.warnings = [];
    this.updatedAt = '';
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.scan().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async scan() {
    const warnings = [], files = [];
    for (const root of this.roots) files.push(...await discover(root, warnings));
    const live = new Set();
    for (const { file, kind } of files) {
      live.add(file);
      let info;
      try { info = await stat(file); }
      catch (error) { warnings.push({ file, message: `读取失败：${error.code}` }); this.cache.delete(file); continue; }
      const signature = `${info.size}:${info.mtimeMs}`;
      if (this.cache.get(file)?.signature === signature) continue;
      let data;
      if (kind === 'session') data = await parseSession(file);
      else {
        data = { rows: [], warnings: [] };
        await readJsonl(file, (row, source) => data.rows.push({ row, source }), data.warnings);
      }
      this.cache.set(file, { signature, kind, data });
    }
    for (const file of this.cache.keys()) if (!live.has(file)) this.cache.delete(file);
    const sessions = new Map(), sources = new Map();
    const get = id => {
      if (!sessions.has(id)) sessions.set(id, { id, title: '', cwd: '', origin: '', files: [], messages: [], startedAt: '' });
      return sessions.get(id);
    };
    for (const { kind, data } of this.cache.values()) {
      warnings.push(...data.warnings);
      if (kind === 'session') {
        const session = get(data.id);
        session.cwd ||= data.cwd;
        session.origin ||= data.origin;
        session.startedAt ||= data.startedAt;
        session.files.push(...data.files);
        session.messages.push(...data.messages.map(message => ({ ...message })));
      } else if (kind === 'index') {
        for (const { row } of data.rows) {
          if (typeof row.id === 'string') {
            const session = get(row.id);
            session.title = string(row.thread_name) || session.title;
          }
        }
      }
    }
    for (const session of sessions.values()) {
      const seen = new Set();
      session.messages = session.messages.filter(message => {
        const key = message.eventId ? `${message.role}:${message.eventId}` : `${message.role}:${message.source.id}`;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
    }
    // History often outlives its transcript. Pair equal prompts one-to-one, keeping genuine repeats.
    const historyMatched = new Set(), historySeen = new Set();
    for (const { kind, data } of this.cache.values()) {
      if (kind !== 'history') continue;
      for (const { row, source } of data.rows) {
        if (typeof row.session_id !== 'string' || typeof row.text !== 'string' || !Number.isFinite(row.ts)) {
          warnings.push({ file: source.file, line: source.line, message: '历史记录字段不完整，已跳过' });
          continue;
        }
        const session = get(row.session_id), at = timestamp(row.ts * 1000);
        const key = JSON.stringify([session.id, row.ts, row.text]);
        // shortcut: history has second-level timestamps only; identical same-second rows cannot be distinguished without message IDs.
        if (historySeen.has(key)) continue;
        historySeen.add(key);
        const match = session.messages.find(message => message.role === 'user' && message.timeBasis !== '历史时间' && message.text === row.text &&
          Math.abs(Date.parse(message.at) - Date.parse(at)) < 3000 && !historyMatched.has(message));
        if (match) historyMatched.add(match);
        else session.messages.push({ eventId: '', at, timeBasis: '历史时间', turn: '', role: 'user',
          project: session.cwd || unknownProject, text: row.text, phase: '', source });
      }
    }
    for (const session of sessions.values()) {
      const ids = new Set();
      session.messages = session.messages.filter(message => {
        const key = message.eventId ? `${message.role}:${message.eventId}` : `${message.role}:${message.source.id}`;
        if (ids.has(key)) return false;
        ids.add(key);
        message.day = this.day(message.at);
        message.id = `${message.source.id}:${message.role}`;
        sources.set(message.source.id, message.source);
        return true;
      }).sort((a, b) => a.at.localeCompare(b.at) || a.source.line - b.source.line);
      session.coverage = session.files.length ? 'full' : session.messages.length ? 'history' : 'index';
      session.title ||= session.messages.find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 90) || (session.origin === '子代理' ? '子代理会话' : '未命名会话');
    }
    this.sessions = sessions;
    this.sources = sources;
    this.warnings = warnings;
    this.fileCount = files.filter(file => file.kind === 'session').length;
    this.updatedAt = new Date().toISOString();
  }

  matches(message, filters, includeProject = true) {
    const { date, project, q = '', role = 'conversation', focus = '' } = filters;
    return (!date || message.day === date) && (!includeProject || !project || message.project === project) &&
      (role === 'all' || (role === 'conversation' ? ['user', 'assistant'].includes(message.role) : message.role === role)) &&
      (!q || message.text.toLocaleLowerCase().includes(q.toLocaleLowerCase())) &&
      (!focus || focuses[focus]?.test(message.text));
  }

  overview(filters) {
    const projectCounts = new Map(), selected = [], days = new Map();
    let prompts = 0, replies = 0, projectSessionCount = 0;
    for (const session of this.sessions.values()) {
      for (const message of session.messages) {
        if (message.role === 'user' && message.day) days.set(message.day, (days.get(message.day) || 0) + 1);
      }
      const candidates = session.messages.filter(message => this.matches(message, filters, false));
      if (candidates.length) projectSessionCount++;
      for (const project of new Set(candidates.map(message => message.project))) projectCounts.set(project, (projectCounts.get(project) || 0) + 1);
      const messages = candidates.filter(message => !filters.project || message.project === filters.project);
      const includeEmpty = !filters.date && !filters.project && !filters.q && !filters.focus && filters.role === 'conversation' && !session.messages.some(message => ['user', 'assistant'].includes(message.role));
      if (includeEmpty) projectSessionCount++;
      if (!messages.length && !includeEmpty) continue;
      prompts += messages.filter(message => message.role === 'user').length;
      replies += messages.filter(message => message.role === 'assistant').length;
      selected.push({ id: session.id, title: session.title, coverage: session.coverage, origin: session.origin,
        projects: [...new Set(messages.map(message => message.project))],
        count: messages.length, prompts: messages.filter(message => message.role === 'user').length,
        lastAt: messages.at(-1)?.at || session.startedAt,
        preview: (messages.find(message => message.role === 'user') || messages[0])?.text.slice(0, 160) || (session.coverage === 'index' ? '本机仅保留会话索引，没有对话正文' : '没有用户指令或 AI 回复，可切换“全部记录”查看上下文') });
    }
    selected.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    const projects = [...projectCounts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    return { timeZone: this.timeZone, today: this.day(new Date().toISOString()), updatedAt: this.updatedAt,
      roots: this.roots, warnings: this.warnings,
      coverage: { total: this.sessions.size, files: this.fileCount,
        full: [...this.sessions.values()].filter(session => session.coverage === 'full').length,
        history: [...this.sessions.values()].filter(session => session.coverage === 'history').length,
        index: [...this.sessions.values()].filter(session => session.coverage === 'index').length },
      stats: { sessions: selected.length, projects: filters.project ? (selected.length ? 1 : 0) : projects.length, prompts, replies },
      days: [...days].map(([date, count]) => ({ date, count })).sort((a, b) => b.date.localeCompare(a.date)),
      projects, projectSessionCount, sessions: selected.slice(filters.offset, filters.offset + 40), total: selected.length };
  }

  detail(id, filters) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const messages = session.messages.filter(message => this.matches(message, filters));
    return { id, title: session.title, coverage: session.coverage, origin: session.origin, files: session.files,
      total: messages.length, messages: messages.slice(filters.offset, filters.offset + 60) };
  }
}

// ============================================================================
// 可插拔多源架构
// ----------------------------------------------------------------------------
// 设计说明：CodexStore 的实现保持原样，统计口径完全不变。下面新增的查询纯函数
// 与基类供 Claude / Copilot / 组合源复用；它们的统一消息结构在 Codex 消息的
// 基础上多一个 provider 字段（数据源类型）。现有 source 字段仍表示原始位置，
// 因此数据源标识使用 provider 命名，避免破坏来源追溯与报告逻辑。

export const providerLabels = { codex: 'Codex', claude: 'Claude Code', copilot: 'VS Code Copilot', marvis: 'Marvis' };
export const providerIds = Object.keys(providerLabels);

function matchesCore(message, filters, includeProject = true) {
  const { date, project, q = '', role = 'conversation', focus = '', provider = '' } = filters;
  return (!provider || provider === 'all' || (message.provider || 'codex') === provider) &&
    (!date || message.day === date) &&
    (!includeProject || !project || message.project === project) &&
    (role === 'all' || (role === 'conversation' ? ['user', 'assistant'].includes(message.role) : message.role === role)) &&
    (!q || message.text.toLocaleLowerCase().includes(q.toLocaleLowerCase())) &&
    (!focus || focuses[focus]?.test(message.text));
}

function providerBreakdown(ctx) {
  const byProvider = new Map();
  for (const session of ctx.sessions.values()) {
    const id = session.provider || 'codex';
    let entry = byProvider.get(id);
    if (!entry) { entry = { id, sessions: new Set(), prompts: 0, replies: 0 }; byProvider.set(id, entry); }
    entry.sessions.add(session.id);
    for (const message of session.messages) {
      if (message.role === 'user') entry.prompts++;
      else if (message.role === 'assistant') entry.replies++;
    }
  }
  return providerIds.map(id => {
    const entry = byProvider.get(id);
    return { id, label: providerLabels[id], sessions: entry ? entry.sessions.size : 0,
      prompts: entry ? entry.prompts : 0, replies: entry ? entry.replies : 0 };
  });
}

function computeOverview(ctx, filters) {
  const projectCounts = new Map(), selected = [], days = new Map();
  let prompts = 0, replies = 0, projectSessionCount = 0;
  for (const session of ctx.sessions.values()) {
    for (const message of session.messages) {
      if (message.role === 'user' && message.day) days.set(message.day, (days.get(message.day) || 0) + 1);
    }
    const candidates = session.messages.filter(message => ctx.matches(message, filters, false));
    if (candidates.length) projectSessionCount++;
    for (const project of new Set(candidates.map(message => message.project))) projectCounts.set(project, (projectCounts.get(project) || 0) + 1);
    const messages = candidates.filter(message => !filters.project || message.project === filters.project);
    const includeEmpty = !filters.date && !filters.project && !filters.q && !filters.focus && filters.role === 'conversation' &&
      (!filters.provider || filters.provider === 'all') && !session.messages.some(message => ['user', 'assistant'].includes(message.role));
    if (includeEmpty) projectSessionCount++;
    if (!messages.length && !includeEmpty) continue;
    prompts += messages.filter(message => message.role === 'user').length;
    replies += messages.filter(message => message.role === 'assistant').length;
    selected.push({ id: session.id, title: session.title, coverage: session.coverage, origin: session.origin,
      provider: session.provider || 'codex',
      projects: [...new Set(messages.map(message => message.project))],
      count: messages.length, prompts: messages.filter(message => message.role === 'user').length,
      lastAt: messages.at(-1)?.at || session.lastMessageDate || session.startedAt,
      preview: (messages.find(message => message.role === 'user') || messages[0])?.text.slice(0, 160) || (session.coverage === 'index' ? '本机仅保留会话索引，没有对话正文' : '没有用户指令或 AI 回复，可切换“全部记录”查看上下文') });
  }
  selected.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  const projects = [...projectCounts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const coverageSessions = [...ctx.sessions.values()].filter(session =>
    !filters.provider || filters.provider === 'all' || (session.provider || 'codex') === filters.provider);
  return { timeZone: ctx.timeZone, today: ctx.day(new Date().toISOString()), updatedAt: ctx.updatedAt,
    roots: ctx.roots, warnings: ctx.warnings,
    coverage: { total: coverageSessions.length, files: coverageSessions.reduce((sum, session) => sum + (session.files?.length || 0), 0),
      full: coverageSessions.filter(session => session.coverage === 'full').length,
      history: coverageSessions.filter(session => session.coverage === 'history').length,
      index: coverageSessions.filter(session => session.coverage === 'index').length },
    providers: providerBreakdown(ctx),
    stats: { sessions: selected.length, projects: filters.project ? (selected.length ? 1 : 0) : projects.length, prompts, replies },
    days: [...days].map(([date, count]) => ({ date, count })).sort((a, b) => b.date.localeCompare(a.date)),
    projects, projectSessionCount, sessions: selected.slice(filters.offset, filters.offset + 40), total: selected.length };
}

function computeDetail(ctx, id, filters) {
  const session = ctx.sessions.get(id);
  if (!session) return null;
  const messages = session.messages.filter(message => ctx.matches(message, filters));
  return { id, title: session.title, coverage: session.coverage, origin: session.origin, provider: session.provider || 'codex',
    files: session.files, total: messages.length, messages: messages.slice(filters.offset, filters.offset + 60) };
}

export class StoreCore {
  constructor({ roots = [], timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    this.roots = roots;
    this.timeZone = timeZone;
    this.day = dayFormatter(timeZone);
    this.cache = new Map();
    this.sessions = new Map();
    this.sources = new Map();
    this.warnings = [];
    this.updatedAt = '';
    this.fileCount = 0;
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.scan().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async scan() { throw new Error('scan() 必须由数据源实现'); }
  matches(message, filters, includeProject = true) { return matchesCore(message, filters, includeProject); }
  overview(filters) { return computeOverview(this, filters); }
  detail(id, filters) { return computeDetail(this, id, filters); }
}

// ---------------------------------------------------------------------------
// Claude Code 数据源：~/.claude/projects/**/*.jsonl（可选 CLAUDE_HOME 覆盖）
// ---------------------------------------------------------------------------

export function defaultClaudeRoots() {
  return [process.env.CLAUDE_HOME || path.join(homedir(), '.claude')].filter(Boolean).map(root => path.resolve(root));
}

function claudeText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part : part && typeof part === 'object' && typeof part.text === 'string' ? part.text : '')
    .filter(Boolean).join('\n\n');
}

export async function parseClaudeSession(file) {
  const result = { id: hash(file), cwd: '', origin: '', files: [file], messages: [], warnings: [], startedAt: '', title: '' };
  const seen = new Set(), unsupported = new Set();
  let cwd = '';
  const add = (row, source, role, text, eventId, at) => {
    if (!text) return;
    const time = timestamp(at || row.timestamp);
    if (!time) result.warnings.push({ file, line: source.line, message: '缺少有效时间，记录仅在“全部日期”中显示' });
    const key = eventId ? `${role}:${eventId}` : `${role}:${source.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.messages.push({ eventId: string(eventId), at: time, timeBasis: '消息时间', turn: '', project: cwd || unknownProject,
      role, text, phase: '', source });
    if (!result.startedAt && time) result.startedAt = time;
  };
  const skipTypes = new Set(['permission-mode', 'file-history-snapshot', 'attachment', 'system']);
  await readJsonl(file, (row, source) => {
    const type = string(row.type);
    if (type === 'user' || type === 'assistant') {
      if (typeof row.sessionId === 'string') result.id = row.sessionId;
      cwd = string(row.cwd) || cwd;
      result.cwd ||= cwd;
      if (row.isSidechain === true) result.origin = '子代理';
      const message = row.message && typeof row.message === 'object' ? row.message : {};
      const content = Array.isArray(message.content) ? message.content : [{ type: 'text', text: claudeText(message.content) }];
      for (const part of content) {
        if (typeof part === 'string') { add(row, source, type, part, message.id || row.uuid); continue; }
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'thinking') continue; // 内部推理不纳入日常对话统计
        if (part.type === 'tool_use' || part.type === 'tool_result') {
          const output = part.type === 'tool_result';
          const body = output ? (typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? ''))
            : (typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? ''));
          const preview = Buffer.from(body.slice(0, 1200)).toString('utf8');
          add(row, source, 'tool', `${output ? '执行结果' : `调用 ${string(part.name) || '工具'}`}\n${preview}`,
            part.id || part.tool_use_id || message.id || row.uuid);
        } else if (part.type === 'text' && typeof part.text === 'string') {
          if (type === 'user') {
            const parts = userParts({ content: [part] });
            add(row, source, 'user', parts.user, message.id || row.uuid);
            add(row, source, 'context', parts.context, message.id || row.uuid);
          } else add(row, source, 'assistant', part.text, message.id || row.uuid);
        }
      }
    } else if (type === 'last-prompt') {
      if (typeof row.lastPrompt === 'string') result.title = row.lastPrompt;
      if (typeof row.sessionId === 'string') result.id = row.sessionId;
    } else if (!skipTypes.has(type) && !unsupported.has(type)) {
      unsupported.add(type);
      result.warnings.push({ file, line: source.line, message: `暂不支持的记录类型 ${type || '(缺少类型)'}，未纳入统计` });
    }
  }, result.warnings);
  result.messages.sort((a, b) => a.at.localeCompare(b.at) || a.source.line - b.source.line);
  return result;
}

async function discoverClaude(root, warnings) {
  const files = [];
  async function walk(directory) {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT') warnings.push({ file: directory, message: `目录读取失败：${error.code}` });
      return;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push({ file, kind: 'session' });
    }
  }
  await walk(path.join(root, 'projects'));
  const history = path.join(root, 'history.jsonl');
  try { if ((await stat(history)).isFile()) files.push({ file: history, kind: 'history' }); }
  catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: history, message: `读取失败：${error.code}` }); }
  return files;
}

export class ClaudeStore extends StoreCore {
  constructor({ roots = defaultClaudeRoots(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    super({ roots, timeZone });
    this.provider = 'claude';
  }

  async scan() {
    const warnings = [], files = [];
    for (const root of this.roots) files.push(...await discoverClaude(root, warnings));
    const live = new Set();
    for (const { file, kind } of files) {
      live.add(file);
      let info;
      try { info = await stat(file); }
      catch (error) { warnings.push({ file, message: `读取失败：${error.code}` }); this.cache.delete(file); continue; }
      const signature = `${info.size}:${info.mtimeMs}`;
      if (this.cache.get(file)?.signature === signature) continue;
      let data;
      if (kind === 'session') data = await parseClaudeSession(file);
      else {
        data = { rows: [], warnings: [] };
        await readJsonl(file, (row, source) => data.rows.push({ row, source }), data.warnings);
      }
      this.cache.set(file, { signature, kind, data });
    }
    for (const file of this.cache.keys()) if (!live.has(file)) this.cache.delete(file);
    const sessions = new Map();
    const get = id => {
      if (!sessions.has(id)) sessions.set(id, { id, title: '', cwd: '', origin: '', files: [], messages: [], startedAt: '', provider: 'claude' });
      return sessions.get(id);
    };
    for (const { data } of this.cache.values()) {
      warnings.push(...data.warnings);
      if (data.messages) {
        const session = get(data.id);
        session.cwd ||= data.cwd;
        session.origin ||= data.origin;
        session.startedAt ||= data.startedAt;
        session.title ||= data.title;
        session.files.push(...data.files);
        session.messages.push(...data.messages.map(message => ({ ...message })));
      }
    }
    const historyMatched = new Set(), historySeen = new Set();
    for (const { data } of this.cache.values()) {
      if (data.messages) continue;
      for (const { row, source } of data.rows) {
        const sessionId = row.sessionId;
        const at = timestamp(row.timestamp);
        if (typeof sessionId !== 'string' || typeof row.display !== 'string' || !at) {
          warnings.push({ file: source.file, line: source.line, message: '历史记录字段不完整，已跳过' });
          continue;
        }
        const session = get(sessionId);
        const key = JSON.stringify([session.id, at, row.display]);
        if (historySeen.has(key)) continue;
        historySeen.add(key);
        const match = session.messages.find(message => message.role === 'user' && message.timeBasis !== '历史时间' && message.text === row.display &&
          Math.abs(Date.parse(message.at) - Date.parse(at)) < 3000 && !historyMatched.has(message));
        if (match) historyMatched.add(match);
        else session.messages.push({ eventId: '', at, timeBasis: '历史时间', turn: '', role: 'user',
          project: session.cwd || unknownProject, text: row.display, phase: '', source });
      }
    }
    const sources = new Map();
    for (const session of sessions.values()) {
      const ids = new Set();
      session.messages = session.messages.filter(message => {
        const key = message.eventId ? `${message.role}:${message.eventId}` : `${message.role}:${message.source.id}`;
        if (ids.has(key)) return false;
        ids.add(key);
        message.day = this.day(message.at);
        message.provider = 'claude';
        message.id = `${message.source.id}:${message.role}`;
        sources.set(message.source.id, message.source);
        return true;
      }).sort((a, b) => a.at.localeCompare(b.at) || a.source.line - b.source.line);
      session.coverage = session.files.length ? 'full' : session.messages.length ? 'history' : 'index';
      session.title ||= session.messages.find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 90) || (session.origin === '子代理' ? '子代理会话' : '未命名会话');
    }
    this.sessions = sessions;
    this.sources = sources;
    this.warnings = warnings;
    this.fileCount = files.filter(file => file.kind === 'session').length;
    this.updatedAt = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// VS Code Copilot 数据源：workspaceStorage/globalStorage 中的 chat 会话状态
// 数据来自 state.vscdb 的 ItemTable；历史没有时间戳，也不含 AI 回复正文。
// ---------------------------------------------------------------------------

export function defaultCopilotRoots() {
  const appData = process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming');
  return [path.resolve(process.env.COPILOT_HOME || path.join(appData, 'Code', 'User'))];
}

function decodeDbValue(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
}

function parseStateJson(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}

function folderFromWorkspace(raw) {
  const folder = parseStateJson(raw)?.folder;
  if (typeof folder !== 'string' || !folder) return '';
  try { return fileURLToPath(new URL(folder)); }
  catch { return folder.replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1'); }
}

async function readStateDb(file, warnings) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const values = new Map();
    for (const row of db.prepare('SELECT key, value FROM ItemTable').all()) values.set(row.key, decodeDbValue(row.value));
    return values;
  } catch (error) {
    warnings.push({ file, message: `会话状态读取失败：${error.code || error.message}` });
    return null;
  } finally { db?.close(); }
}

async function discoverCopilot(root, warnings) {
  const files = [], base = path.join(root, 'workspaceStorage');
  let entries = [];
  try { entries = await readdir(base, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: base, message: `目录读取失败：${error.code}` }); }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name), db = path.join(dir, 'state.vscdb');
    try { if ((await stat(db)).isFile()) files.push({ db, workspace: dir, workspaceId: entry.name }); }
    catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: db, message: `读取失败：${error.code}` }); }
  }
  const globalDb = path.join(root, 'globalStorage', 'state.vscdb');
  try {
    if ((await stat(globalDb)).isFile()) files.push({ db: globalDb, workspace: '', workspaceId: 'global' });
  } catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: globalDb, message: `读取失败：${error.code}` }); }
  return files;
}

export class CopilotStore extends StoreCore {
  constructor({ roots = defaultCopilotRoots(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    super({ roots, timeZone });
    this.provider = 'copilot';
  }

  async scan() {
    const warnings = [], files = [];
    for (const root of this.roots) files.push(...await discoverCopilot(root, warnings));
    const sessions = new Map(), sources = new Map();
    const seenSessionIds = new Set(), seenHistory = new Set();
    const getSession = id => {
      if (!sessions.has(id)) sessions.set(id, { id, title: '', cwd: '', origin: '', files: [], messages: [], startedAt: '', provider: 'copilot' });
      return sessions.get(id);
    };
    let dbCount = 0;
    for (const { db, workspace, workspaceId } of files) {
      const values = await readStateDb(db, warnings);
      if (!values) continue;
      dbCount++;
      let project = '';
      if (workspace) {
        try { project = folderFromWorkspace(await readFile(path.join(workspace, 'workspace.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: db, message: `工作区路径读取失败：${error.code}` }); }
      }
      const index = parseStateJson(values.get('chat.ChatSessionStore.index'));
      const entries = index?.entries && typeof index.entries === 'object' ? Object.values(index.entries) : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || typeof entry.sessionId !== 'string') continue;
        if (entry.sessionId.startsWith('claude-code:')) continue; // 交给 Claude 数据源，避免重复统计
        if (seenSessionIds.has(entry.sessionId)) continue;
        seenSessionIds.add(entry.sessionId);
        const created = Number(entry.timing?.created), last = Number(entry.lastMessageDate);
        const session = getSession(`${workspaceId}:${entry.sessionId}`);
        session.cwd ||= project;
        session.title ||= string(entry.title).slice(0, 90);
        session.startedAt ||= timestamp(created);
        if (Number.isFinite(last) || Number.isFinite(created)) session.lastMessageDate ||= timestamp(last || created);
      }
      const history = parseStateJson(values.get('memento/interactive-session'));
      const items = Array.isArray(history?.history?.copilot) ? history.history.copilot : [];
      let duplicates = 0, noTime = 0;
      for (const [i, item] of items.entries()) {
        const text = typeof item === 'string' ? item : string(item?.inputText);
        if (!text.trim()) continue;
        const key = text.trim();
        if (seenHistory.has(key)) { duplicates++; continue; }
        seenHistory.add(key);
        const at = timestamp(item && typeof item === 'object' ? (item.timestamp || item.date || item.created) : undefined);
        if (!at) noTime++;
        const raw = typeof item === 'string' ? item : JSON.stringify(item);
        const source = { id: hash(`${db}:history:${i}`), file: db, line: i + 1, offset: 0, bytes: Buffer.byteLength(raw), text: raw };
        const session = getSession(`${workspaceId}:history`);
        session.cwd ||= project;
        session.title ||= 'Copilot 指令历史';
        session.messages.push({ eventId: '', at, timeBasis: at ? '记录时间' : '历史输入（无时间戳）', turn: '',
          role: 'user', project: project || unknownProject, text, phase: '', source, provider: 'copilot' });
      }
      if (duplicates) warnings.push({ file: db, message: `${duplicates} 条重复的 Copilot 指令历史已合并` });
      if (noTime) warnings.push({ file: db, message: `${noTime} 条指令历史没有时间戳，仅在“全部日期”显示` });
    }
    for (const session of sessions.values()) {
      const ids = new Set();
      session.messages = session.messages.filter(message => {
        if (ids.has(message.source.id)) return false;
        ids.add(message.source.id);
        message.day = this.day(message.at);
        message.id = `${message.source.id}:${message.role}`;
        sources.set(message.source.id, message.source);
        return true;
      }).sort((a, b) => a.at.localeCompare(b.at) || a.source.line - b.source.line);
      session.coverage = session.messages.length ? 'history' : 'index';
      session.title ||= session.messages.find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 90) || '未命名的 Copilot 会话';
    }
    if (dbCount) warnings.push({ file: this.roots.join(', '), message: 'VS Code Copilot 数据只保留会话索引与用户指令历史，未找到 AI 回复正文；该源不产生回复统计' });
    this.sessions = sessions;
    this.sources = sources;
    this.warnings = warnings;
    this.fileCount = dbCount;
    this.updatedAt = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// Marvis 数据源：~/.marvis/database/data.db 的 conversations + messages（MARVIS_HOME 覆盖）
// 只以 readOnly 打开对话库，不读取凭据与其他数据库；正文一律作为不可信纯文本，
// 工具输出仅索引前 1200 字符，完整原文通过“查看源记录”读取。
// ---------------------------------------------------------------------------

export function defaultMarvisRoots() {
  return [path.resolve(process.env.MARVIS_HOME || path.join(homedir(), '.marvis'))];
}

function marvisDbFile(root) {
  return path.join(root, 'database', 'data.db');
}

async function readMarvisDb(file, warnings) {
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const conversations = db.prepare('SELECT conversation_id, title, created_at, updated_at, status, metadata FROM conversations').all();
    const messages = db.prepare('SELECT message_id, conversation_id, role, content, tool_name, message_seq, created_at FROM messages ORDER BY conversation_id, message_seq').all();
    return { conversations, messages };
  } catch (error) {
    warnings.push({ file, message: `Marvis 对话库读取失败：${error.code || error.message}` });
    return null;
  } finally { db?.close(); }
}

export class MarvisStore extends StoreCore {
  constructor({ roots = defaultMarvisRoots(), timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
    super({ roots, timeZone });
    this.provider = 'marvis';
  }

  async scan() {
    const warnings = [], sessions = new Map(), sources = new Map();
    let dbCount = 0, skipped = 0, noTime = 0;
    for (const root of this.roots) {
      const db = marvisDbFile(root);
      try { if (!(await stat(db)).isFile()) continue; }
      catch (error) { if (error.code !== 'ENOENT') warnings.push({ file: db, message: `读取失败：${error.code}` }); continue; }
      const data = await readMarvisDb(db, warnings);
      if (!data) continue;
      dbCount++;
      const meta = new Map();
      for (const conv of data.conversations) {
        const id = string(conv.conversation_id);
        if (!id) continue;
        meta.set(id, { title: string(conv.title), created: timestamp(conv.created_at), updated: timestamp(conv.updated_at) });
      }
      const getSession = id => {
        if (!sessions.has(id)) {
          const info = meta.get(id) || {};
          sessions.set(id, { id, title: string(info.title).slice(0, 90), cwd: '', origin: '', files: [db],
            messages: [], startedAt: info.created || info.updated || '', provider: 'marvis' });
        }
        return sessions.get(id);
      };
      for (const id of meta.keys()) getSession(id); // 没有消息的会话仍按索引保留
      const seen = new Set();
      for (const row of data.messages) {
        const role = string(row.role);
        if (!['user', 'assistant', 'tool'].includes(role)) continue;
        const rawText = decodeDbValue(row.content);
        if (!rawText.trim()) { skipped++; continue; } // 空正文（如工具调用中的 assistant 占位）不纳入统计
        const mid = string(row.message_id);
        const eventId = mid || `${string(row.conversation_id)}:${string(row.message_seq)}`;
        if (seen.has(eventId)) continue;
        seen.add(eventId);
        const at = timestamp(row.created_at);
        if (!at) noTime++;
        const seq = Number.isInteger(row.message_seq) ? row.message_seq : 0;
        const source = { id: hash(`${db}:msg:${eventId}`), file: db, line: seq + 1, offset: 0,
          bytes: Buffer.byteLength(rawText), text: rawText };
        let text = rawText;
        if (role === 'tool') {
          const tool = string(row.tool_name);
          const preview = Buffer.from(rawText.slice(0, 1200)).toString('utf8');
          text = `${tool ? `调用 ${tool}` : '工具执行'}\n${preview}`;
        }
        const session = getSession(string(row.conversation_id));
        session.messages.push({ eventId, at, timeBasis: at ? '消息时间' : '缺少时间',
          turn: '', project: unknownProject, role, text, phase: '', source, provider: 'marvis' });
      }
    }
    for (const session of sessions.values()) {
      session.messages.sort((a, b) => a.source.line - b.source.line || a.at.localeCompare(b.at));
      const ids = new Set();
      session.messages = session.messages.filter(message => {
        if (ids.has(message.eventId)) return false;
        ids.add(message.eventId);
        message.day = this.day(message.at);
        message.id = `${message.source.id}:${message.role}`;
        sources.set(message.source.id, { ...message.source, provider: 'marvis' });
        return true;
      });
      session.coverage = session.messages.length ? 'full' : 'index';
      session.title ||= session.messages.find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 90) || '未命名会话';
      session.lastMessageDate = session.messages.at(-1)?.at || session.startedAt;
    }
    if (dbCount) {
      warnings.push({ file: this.roots.join(', '), message: 'Marvis 对话来自本机 SQLite，仅以 readOnly 打开，不读取凭据与其他数据库' });
      if (skipped) warnings.push({ file: 'data.db', message: `${skipped} 条空正文消息已跳过，未纳入统计` });
      if (noTime) warnings.push({ file: 'data.db', message: `${noTime} 条消息缺少有效时间，仅在“全部日期”中显示` });
    }
    this.sessions = sessions;
    this.sources = sources;
    this.warnings = warnings;
    this.fileCount = dbCount;
    this.updatedAt = new Date().toISOString();
  }
}

// ---------------------------------------------------------------------------
// 组合数据源：统一 Codex / Claude Code / VS Code Copilot / Marvis 的查询入口
// ---------------------------------------------------------------------------

export class AggregateStore extends StoreCore {
  constructor({ timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, stores } = {}) {
    super({ timeZone });
    this.codex = stores?.codex || new CodexStore({ timeZone });
    this.claude = stores?.claude || new ClaudeStore({ timeZone });
    this.copilot = stores?.copilot || new CopilotStore({ timeZone });
    this.marvis = stores?.marvis || new MarvisStore({ timeZone });
    this.children = [['codex', this.codex], ['claude', this.claude], ['copilot', this.copilot], ['marvis', this.marvis]];
  }

  async scan() {
    await Promise.all(this.children.map(([, store]) => store.refresh()));
    const sessions = new Map(), sources = new Map(), warnings = [];
    let fileCount = 0;
    for (const [provider, store] of this.children) {
      fileCount += store.fileCount || 0;
      warnings.push(...store.warnings.map(warning => ({ ...warning, provider })));
      const remap = source => {
        const id = provider === 'codex' ? source.id : `${provider}:${source.id}`;
        sources.set(id, { ...source, id, provider });
        return id;
      };
      for (const session of store.sessions.values()) {
        const id = provider === 'codex' ? session.id : `${provider}:${session.id}`;
        const messages = session.messages.map(message => ({ ...message, provider: message.provider || provider, source: { ...message.source } }));
        for (const message of messages) message.source.id = remap(message.source);
        sessions.set(id, { ...session, id, provider, messages });
      }
    }
    this.sessions = sessions;
    this.sources = sources;
    this.warnings = warnings;
    this.fileCount = fileCount;
    this.roots = this.children.flatMap(([, store]) => store.roots || []);
    this.updatedAt = new Date().toISOString();
  }
}
