// 浏览器端到端：导入 .red 时原包走百度链路，123 接口零调用，结果写回共享库。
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
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name, author: '百度备份测试'}))}, {name: 'shelf.png', bytes: png}], {store: true}))});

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
await p.route('**/api/backup/baidu/status', async route => {
  return route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"connected":true,"name":"会员账号","expires_at":4102444800000}'});
});
await p.route('**/api/backup/baidu/check', async route => {
  calls.push('check');
  return route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"exists":false,"matches":false}'});
});
await p.route('**/api/backup/baidu/upload', async route => {
  calls.push('upload:' + route.request().headers()['x-baidu-filename']);
  const header = route.request().headers();
  assert.equal(header['x-baidu-md5']?.length, 32, '上传请求必须带原包 MD5');
  assert.ok(Number(header['x-baidu-size']) > 0, '上传请求必须带原包大小');
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', key: '/apps/RedGarden/Red-Garden-Backup/test.red', bytes: Number(header['x-baidu-size'])})});
});
await p.route('**/api/backup/123/**', async route => { calls.push('123:' + route.request().url()); return route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"123 不应被调用"}'}); });
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  const ui = await p.evaluate(() => ({
    settings: !!document.querySelector('#baiduSettings'),
    auth: !!document.querySelector('#baiduAuthCode'),
    connect: !!document.querySelector('#baiduConnect'),
    providerChecked: document.querySelector('#settingsBackupBaiduEnabled')?.checked,
  }));
  assert.deepEqual(ui, {settings: true, auth: true, connect: true, providerChecked: true});
  await p.evaluate(() => {
    const el = document.querySelector('#backupTo123');
    if (el && !el.checked) el.click();
  });
  assert.equal(await p.locator('#backupTo123').isChecked(), true, '导入页必须勾选原包备份');
  await p.locator('#unifiedInput').setInputFiles([await make('百度浏览器备份')]);
  await p.waitForFunction(() => document.querySelectorAll('#reviewList .review-card').length === 1 && !document.querySelector('#pauseTransfer').offsetParent, {}, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(() => /已备份到 百度网盘/.test(document.querySelector('#pan123BackupStatus')?.textContent || ''), {}, {timeout: 45000}).catch(async () => {
    const diag = await p.evaluate(async () => {
      const token = localStorage.getItem('reeden-sync-write-token');
      const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer ' + token}})).json();
      const item = (data.records || []).find(row => String(row.name || '').includes('百度浏览器备份'));
      return {backup: document.querySelector('#pan123BackupStatus')?.textContent || '', review: document.querySelector('#reviewBatchStatus')?.textContent || '',
        stage: document.querySelector('#transferProgressStage')?.textContent || '', checked: document.querySelector('#backupTo123')?.checked,
        provider: localStorage.getItem('reeden-backup-provider'), connected: localStorage.getItem('reeden-baidu-connected'),
        originalUrl: item?.original_url || '', storage: item?.original_storage || ''};
    });
    console.log('DIAG', JSON.stringify({diag, calls})); throw new Error('未等待到百度备份完成');
  });
  const state = await p.evaluate(async () => {
    const token = localStorage.getItem('reeden-sync-write-token');
    const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer ' + token}})).json();
    const item = (data.records || []).find(row => String(row.name || '').includes('百度浏览器备份'));
    return {baidu: item?.original_baidu?.key || '', old123: item?.original_123?.key || '', error: item?.original_baidu_error || ''};
  });
  assert.ok(state.baidu.startsWith('/apps/RedGarden/'), '记录应写入 original_baidu');
  assert.equal(state.old123, '', '不应写 123 备份字段');
  assert.equal(state.error, '');
  assert.deepEqual(errors, []);
  assert.equal(calls.filter(item => item.startsWith('123:')).length, 0, '123 接口必须零调用');
  assert.ok(calls.includes('check') && calls.some(item => item.startsWith('upload:')), '必须走百度查重与上传');
  console.log('PASS: 浏览器导入走百度备份，结果写回 original_baidu，123 接口零调用。');
} finally {
  await browser.close(); server.close();
}
