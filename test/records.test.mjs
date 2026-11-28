import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexStore, dayFormatter, parseSession } from '../lib/records.mjs';

const record = (type, payload, timestamp = '2026-11-26T08:00:00Z') => ({ type, payload, timestamp });
const meta = (id = 's1', cwd = 'C:\\work\\one') => record('session_meta', { id, cwd, source: 'cli' });
const message = (id, role, text, at, extra = {}) => record('response_item', { id, type: 'message', role, content: [{ type: 'input_text', text }], ...extra }, at);
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function fixture(t, rows = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-journal-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'sessions'));
  const file = path.join(root, 'sessions', 'rollout-old-date.jsonl');
  await writeFile(file, lines(rows));
  return { root, file, store: new CodexStore({ roots: [root], timeZone: 'Asia/Shanghai' }) };
}

const filters = extra => ({ date: '', q: '', project: '', role: 'conversation', focus: '', offset: 0, ...extra });

test('local days use message time, cross midnight and retain resumed old files', async t => {
  const { store } = await fixture(t, [meta(),
    message('u1', 'user', '昨天的指令', '2026-11-25T15:59:59Z'),
    message('u2', 'user', '今天继续', '2026-11-25T16:00:00Z'),
    message('u3', 'user', '原始时间', '2026-11-26T20:00:00Z', { internal_chat_message_metadata_passthrough: { create_time: Date.parse('2026-11-25T15:30:00Z') / 1000 } }),
    message('a1', 'assistant', '完成修改，尚未验证', '2026-11-26T01:00:00Z')]);
  await store.refresh();
  const today = store.overview(filters({ date: '2026-11-26' }));
  assert.equal(today.stats.prompts, 1);
  assert.equal(today.stats.replies, 1);
  assert.equal(store.overview(filters({ date: '2026-11-25' })).stats.prompts, 2);
  const ny = dayFormatter('America/New_York');
  assert.equal(ny('2026-03-08T04:59:00Z'), '2026-03-07');
  assert.equal(ny('2026-03-08T07:01:00Z'), '2026-03-08');
});

test('provenance separates injected context, preserving explicit user text and mixed content', async t => {
  const { file } = await fixture(t, [meta(),
    message('env', 'user', '# AGENTS.md instructions\n规则'),
    message('mixed', 'user', '', undefined, { content: [{ type: 'input_text', text: '<environment_context>环境</environment_context>' }, { type: 'input_text', text: '修复登录 bug' }],
      internal_chat_message_metadata_passthrough: { content_item_metadata: [{ provenance: { type: 'harness' } }, { provenance: { type: 'user' } }] } }),
    message('literal', 'user', '# AGENTS.md instructions 是我要编辑的标题', undefined, { internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } }),
    message('system', 'developer', '内部配置')]);
  const result = await parseSession(file);
  assert.equal(result.messages.filter(m => m.role === 'user').length, 2);
  assert.equal(result.messages.filter(m => m.role === 'context').length, 2);
  assert.equal(result.messages.some(m => m.role === 'developer'), false);
  assert.equal(result.messages.find(m => m.eventId === 'mixed' && m.role === 'user').text, '修复登录 bug');
});

