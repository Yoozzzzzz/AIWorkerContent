import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReport, reportPeriod } from '../lib/reports.mjs';

const message = (role, text, day, line) => ({
  role, text, day, at: `${day}T08:00:00.000Z`, project: 'test',
  source: { line },
});

test('report periods cover daily, weekly, monthly and yearly boundaries', () => {
  assert.deepEqual(reportPeriod('daily', '2026-11-27'), {
    type: 'daily', label: '日报', anchor: '2026-11-27', start: '2026-11-27', end: '2026-11-27', title: '日报 · 2026-11-27',
  });
  assert.equal(reportPeriod('weekly', '2026-11-29').start, '2026-11-23');
  assert.equal(reportPeriod('weekly', '2026-11-29').end, '2026-11-29');
  assert.equal(reportPeriod('monthly', '2024-02-29').end, '2024-02-29');
  assert.equal(reportPeriod('yearly', '2026-11-27').start, '2026-01-01');
  assert.equal(reportPeriod('yearly', '2026-11-27').end, '2026-12-31');
  assert.throws(() => reportPeriod('monthly', '2026-02-30'), error => error.statusCode === 400);
});

test('report generation sends only the selected period and handles AI response', async () => {
  const store = { timeZone: 'Asia/Shanghai', sessions: new Map([
    ['s1', { id: 's1', messages: [
      message('user', '本周期指令', '2026-11-27', 4),
      message('assistant', '本周期回复', '2026-11-27', 5),
      message('tool', '本周期工具', '2026-11-27', 6),
      message('user', '周期外内容', '2026-11-28', 7),
    ] }],
  ]) };
  let request;
  const result = await generateReport(store, reportPeriod('daily', '2026-11-27'), {
    env: { AI_API_KEY: 'secret', AI_MODEL: 'test-model', AI_BASE_URL: 'https://example.test/v1' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: [{ text: '# 日报' }] } }] }) };
    },
  });
  assert.equal(request.url, 'https://example.test/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'test-model');
  assert.match(body.messages[1].content, /本周期指令/);
  assert.doesNotMatch(body.messages[1].content, /周期外内容/);
  assert.equal(result.report, '# 日报');
  assert.equal(result.source.messageCount, 3);
});

test('report generation rejects empty periods before calling AI', async () => {
  let called = false;
  await assert.rejects(() => generateReport({ timeZone: 'UTC', sessions: new Map() }, reportPeriod('yearly', '2026-01-01'), {
    env: { AI_API_KEY: 'secret', AI_MODEL: 'test-model' },
    fetchImpl: async () => { called = true; },
  }), error => error.statusCode === 400);
  assert.equal(called, false);
});
