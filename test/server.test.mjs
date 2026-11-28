import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../server.mjs';
import { CodexStore } from '../lib/records.mjs';

test('local API serves indexed data with safe source access and rejects cross-site requests', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-journal-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'sessions'));
  const raw = [{ type: 'session_meta', payload: { id: 'test-session', cwd: 'test' } },
    { timestamp: '2026-11-26T08:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', id: 'u1', content: [{ type: 'input_text', text: '测试原文 <script>bad()</script>' }] } }];
  await writeFile(path.join(root, 'sessions', 'test.jsonl'), raw.map(JSON.stringify).join('\n') + '\n');
  const app = createApp(new CodexStore({ roots: [root], timeZone: 'Asia/Shanghai' }));
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); }));
  const base = `http://127.0.0.1:${app.address().port}`;
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await home.text(), /工作留痕/);
  const overview = await (await fetch(`${base}/api/overview?date=2026-11-26`)).json();
  assert.equal(overview.stats.prompts, 1);
  const detail = await (await fetch(`${base}/api/session?id=test-session`)).json();
  assert.match(detail.messages[0].text, /<script>/);
  const source = await fetch(`${base}/api/source?id=${encodeURIComponent(detail.messages[0].source.id)}`);
  assert.match(source.headers.get('content-type'), /text\/plain/);
  assert.deepEqual(JSON.parse(await source.text()), raw[1]);
  assert.equal((await fetch(`${base}/api/source?id=../../auth.json`)).status, 404);
  assert.equal((await fetch(`${base}/auth.json`)).status, 404);
  assert.equal((await fetch(`${base}/api/overview?date=2026-02-30`)).status, 400);
  assert.equal((await fetch(`${base}/api/overview?offset=-1`)).status, 400);
  assert.equal((await fetch(`${base}/api/overview?role=invalid`)).status, 400);
  assert.equal((await fetch(`${base}/api/overview`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${base}/api/overview`, { headers: { origin: 'https://example.com' } })).status, 403);
  assert.equal((await fetch(`${base}/api/overview`, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const hostileHost = await new Promise((resolve, reject) => {
    const req = request(`${base}/api/overview`, { headers: { host: 'example.com' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(hostileHost, 403);
});

test('report endpoint validates the period and keeps AI generation server-side', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'codex-journal-report-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'sessions'));
  await writeFile(path.join(root, 'sessions', 'test.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id: 'report-session', cwd: 'test' } }) + '\n');
  const calls = [];
  const app = createApp(new CodexStore({ roots: [root], timeZone: 'Asia/Shanghai' }), {
    reportGenerator: async (store, options) => { calls.push(options); return { report: '# 测试报告', period: options, source: { messageCount: 1 } }; },
  });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve); }));
  const base = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(`${base}/api/report?type=monthly&date=2026-11-27`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.report, '# 测试报告');
  assert.equal(calls[0].title, '月报 · 2026-11-01 至 2026-11-30');
  assert.equal((await fetch(`${base}/api/report?type=unknown&date=2026-11-27`)).status, 400);
});
