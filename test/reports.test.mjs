import test from 'node:test';
import assert from 'node:assert/strict';
import { generateReport, reportPeriod, resolveReportTimeoutMs } from '../lib/reports.mjs';

const message = (role, text, day, line) => ({
  role, text, day, at: `${day}T08:00:00.000Z`, project: 'test',
  source: { line },
});

const testEnv = { AI_API_KEY: 'secret', AI_MODEL: 'test-model', AI_BASE_URL: 'https://example.test/v1' };
const makeStore = () => ({ timeZone: 'Asia/Shanghai', sessions: new Map([
  ['s1', { id: 's1', messages: [
    message('user', '本周期指令', '2026-11-27', 4),
    message('assistant', '本周期回复', '2026-11-27', 5),
    message('tool', '本周期工具', '2026-11-27', 6),
  ] }],
]) });
const testPeriod = () => reportPeriod('daily', '2026-11-27');

async function captureConsoleError(fn) {
  const original = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args.map(String).join(' '));
  try { await fn(); }
  finally { console.error = original; }
  return logs.join('\n');
}

test('timeout resolves from env with a 10000 floor, explicit timeoutMs wins for tests', () => {
  assert.equal(resolveReportTimeoutMs({}), 300000);
  assert.equal(resolveReportTimeoutMs({ AI_REPORT_TIMEOUT_MS: '600000' }), 600000);
  assert.equal(resolveReportTimeoutMs({ AI_REPORT_TIMEOUT_MS: '1000' }), 300000);
  assert.equal(resolveReportTimeoutMs({ AI_REPORT_TIMEOUT_MS: 'abc' }), 300000);
  assert.equal(resolveReportTimeoutMs({ AI_REPORT_TIMEOUT_MS: '600000' }, 25), 25);
  assert.equal(resolveReportTimeoutMs({}, 50), 50);
});

test('timeout covers response.text(): abort during body read maps to 504', async () => {
  await assert.rejects(
    () => generateReport(makeStore(), testPeriod(), {
      env: testEnv,
      timeoutMs: 20,
      fetchImpl: async (url, options) => ({
        ok: true, status: 200,
        text: () => new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
      }),
    }),
    error => error.statusCode === 504 && /超时/.test(error.message),
  );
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

test('report generation sends only user instructions from the selected period', async () => {
  const store = { timeZone: 'Asia/Shanghai', sessions: new Map([
    ['s1', { id: 's1', messages: [
      message('user', '本周期指令', '2026-11-27', 4),
      message('assistant', 'AI回复独有片段ABCXYZ', '2026-11-27', 5),
      message('tool', '工具执行独有片段LMNOPQ', '2026-11-27', 6),
      message('user', '周期外内容', '2026-11-28', 7),
    ] }],
  ]) };
  let request;
  const result = await generateReport(store, reportPeriod('daily', '2026-11-27'), {
    env: { AI_API_KEY: 'secret', AI_MODEL: 'test-model', AI_BASE_URL: 'https://example.test/v1' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: [{ text: '# 日报' }] } }] }) };
    },
  });
  assert.equal(request.url, 'https://example.test/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'test-model');
  assert.match(body.messages[1].content, /本周期指令/);
  assert.doesNotMatch(body.messages[1].content, /周期外内容/);
  assert.doesNotMatch(body.messages[1].content, /AI回复独有片段ABCXYZ/);
  assert.doesNotMatch(body.messages[1].content, /工具执行独有片段LMNOPQ/);
  assert.equal(result.report, '# 日报');
  assert.equal(result.source.messageCount, 1);
  assert.equal(result.source.userMessages, 1);
  assert.equal(result.source.assistantMessages, 0);
  assert.equal(result.source.toolMessages, 0);
});

test('report generation rejects empty periods before calling AI', async () => {
  let called = false;
  await assert.rejects(() => generateReport({ timeZone: 'UTC', sessions: new Map() }, reportPeriod('yearly', '2026-01-01'), {
    env: { AI_API_KEY: 'secret', AI_MODEL: 'test-model' },
    fetchImpl: async () => { called = true; },
  }), error => error.statusCode === 400);
  assert.equal(called, false);
});

