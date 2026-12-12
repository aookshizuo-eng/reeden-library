// 浏览器端到端：保存主题时，压缩包的第一次 PUT 被 Cloudflare 边缘用 503 的
// HTML 错误页挡掉，客户端必须自动重试并成功，而且不能把整段 HTML 糊到界面上。
// 线上真实症状就是「上传失败（503）：<!DOCTYPE html><!--[if lt IE 7]>…」。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';
const require = createRequire(process.env.PLAYWRIGHT_PACKAGE || import.meta.url), {chromium} = require('playwright');
const root = fileURLToPath(new URL('..', import.meta.url)), codec = createRequire(import.meta.url)('../site/free_codec.js');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB7sAAAAASUVORK5CYII=', 'base64');
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name, author: '边缘503测试'}))}, {name: 'shelf.png', bytes: png}], {store: true}))});
const edge503 = '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n'
  + '<!--[if IE 7]> <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->\n'
  + '<html lang="en-US"><head><title>red-garden-sync.pages.dev | 503 Service Temporarily Unavailable</title></head>'
  + '<body><h1>Service Temporarily Unavailable</h1><p>Cloudflare Ray ID: 8f2c11</p></body></html>';

const bucket = new MemoryR2(); let origin;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, origin);
    if (url.pathname.startsWith('/api/')) {
      const chunks = []; for await (const c of req) chunks.push(c);
      const response = await handle(new Request(url, {method: req.method, headers: req.headers, ...(['GET', 'HEAD'].includes(req.method) ? {} : {body: Buffer.concat(chunks)})}),
        {ASSETS: bucket, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin});
      res.writeHead(response.status, Object.fromEntries(response.headers)); res.end(Buffer.from(await response.arrayBuffer())); return;
    }
    const file = url.pathname.replace(/^\/reeden-library\//, '') || 'index.html';
    const bytes = await readFile(path.join(root, 'dist-pages', file));
    res.writeHead(200, {'Content-Type': file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'}).end(bytes);
  } catch (error) { if (!res.headersSent) res.writeHead(500); res.end(error.message); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge', headless: true}), errors = [];
const context = await browser.newContext({viewport: {width: 1440, height: 960}});
await context.addInitScript(() => {
  localStorage.setItem('reeden-api-base', location.origin);
  localStorage.setItem('reeden-sync-write-token', 'test-token');
  localStorage.setItem('reeden-auto-resume-queue', 'off');
  localStorage.setItem('reeden-backup-123-enabled', 'off');
});
const p = await context.newPage(); p.on('pageerror', e => errors.push(e.message));
const attempts = new Map();
let retried = 0;
// 每个压缩包的第一枪都让边缘回 503 HTML，模拟 Worker 被换 isolate / 平台丢弃请求。
await p.route('**/api/objects/compressed/**', async route => {
  const key = route.request().url();
  const count = (attempts.get(key) || 0) + 1;
  attempts.set(key, count);
  if (count === 1) return route.fulfill({status: 503, contentType: 'text/html; charset=UTF-8', body: edge503});
  retried++;
  return route.continue();
});
const names = ['边缘抖动A', '边缘抖动B'];
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.locator('#unifiedInput').setInputFiles(await Promise.all(names.map(make)));
  await p.waitForFunction(n => document.querySelectorAll('#reviewList .review-card').length === n, names.length, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(names => {
    const text = document.querySelector('#reviewBatchStatus')?.textContent || '';
    return names.every(name => text.includes(name)) || /已保存到 R2|个主题已保存/.test(text);
  }, names, {timeout: 90000}).catch(async () => {
    const diag = await p.evaluate(() => ({status: document.querySelector('#reviewBatchStatus')?.textContent || '', stage: document.querySelector('#transferProgressStage')?.textContent || '', body: document.body.innerText.slice(0, 400)}));
    console.log('DIAG', JSON.stringify({diag, attempts: [...attempts.entries()], errors})); throw new Error('未等待到保存完成');
  });
  const rows = await p.evaluate(async names => {
    const token = localStorage.getItem('reeden-sync-write-token');
    const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer ' + token}})).json();
    return (data.records || []).filter(row => names.some(n => String(row.name || '').includes(n))).map(row => row.name);
  }, names);
  assert.equal(rows.length, names.length, `边缘 503 后仍应把 ${names.length} 个主题保存进库，实际 ${rows.length}`);
  assert.ok(retried >= names.length, `每个压缩包都应重试一次，实际重试 ${retried} 次`);
  const bodyText = await p.evaluate(() => document.body.innerText);
  assert.ok(!bodyText.includes('DOCTYPE'), '界面不允许出现 Cloudflare 错误页的 HTML 正文');
  assert.ok(!bodyText.includes('no-js ie6 oldie'), '界面不允许出现 Cloudflare 错误页的 HTML 正文');
  assert.deepEqual(errors, [], '页面不应有运行时错误');
  console.log(`PASS: 压缩包首次 PUT 被边缘 503 HTML 挡掉后自动重试（${retried} 次），${names.length} 个主题全部保存成功，界面没有出现 HTML 正文。`);
} finally {
  await browser.close(); server.close();
}
