import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexStore, ClaudeStore, CopilotStore, MarvisStore, AggregateStore, parseClaudeSession, parseSession } from '../lib/records.mjs';

const filters = extra => ({ date: '', q: '', project: '', role: 'conversation', focus: '', provider: '', offset: 0, ...extra });
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const jsonRow = (type, payload, timestamp = '2026-11-26T08:00:00Z') => ({ type, payload, timestamp });

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { /* 无 flag 的旧 Node，Copilot 测试会跳过 */ }

async function claudeFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'aicw-claude-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'projects', 'proj');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 's.jsonl');
  const base = { sessionId: 'claude-session', cwd: 'C:\\work\\proj', timestamp: '2026-11-26T08:00:00Z' };
  await writeFile(file, lines([
    { ...base, type: 'permission-mode', permissionMode: 'default' },
    { ...base, type: 'user', uuid: 'u1', message: { id: 'u1', role: 'user', content: '修复登录 bug' } },
    { ...base, type: 'assistant', uuid: 'a1', message: { id: 'a1', role: 'assistant', content: [
      { type: 'thinking', thinking: '内部推理不应统计' },
      { type: 'text', text: '已完成修复' },
      { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'a.js' } },
    ] } },
    { ...base, type: 'user', uuid: 'r1', message: { id: 'r1', role: 'user', content: [{ type: 'tool_result', content: '结果内容' }] } },
    { ...base, type: 'last-prompt', lastPrompt: '会话标题' },
  ]));
  await writeFile(path.join(root, 'history.jsonl'), lines([
    { display: '历史指令', sessionId: 'claude-session', timestamp: '2026-11-26T08:00:00Z', project: 'C:\\work\\proj' },
    { display: '历史指令', sessionId: 'claude-session', timestamp: '2026-11-26T08:00:00Z', project: 'C:\\work\\proj' },
  ]));
  return { root, file, store: new ClaudeStore({ roots: [root], timeZone: 'Asia/Shanghai' }) };
}

async function copilotFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'aicw-copilot-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = path.join(root, 'workspaceStorage', 'ws1');
  await mkdir(ws, { recursive: true });
  await mkdir(path.join(root, 'globalStorage'), { recursive: true });
  await writeFile(path.join(ws, 'workspace.json'), JSON.stringify({ folder: 'file:///C:/work/copilot-proj' }));
  const db = new sqlite.DatabaseSync(path.join(ws, 'state.vscdb'));
  db.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value BLOB)');
  const put = (key, value) => db.prepare('INSERT INTO ItemTable(key,value) VALUES(?,?)').run(key, Buffer.from(value, 'utf8'));
  put('chat.ChatSessionStore.index', JSON.stringify({ version: 1, entries: {
    s1: { sessionId: 's1', title: 'Copilot 会话', lastMessageDate: Date.parse('2026-11-26T08:00:00Z'), timing: { created: Date.parse('2026-11-25T08:00:00Z') } },
    'claude-code:/skip': { sessionId: 'claude-code:/skip', title: '不属于 Copilot' },
  } }));
  put('memento/interactive-session', JSON.stringify({ history: { copilot: [
    { inputText: '带时间的指令', timestamp: Date.parse('2026-11-26T07:00:00Z') },
    { inputText: '没有时间的指令' },
    { inputText: '带时间的指令' },
  ] } }));
  db.close();
  return { root, store: new CopilotStore({ roots: [root], timeZone: 'Asia/Shanghai' }) };
}