test('non-JSON AI response surfaces a truncated raw body in the error and full body in logs', async () => {
  const tail = 'END_UNIQUE_MARKER_XYZ';
  const raw = `${'upstream returned garbage '.repeat(120)}${tail}`;
  assert.ok(raw.length > 2000);
  const logs = await captureConsoleError(() => assert.rejects(
    () => generateReport(makeStore(), testPeriod(), {
      env: testEnv,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => raw }),
    }),
    error => {
      assert.equal(error.statusCode, 502);
      assert.match(error.message, /无法解析的响应/);
      assert.match(error.message, /upstream returned garbage/);
      assert.match(error.message, /已截断/);
      assert.doesNotMatch(error.message, /END_UNIQUE_MARKER_XYZ/);
      return true;
    },
  ));
  assert.match(logs, /END_UNIQUE_MARKER_XYZ/);
});

test('non-200 AI response surfaces the raw body in the error and logs', async () => {
  const raw = JSON.stringify({ error: { message: 'model overloaded, please retry later' } });
  const logs = await captureConsoleError(() => assert.rejects(
    () => generateReport(makeStore(), testPeriod(), {
      env: testEnv,
      fetchImpl: async () => ({ ok: false, status: 503, text: async () => raw }),
    }),
    error => {
      assert.equal(error.statusCode, 502);
      assert.match(error.message, /503/);
      assert.match(error.message, /model overloaded/);
      return true;
    },
  ));
  assert.match(logs, /model overloaded/);
});

test('empty AI report body surfaces the raw response in the error and logs', async () => {
  const raw = JSON.stringify({ choices: [] });
  const logs = await captureConsoleError(() => assert.rejects(
    () => generateReport(makeStore(), testPeriod(), {
      env: testEnv,
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => raw }),
    }),
    error => {
      assert.equal(error.statusCode, 502);
      assert.match(error.message, /没有返回报告正文/);
      assert.match(error.message, /choices/);
      return true;
    },
  ));
  assert.match(logs, /choices/);
});

test('report generation without AI_API_KEY omits the Authorization header', async () => {
  let request;
  const envWithoutKey = { AI_MODEL: 'local-8b', AI_BASE_URL: 'http://127.0.0.1:11434/v1' };
  assert.equal('AI_API_KEY' in envWithoutKey, false);
  const result = await generateReport(makeStore(), testPeriod(), {
    env: envWithoutKey,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '# 日报' } }] }) };
    },
  });
  assert.equal(request.url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(request.options.headers['Content-Type'], 'application/json');
  assert.equal('Authorization' in request.options.headers, false);
  assert.equal(request.options.headers.Authorization, undefined);
  assert.equal(result.report, '# 日报');
});

test('AI_REPORT_MAX_CHARS=4000 actually truncates an oversized report context', async () => {
  const longText = '用户指令内容'.repeat(800); // 单条约 4800 字，超过 4000 但低于单条 5000 上限
  const store = { timeZone: 'UTC', sessions: new Map([
    ['s1', { id: 's1', messages: [message('user', longText, '2026-11-27', 9)] }],
  ]) };
  let request;
  const result = await generateReport(store, testPeriod(), {
    env: { AI_MODEL: 'local-8b', AI_BASE_URL: 'http://127.0.0.1:11434/v1', AI_REPORT_MAX_CHARS: '4000' },
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '# 日报' } }] }) };
    },
  });
  assert.equal(result.source.truncated, true);
  assert.ok(result.source.totalChars > 4000);
  assert.ok(result.source.chars < 4000);
  const body = JSON.parse(request.options.body);
  assert.match(body.messages[1].content, /中间原文已省略/);
});

test('lightweight: hard facts are extracted ahead of raw text in the report context', async () => {
  const text = '修复提交 4d5657f 里 /api/report 的 HTTP 400，版本 v0.115.3，涉及 lib/reports.mjs';
  const store = { timeZone: 'UTC', sessions: new Map([
    ['s1', { id: 's1', messages: [message('user', text, '2026-11-27', 4)] }],
  ]) };
  let request;
  await generateReport(store, testPeriod(), {
    env: testEnv,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '# 日报' } }] }) };
    },
  });
  const prompt = JSON.parse(request.options.body).messages[1].content;
  const factsLine = prompt.split('\n').find(line => line.startsWith('[硬事实]'));
  assert.ok(factsLine, 'prompt should contain a [硬事实] line');
  for (const token of ['4d5657f', '/api/report', 'HTTP 400', 'v0.115.3', 'lib/reports.mjs']) {
    assert.match(factsLine, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  const system = JSON.parse(request.options.body).messages[0].content;
  assert.match(system, /"今日完成"/);
  assert.match(system, /内部记录语气/);
});

