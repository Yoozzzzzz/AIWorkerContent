import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AggregateStore, providerIds } from './lib/records.mjs';
import { generateReport, parseReportParams } from './lib/reports.mjs';

const assets = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['public/app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['public/styles.css', 'text/css; charset=utf-8']],
]);

function filters(params) {
  const date = params.get('date') || '', project = params.get('project') || '', q = params.get('q') || '';
  const role = params.get('role') || 'conversation', focus = params.get('focus') || '';
  const provider = params.get('provider') || '';
  const offset = Number(params.get('offset') || 0);
  if ((date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) ||
    !['conversation', 'all', 'user', 'assistant', 'tool', 'context'].includes(role) || !['', 'bugs', 'pending'].includes(focus) ||
    !['', 'all', ...providerIds].includes(provider) ||
    !Number.isSafeInteger(offset) || offset < 0 || q.length > 1000 || project.length > 32768) throw new Error('筛选参数无效');
  return { date, project, q, role, focus, provider, offset };
}

export function createApp(store = new AggregateStore(), { reportGenerator = generateReport } = {}) {
  const ready = store.refresh();
  return createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const port = req.socket.localPort;
    const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!hosts.has(req.headers.host) || (req.headers.origin && ![...hosts].some(host => req.headers.origin === `http://${host}`)) || req.headers['sec-fetch-site'] === 'cross-site') {
      json(403, { error: '仅允许本机同源访问' }); return;
    }
    if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); json(405, { error: '仅支持读取' }); return; }
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const body = await readFile(new URL(file, import.meta.url));
        res.writeHead(200, { 'Content-Type': type }); res.end(body); return;
      }
      if (url.pathname === '/api/health') { json(200, { status: 'ok', ready: Boolean(store.updatedAt) }); return; }
      if (!url.pathname.startsWith('/api/')) { json(404, { error: '页面不存在' }); return; }
      await ready;
      if (url.pathname === '/api/overview') {
        const options = filters(url.searchParams);
        if (url.searchParams.get('refresh') === '1') await store.refresh();
        json(200, store.overview(options));
      } else if (url.pathname === '/api/report') {
        const options = parseReportParams(url.searchParams, store.day(new Date().toISOString()));
        if (options.refresh) await store.refresh();
        json(200, await reportGenerator(store, options));
      } else if (url.pathname === '/api/session') {
        const result = store.detail(url.searchParams.get('id'), filters(url.searchParams));
        json(result ? 200 : 404, result || { error: '会话不存在，请刷新记录' });
      } else if (url.pathname === '/api/source') {
        const source = store.sources.get(url.searchParams.get('id'));
        if (!source) { json(404, { error: '来源不存在，请刷新记录' }); return; }
        if (typeof source.text === 'string') {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(source.text); return;
        }
        const stream = createReadStream(source.file, { start: source.offset, end: source.offset + source.bytes - 1 });
        stream.once('open', () => { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); stream.pipe(res); });
        stream.once('error', () => { if (!res.headersSent) json(404, { error: '源文件已不可读，请刷新记录' }); else res.destroy(); });
        res.once('close', () => stream.destroy());
      } else json(404, { error: '接口不存在' });
    } catch (error) {
      const exposed = error.message === '筛选参数无效' || Number.isInteger(error.statusCode);
      if (!res.headersSent) json(exposed ? (error.statusCode || 400) : 500, { error: exposed ? error.message : '读取记录失败，请查看服务终端并刷新重试' });
      if (!exposed) console.error(error);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须是 1–65535 之间的整数');
  const app = createApp();
  app.on('error', error => {
    console.error(error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用，请设置其他 PORT 或使用已运行的页面。` : error.message);
    process.exitCode = 1;
  });
  app.listen(port, '127.0.0.1', () => console.log(`AIWorkerContent 已启动：http://127.0.0.1:${port}\n首次打开将扫描本机记录；使用 Ctrl+C 停止。`));
}