async function marvisFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'aicw-marvis-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'database');
  await mkdir(dir, { recursive: true });
  const db = new sqlite.DatabaseSync(path.join(dir, 'data.db'));
  db.exec('CREATE TABLE conversations(conversation_id TEXT, user_id TEXT, title TEXT, status TEXT, metadata TEXT, created_at TEXT, updated_at TEXT, project_id INTEGER)');
  db.exec('CREATE TABLE messages(message_id TEXT, conversation_id TEXT, response_id TEXT, role TEXT, content TEXT, tool_calls TEXT, tool_call_id TEXT, tool_name TEXT, message_seq INTEGER, event_seq_anchor INTEGER, metadata TEXT, created_at TEXT)');
  const putConv = db.prepare('INSERT INTO conversations(conversation_id,title,status,created_at,updated_at) VALUES(?,?,?,?,?)');
  putConv.run('mv1', '整理 Marvis 文档', 'completed', '2026-11-26T08:00:00', '2026-11-26T08:10:00');
  putConv.run('mv2', '空会话', 'in_progress', '2026-11-27T08:00:00+00:00', '2026-11-27T08:00:00+00:00');
  const putMsg = db.prepare('INSERT INTO messages(message_id,conversation_id,role,content,tool_name,message_seq,created_at) VALUES(?,?,?,?,?,?,?)');
  // 故意乱序插入（seq 5 先于 seq 1），验证按 message_seq 排序
  putMsg.run('m5', 'mv1', 'user', '最后一条指令', null, 5, '2026-11-26T08:09:00');
  putMsg.run('m1', 'mv1', 'user', '整理 docs 目录', null, 1, '2026-11-26T08:00:00.149220');
  putMsg.run('m2', 'mv1', 'assistant', null, null, 2, '2026-11-26T08:01:00'); // 空正文，跳过
  putMsg.run('m3', 'mv1', 'assistant', '已完成整理', null, 3, '2026-11-26T08:02:00.643080600+00:00');
  putMsg.run('m4', 'mv1', 'tool', '文件内容片段', 'read_file', 4, '2026-11-26T08:03:00Z');
  putMsg.run('mx', 'mv1', 'assistant', '带时区纳秒的回复', null, 6, '2026-11-27T00:44:30.183042600+00:00');
  putMsg.run('mo', 'orphan', 'user', '孤立会话消息', null, 0, '2026-11-26T08:00:00');
  db.close();
  return { root, store: new MarvisStore({ roots: [root], timeZone: 'Asia/Shanghai' }) };
}

async function codexFixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'aicw-codex-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'sessions'));
  await writeFile(path.join(root, 'sessions', 'a.jsonl'), lines([
    jsonRow('session_meta', { id: 'cx1', cwd: 'C:\\work\\codex', source: 'cli' }),
    jsonRow('response_item', { id: 'cu1', type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex 指令' }] }, '2026-11-26T08:00:00Z'),
    jsonRow('response_item', { id: 'ca1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex 回复' }] }, '2026-11-26T08:01:00Z'),
  ]));
  return new CodexStore({ roots: [root], timeZone: 'Asia/Shanghai' });
}

test('Claude session keeps user/assistant/tool roles, skips thinking and tags provider', async t => {
  const { file, store } = await claudeFixture(t);
  const parsed = await parseClaudeSession(file);
  assert.equal(parsed.id, 'claude-session');
  assert.equal(parsed.cwd, 'C:\\work\\proj');
  assert.equal(parsed.title, '会话标题');
  assert.equal(parsed.messages.some(m => m.text.includes('内部推理')), false);
  assert.ok(parsed.messages.some(m => m.role === 'user' && m.text === '修复登录 bug'));
  assert.ok(parsed.messages.some(m => m.role === 'assistant' && m.text === '已完成修复'));
  assert.ok(parsed.messages.some(m => m.role === 'tool' && m.text.includes('Read')));
  assert.ok(parsed.messages.some(m => m.role === 'tool' && m.text.includes('结果内容')));
  await store.refresh();
  assert.equal(store.detail('claude-session', filters()).messages.every(m => m.provider === 'claude'), true);
  assert.equal(store.overview(filters()).providers.find(p => p.id === 'claude').prompts, 2);
  assert.equal(store.overview(filters()).providers.find(p => p.id === 'claude').replies, 1);
  assert.equal(store.overview(filters()).providers.find(p => p.id === 'claude').sessions, 1);
});

test('Copilot reads chat state read-only, keeps index and history, invents no replies', async t => {
  if (!sqlite) return t.skip('node:sqlite 不可用');
  const { store } = await copilotFixture(t);
  await store.refresh();
  assert.equal(store.detail('ws1:s1', filters()).coverage, 'index');
  assert.equal(store.detail('ws1:s1', filters()).total, 0);
  assert.equal(store.detail('ws1:history', filters()).total, 2);
  const messages = store.detail('ws1:history', filters()).messages;
  assert.equal(messages.every(m => m.role === 'user' && m.provider === 'copilot'), true);
  assert.equal(messages.some(m => m.role === 'assistant'), false);
  assert.ok(messages.some(m => m.day === '2026-11-26' && m.timeBasis === '记录时间'));
  assert.ok(messages.some(m => m.day === '' && m.timeBasis === '历史输入（无时间戳）'));
  const source = store.sources.get(messages[0].source.id);
  assert.match(source.text, /inputText/);
  assert.ok(store.warnings.some(w => /没有时间戳/.test(w.message)));
  assert.ok(store.warnings.some(w => /未找到 AI 回复正文/.test(w.message)));
  assert.equal(store.overview(filters({ date: '2026-11-26' })).stats.prompts, 1);
  assert.equal(store.overview(filters()).stats.prompts, 2);
});