test('lightweight: fixed-field JSON renders to RD daily report with source index', async () => {
  const payload = {
    '摘要': '今天主线是 device-gateway 的 MQTT 权限排查，以及日报流程跑通。',
    '今日完成': [
      { '模块': 'device-gateway', '动作': '排查 API key/URL 配置后请求失败', '对象': '配置与日志',
        '结果': '已核对配置并收集日志，根因待确认', '来源': 'marvis:conv_abc#438' },
    ],
    '进行中': [
      { '模块': 'device-gateway', '进展': '正在排查 ACL 权限配置', '剩余': '验证修复效果',
        '预计': '未提及', '来源': 'marvis:conv_abc#462' },
    ],
    '问题与解决': [
      { '问题': 'MQTT ACL denied，柜体在线不显示', '根因': '待确认',
        '处理': '已收集日志，排查中', '状态': '处理中', '来源': 'marvis:conv_abc#462' },
    ],
    '待办': ['验证 MQTT ACL 权限修复后柜体在线状态是否恢复。'],
    '风险与需协调': [
      { '风险': '对接要求完成度缺少明确结论', '影响': '需确认修改范围',
        '需谁支持': '相关同事', '来源': '01a220a8#159' },
    ],
  };
  const result = await generateReport(makeStore(), testPeriod(), {
    env: testEnv,
    fetchImpl: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: [{ text: JSON.stringify(payload) }] } }] }),
    }),
  });
  assert.match(result.report, /^# 研发日报 · 2026-11-27/);
  for (const section of ['一句话摘要', '今日完成', '进行中', '问题与解决', '待办 / 明日计划', '风险与需协调', '来源索引']) {
    assert.match(result.report, new RegExp(`## ${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  }
  assert.match(result.report, /【device-gateway】排查 API key\/URL 配置后请求失败 配置与日志 已核对配置并收集日志，根因待确认 \[1\]/);
  assert.match(result.report, /\| 问题现象 \| 根因 \| 处理 \| 状态 \|/);
  assert.match(result.report, /已收集日志，排查中 \| 处理中/);
  assert.match(result.report, /\[1\] marvis:conv_abc#438/);
  assert.match(result.report, /\[2\] marvis:conv_abc#462/);
  assert.match(result.report, /\[3\] 01a220a8#159/);
  assert.equal((result.report.match(/\[2\] marvis:conv_abc#462/g) || []).length, 1, 'duplicate source should be indexed once');
});

test('period words are injected into system prompt while JSON field names stay fixed', async () => {
  const cases = [
    { type: 'daily', label: '日报', word: '今日' },
    { type: 'weekly', label: '周报', word: '本周' },
    { type: 'monthly', label: '月报', word: '本月' },
    { type: 'yearly', label: '年度总结', word: '本年' },
  ];
  for (const { type, label, word } of cases) {
    let system;
    await generateReport(makeStore(), reportPeriod(type, '2026-11-27'), {
      env: testEnv,
      fetchImpl: async (url, options) => {
        system = JSON.parse(options.body).messages[0].content;
        return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: '# 报告' } }] }) };
      },
    });
    assert.match(system, new RegExp(`研发${label}`), `${type}: title label`);
    assert.match(system, new RegExp(`像团队内部${label}`), `${type}: tone label`);
    assert.match(system, new RegExp(`说清${word}主线`), `${type}: summary period word`);
    assert.match(system, new RegExp(`「今日完成」只放${word}内`), `${type}: completed period word`);
    for (const field of ['摘要', '今日完成', '进行中', '问题与解决', '待办', '风险与需协调']) {
      assert.ok(system.includes(`"${field}"`), `${type}: keeps fixed field ${field}`);
    }
  }
});
