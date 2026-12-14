// 真实浏览器验证「应用层秒传」：百度 begin 命中同名同摘要（并返回它自己的秒传码）时，
// 必须直接复用、不重复上传。百度 md5 字段是秒传码（含非 hex 字符），不能当标准 MD5 比对。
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
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name}))}, {name: 'shelf.png', bytes: png}], {store: true}))});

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
  localStorage.setItem('reeden-backup-provider', 'baidu');
  localStorage.setItem('reeden-baidu-connected', 'on');
  localStorage.setItem('reeden-backup-123-enabled', 'on');
});
const p = await context.newPage(); p.on('pageerror', e => errors.push(e.message));
const calls = [];
const legacy=process.argv.includes('--legacy');
await p.route('**/api/backup/baidu/check',route=>{
  calls.push('verify');
  const {name,size,sha256}=route.request().postDataJSON();
  return route.fulfill({json:{ok:true,matches:true,path:'/apps/RedGarden/Red-Garden-Backup/'+name,item:{fs_id:'999',size,sha256}}});
});
await p.route('**/api/backup/baidu/status', async route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"connected":true,"name":"会员账号","expires_at":4102444800000}'}));
await p.route('**/api/backup/baidu/begin', async route=>{
  calls.push('begin');
  const {size,sha256}=route.request().postDataJSON();
  assert.match(sha256,/^[a-f0-9]{64}$/);
  return route.fulfill({json:{ok:true,verified:legacy?undefined:true,reused:true,provider:'baidu',key:'/apps/RedGarden/Red-Garden-Backup/百度复用测试.red',fs_id:'999',bytes:size,sha256:legacy?undefined:sha256}});
});
await p.route('**/api/backup/baidu/part**',route=>{calls.push('upload');return route.abort();});
await p.route('**/api/backup/baidu/upload', async route => { calls.push('upload'); return route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true}'}); });
await p.route('**/api/backup/123/**', async route => { calls.push('123:' + route.request().url()); return route.fulfill({status: 500, contentType: 'application/json', body: '{}'}); });
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.evaluate(() => { const el = document.querySelector('#backupTo123'); if (el && !el.checked) el.click(); });
  await p.locator('#unifiedInput').setInputFiles([await make('百度复用测试')]);
  await p.waitForFunction(() => document.querySelectorAll('#reviewList .review-card').length === 1 && !document.querySelector('#pauseTransfer').offsetParent, {}, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(() => /已备份到 百度网盘/.test(document.querySelector('#pan123BackupStatus')?.textContent || ''), {}, {timeout: 45000});
  assert.equal(calls.includes('verify'),legacy);
  assert.ok(calls.includes('begin'), '必须查重');
  assert.equal(calls.filter(item => item === 'upload').length, 0, 'begin 命中同名同摘要时不得重复上传（应用层秒传）');
  assert.equal(calls.filter(item => item.startsWith('123:')).length, 0, '123 零调用');
  assert.deepEqual(errors, []);
  console.log('PASS: 百度已有同名同摘要文件直接复用，秒传码不被误判为标准 MD5，零重复上传。');
} finally {
  await browser.close(); server.close();
}