test('Marvis reads SQLite read-only, orders by message_seq, skips empty replies and tags provider', async t => {
  if (!sqlite) return t.skip('node:sqlite 不可用');
  const { store } = await marvisFixture(t);
  await store.refresh();
  assert.equal(store.sessions.has('mv1'), true);
  assert.equal(store.sessions.has('mv2'), true); // 没有消息的会话仍按索引保留
  assert.equal(store.sessions.has('orphan'), true);
  const detail = store.detail('mv1', filters({ role: 'all' }));
  assert.equal(detail.provider, 'marvis');
  assert.equal(detail.total, 5); // m2 空正文被跳过
  assert.deepEqual(detail.messages.map(m => m.text), [
    '整理 docs 目录', '已完成整理', '调用 read_file\n文件内容片段', '最后一条指令', '带时区纳秒的回复',
  ]);
  assert.ok(detail.messages.every(m => m.provider === 'marvis' && m.project === '未知项目'));
  assert.equal(detail.messages.find(m => m.eventId === 'm1').day, '2026-11-26');
  assert.equal(detail.messages.find(m => m.eventId === 'mx').day, '2026-11-27'); // 带时区纳秒时间按上海时区归日
  const source = store.sources.get(detail.messages.find(m => m.eventId === 'm4').source.id);
  assert.equal(source.text, '文件内容片段'); // /api/source 返回原始正文（不可信纯文本）
  assert.ok(store.warnings.some(w => /空正文消息已跳过/.test(w.message)));
  const breakdown = store.overview(filters()).providers.find(p => p.id === 'marvis');
  assert.equal(breakdown.sessions, 3);
  assert.equal(breakdown.prompts, 3);
  assert.equal(breakdown.replies, 2);
  // 只读：扫描后数据库行数不变
  const check = new sqlite.DatabaseSync(path.join(store.roots[0], 'database', 'data.db'), { readOnly: true });
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 7);
  check.close();
});

test('aggregate store keeps Codex numbers intact and supports provider filtering', async t => {
  if (!sqlite) return t.skip('node:sqlite 不可用');
  const codex = await codexFixture(t);
  const claude = (await claudeFixture(t)).store;
  const copilot = (await copilotFixture(t)).store;
  const marvis = (await marvisFixture(t)).store;
  const store = new AggregateStore({ timeZone: 'Asia/Shanghai', stores: { codex, claude, copilot, marvis } });
  await store.refresh();
  const baseline = codex.overview(filters());
  const codexOnly = store.overview(filters({ provider: 'codex' }));
  assert.deepEqual(codexOnly.stats, baseline.stats);
  assert.deepEqual(codexOnly.coverage, baseline.coverage);
  assert.equal(store.overview(filters()).providers.map(p => p.id).join(','), 'codex,claude,copilot,marvis');
  assert.equal(store.overview(filters({ provider: 'claude' })).stats.prompts, 2);
  assert.equal(store.overview(filters({ provider: 'copilot' })).stats.prompts, 2);
  assert.equal(store.overview(filters({ provider: 'marvis' })).stats.prompts, 3);
  assert.equal(store.overview(filters({ provider: 'codex' })).total, baseline.total);
  assert.ok(store.sessions.has('cx1'));
  assert.ok(store.sessions.has('claude:claude-session'));
  assert.ok(store.sessions.has('copilot:ws1:history'));
  assert.ok(store.sessions.has('marvis:mv1'));
  assert.ok([...store.sources.keys()].some(id => id.startsWith('claude:')));
  assert.ok([...store.sources.keys()].some(id => id.startsWith('copilot:')));
  assert.ok([...store.sources.keys()].some(id => id.startsWith('marvis:')));
  const claudeDetail = store.detail('claude:claude-session', filters());
  assert.equal(claudeDetail.provider, 'claude');
  assert.ok(claudeDetail.messages.every(m => m.source.id.startsWith('claude:')));
  const copilotDetail = store.detail('copilot:ws1:history', filters());
  assert.ok(copilotDetail.messages.every(m => m.source.id.startsWith('copilot:')));
  const marvisDetail = store.detail('marvis:mv1', filters({ role: 'all' }));
  assert.equal(marvisDetail.provider, 'marvis');
  assert.ok(marvisDetail.messages.every(m => m.source.id.startsWith('marvis:')));
  assert.ok(store.warnings.some(w => w.provider === 'copilot'));
  assert.ok(store.warnings.some(w => w.provider === 'marvis'));
});