test('replay IDs and event mirrors deduplicate without collapsing repeated requests', async t => {
  const raw = message('u1', 'user', '再试一次', '2026-11-26T08:00:00Z');
  const { file } = await fixture(t, [meta(), record('turn_context', { turn_id: 't1' }), raw, raw,
    record('event_msg', { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', id: 'mirror1', content: [{ type: 'text', text: '再试一次' }] } }),
    record('turn_context', { turn_id: 't2' }), message('u2', 'user', '再试一次', '2026-11-26T08:10:00Z'),
    record('event_msg', { type: 'user_message', message: '再试一次' }, '2026-11-26T08:10:00Z'),
    record('event_msg', { type: 'agent_message', message: '旧格式回复' }, '2026-11-26T08:11:00Z'),
    record('compacted', { replacement_history: [raw.payload], message: 'summary' })]);
  const result = await parseSession(file);
  assert.equal(result.messages.filter(m => m.role === 'user').length, 2);
  assert.equal(result.messages.filter(m => m.role === 'assistant').length, 1);
});

test('project follows turn directory; unknown project and invalid time stay visible', async t => {
  const { store } = await fixture(t, [meta('s1', ''), message('u1', 'user', '无目录'),
    record('turn_context', { cwd: 'C:\\work\\two' }), message('u2', 'user', '新项目'),
    message('u3', 'assistant', '没有时间', 'bad')]);
  await store.refresh();
  assert.equal(store.overview(filters()).projects.length, 2);
  assert.equal(store.detail('s1', filters({ project: 'C:\\work\\two' })).total, 2);
  assert.equal(store.detail('s1', filters({ date: '2026-11-26' })).total, 2);
  assert.match(store.warnings[0].message, /时间/);
});

test('malformed lines and incomplete UTF-8 tails recover after append, sources preserve bytes', async t => {
  const { file, store } = await fixture(t, [meta(), message('u1', 'user', '你好，世界')]);
  const pending = Buffer.from(JSON.stringify(message('u2', 'user', '追加中文内容')));
  const cut = pending.indexOf(Buffer.from('中')) + 1;
  await appendFile(file, Buffer.concat([Buffer.from('{bad}\n'), pending.subarray(0, cut)]));
  await store.refresh();
  assert.equal(store.overview(filters()).stats.prompts, 1);
  assert.equal(store.warnings.length, 2);
  await appendFile(file, Buffer.concat([pending.subarray(cut), Buffer.from('\n')]));
  await store.refresh();
  assert.equal(store.overview(filters()).stats.prompts, 2);
  assert.equal(store.warnings.length, 1);
  const entry = store.detail('s1', filters()).messages.find(m => m.eventId === 'u2');
  const bytes = await readFile(file);
  assert.equal(JSON.parse(bytes.subarray(entry.source.offset, entry.source.offset + entry.source.bytes)).payload.content[0].text, '追加中文内容');
});

test('archived sessions, history-only and index-only sessions included; history merges once', async t => {
  const rows = [meta(), message('u1', 'user', '重复指令')];
  const { root, store } = await fixture(t, rows);
  await mkdir(path.join(root, 'archived_sessions'));
  await writeFile(path.join(root, 'archived_sessions', 'copy.jsonl'), lines(rows));
  await writeFile(path.join(root, 'archived_sessions', 'older.jsonl'), lines([meta('archived'), message('u2', 'user', '归档') ]));
  await writeFile(path.join(root, 'history.jsonl'), lines([
    { session_id: 's1', ts: 1795680000, text: '重复指令' },
    { session_id: 'history', ts: 1795680000, text: '历史记录' },
    { session_id: 'history', ts: 1795680060, text: '历史记录' },
    { session_id: 'history', ts: 1795680060, text: '历史记录' },
  ]));
  await writeFile(path.join(root, 'session_index.jsonl'), lines([{ id: 'index', thread_name: '正文缺失' }, { id: 's1', thread_name: '登录修复' }]));
  await store.refresh();
  const all = store.overview(filters());
  assert.deepEqual(all.coverage, { total: 4, files: 3, full: 2, history: 1, index: 1 });
  assert.equal(all.stats.prompts, 4);
  assert.equal(store.detail('history', filters()).total, 2);
  assert.equal(store.detail('s1', filters()).title, '登录修复');
  assert.equal(store.detail('index', filters()).coverage, 'index');
});

test('search and clues filter literal original messages; source files stay unchanged', async t => {
  const { file, store } = await fixture(t, [meta(),
    message('u1', 'user', '<script>alert(1)</script> 登录 BUG'),
    message('a1', 'assistant', '已修复，待验证'), message('a2', 'assistant', '普通回复')]);
  const before = await readFile(file);
  await store.refresh();
  assert.equal(store.overview(filters({ q: 'bug' })).stats.prompts, 1);
  assert.equal(store.overview(filters({ focus: 'bugs' })).stats.replies, 1);
  assert.equal(store.detail('s1', filters({ focus: 'pending' })).total, 1);
  assert.match(store.detail('s1', filters()).messages[0].text, /<script>/);
  assert.deepEqual(await readFile(file), before);
});

test('a child keeps its own identity and inherited parent messages are context', async t => {
  const rows = [
    { ...meta('child'), ordinal: 0, payload: { ...meta('child').payload, source: { subagent: {} }, subagent_history_start_ordinal: 4 } },
    { ...meta('parent'), ordinal: 1 },
    { ...message('parent-user', 'user', '父会话请求'), ordinal: 2 },
    { ...message('parent-reply', 'assistant', '父会话回复'), ordinal: 3 },
    { ...message('child-reply', 'assistant', '子代理回复'), ordinal: 4 },
  ];
  const { file } = await fixture(t, rows);
  const result = await parseSession(file);
  assert.equal(result.id, 'child');
  assert.equal(result.origin, '子代理');
  assert.equal(result.messages.filter(m => m.role === 'context').length, 2);
  assert.equal(result.messages.filter(m => m.role === 'assistant').length, 1);
});

test('partial transcripts do not swallow equal instructions from a different day', async t => {
  const { root, store } = await fixture(t, [meta(), message('new', 'user', '继续', '2026-11-26T08:00:00Z')]);
  await writeFile(path.join(root, 'history.jsonl'), lines([
    { session_id: 's1', ts: Date.parse('2026-11-25T08:00:00Z') / 1000, text: '继续' },
    { session_id: 's1', ts: Date.parse('2026-11-26T08:00:00Z') / 1000, text: '继续' },
  ]));
  await store.refresh();
  assert.equal(store.overview(filters({ date: '2026-11-25' })).stats.prompts, 1);
  assert.equal(store.overview(filters({ date: '2026-11-26' })).stats.prompts, 1);
});

test('empty roots return an empty usable library; refresh discovers new files and removes vanished ones', async t => {
  const { root, file, store } = await fixture(t, [meta(), message('u1', 'user', '一条指令')]);
  await store.refresh();
  assert.equal(store.overview(filters()).stats.prompts, 1);
  await rm(file);
  await store.refresh();
  assert.equal(store.overview(filters()).coverage.total, 0);
  await writeFile(path.join(root, 'sessions', 'new.jsonl'), lines([meta('new'), message('u2', 'user', '新会话')]));
  await store.refresh();
  assert.equal(store.overview(filters()).coverage.total, 1);
  const empty = new CodexStore({ roots: [path.join(root, 'missing')], timeZone: 'UTC' });
  await empty.refresh();
  assert.equal(empty.overview(filters()).total, 0);
});

test('unknown formats are reported and pagination does not drop messages', async t => {
  const { store } = await fixture(t, [meta(), record('future_record', { value: 'new schema' }),
    ...Array.from({ length: 75 }, (_, i) => message(`u${i}`, 'user', `指令 ${i}`))]);
  await store.refresh();
  assert.match(store.warnings[0].message, /future_record/);
  const first = store.detail('s1', filters()), second = store.detail('s1', filters({ offset: 60 }));
  assert.equal(first.total, 75);
  assert.equal(first.messages.length, 60);
  assert.equal(second.messages.length, 15);
  assert.equal(new Set([...first.messages, ...second.messages].map(m => m.id)).size, 75);
});
