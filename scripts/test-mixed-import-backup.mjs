import {createHash} from 'node:crypto';
// 浏览器端到端：同一批里既有主题又有收藏（SVG），验证「流水线备份」在这条路上
// 被正确关掉、退回「先全部入库再统一备份」，且不会因此漏备份或重复上传。
// 为什么必须关：收藏/字体上传会重置同一个进度面板，流水线并行上来会把面板来回抢。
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
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name, author: '混合批次测试'}))}, {name: 'shelf.png', bytes: png}], {store: true}))});
const svg = {name: '混合批次收藏.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#8a4a30"/></svg>')};
const names = ['混合批次A', '混合批次B'];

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
const uploads = [], begins = [], themeRecordWrites = [];
await p.route('**/api/backup/baidu/status', route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"connected":true,"name":"会员账号","expires_at":4102444800000}'}));
await p.route('**/api/backup/baidu/check', route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"exists":false,"matches":false}'}));
await p.route('**/api/backup/baidu/begin', route => {
  const body = JSON.parse(route.request().postData() || '{}'), name = String(body.name || '');
  begins.push(Date.now()); uploads.push(name);
  const parts = Math.max(1, Math.ceil(Number(body.size) / (4 * 1024 * 1024)));
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', reused: false, key: '/apps/RedGarden/Red-Garden-Backup/' + name, path: '/apps/RedGarden/Red-Garden-Backup/' + name, uploadid: 'up-' + name, parts, bytes: Number(body.size)})});
});
await p.route('**/api/backup/baidu/part**', route => {
  const headers = route.request().headers();
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, partseq: Number(headers['x-baidu-partseq']), bytes: Buffer.from(route.request().postDataBuffer() || []).length, md5: createHash('md5').update(route.request().postDataBuffer()).digest('hex')})});
});
await p.route('**/api/backup/baidu/finish', route => {
  const body = JSON.parse(route.request().postData() || '{}'), name = String(body.name || '');
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', key: '/apps/RedGarden/Red-Garden-Backup/' + name, path: '/apps/RedGarden/Red-Garden-Backup/' + name, fs_id: 'fs-' + name, bytes: Number(body.size), sha256: body.sha256, verified: true})});
});
await p.route('**/api/backup/baidu/upload', route => { uploads.push('整包上传'); return route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"不应再整包上传"}'}); });
await p.route('**/api/backup/123/**', route => route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"123 不应被调用"}'}));
// 记录写入稍微拖一下：混合批必须等两个主题都入库，才允许开始第一个原包上传。
await p.route('**/api/objects/records/**', async route => {
  const text = String(route.request().postData() || '');
  if (text.includes('"kind":"theme"')) { await new Promise(resolve => setTimeout(resolve, 80)); themeRecordWrites.push(Date.now()); }
  await route.continue();
});
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.evaluate(() => { const el = document.querySelector('#backupTo123'); if (el && !el.checked) el.click(); });
  await p.locator('#unifiedInput').setInputFiles([...(await Promise.all(names.map(make))), svg]);
  await p.waitForFunction(n => document.querySelectorAll('#reviewList .review-card').length === n, names.length, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(() => /本次 \d+ 个原包已备份/.test(document.querySelector('#pan123BackupStatus')?.textContent || ''), {}, {timeout: 90000}).catch(async () => {
    const diag = await p.evaluate(() => ({status: document.querySelector('#pan123BackupStatus')?.textContent || '', stage: document.querySelector('#transferProgressStage')?.textContent || ''}));
    console.log('DIAG', JSON.stringify({diag, uploads, begins, errors})); throw new Error('混合批次未等待到原包备份完成');
  });
  const rows = await p.evaluate(async () => {
    const token = localStorage.getItem('reeden-sync-write-token');
    const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer ' + token}})).json();
    const assets = await (await fetch('/api/assets', {headers: {Authorization: 'Bearer ' + token}})).json();
    return {themes: data.records || [], assets: assets.records || []};
  });
  const themes = rows.themes.filter(row => names.some(n => String(row.name || '').includes(n)));
  assert.equal(themes.length, names.length, `应有 ${names.length} 个主题入库，实际 ${themes.length}`);
  for (const row of themes) assert.ok(String(row.original_baidu?.key || '').startsWith('/apps/RedGarden/'), `主题「${row.name}」原包未备份：${JSON.stringify(row.original_baidu)}`);
  assert.equal(rows.assets.length >= 1, true, '同批的收藏必须一起入库');
  assert.equal(uploads.length, names.length, `每个主题只应上传一次原包，实际上传 ${JSON.stringify(uploads)}`);
  assert.equal(begins.length, names.length, `应有 ${names.length} 次 begin，实际 ${begins.length}`);
  // 混合批退回统一备份：两个主题的记录都必须先落库，第一个原包才开始上传。
  assert.equal(themeRecordWrites.length, names.length, `应写入 ${names.length} 条主题记录，实际 ${themeRecordWrites.length}`);
  assert.ok(Math.min(...begins) > Math.max(...themeRecordWrites), '混合批次（含字体/收藏）必须退回「先全部入库再统一备份」，进度面板不能被抢');
  assert.deepEqual(errors, [], '页面不应有运行时错误');
  console.log('PASS: 主题+收藏同批导入时流水线正确关闭，退回统一备份，原包不重复上传、不遗漏。');
} finally {
  await browser.close(); server.close();
}
