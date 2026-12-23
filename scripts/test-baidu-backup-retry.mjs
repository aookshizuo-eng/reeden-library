import {createHash} from 'node:crypto';
// 真实浏览器回归：首次备份失败 → 刷新页面 → 点「重试备份」必须还能从本机
// IndexedDB 暂存取到原包字节并上传成功，不能再提示用户重新导入。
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
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name, author: '备份重试测试'}))}, {name: 'shelf.png', bytes: png}], {store: true}))});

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
// 原包走 begin/part/finish 分片直传：首次 begin 用 4xx 直接失败（5xx 会自动重试，
// 那样计数就说不清「到底重传了几次」），重试时再正常受理。
const mergeFailure = process.argv.includes('--merge-503');
let begins = 0, partsSent = 0, finishes = 0;
await p.route('**/api/backup/baidu/status', async route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"connected":true,"name":"会员账号","expires_at":4102444800000}'}));
await p.route('**/api/backup/baidu/check', async route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"exists":false,"matches":false}'}));
await p.route('**/api/backup/baidu/begin', async route => {
  begins++;
  if (begins === 1 && !mergeFailure) return route.fulfill({status: 400, contentType: 'application/json', body: '{"ok":false,"error":"模拟首次上传失败"}'});
  const body = JSON.parse(route.request().postData() || '{}'), name = String(body.name || 'retry.red');
  const parts = Math.max(1, Math.ceil(Number(body.size) / (4 * 1024 * 1024)));
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', reused: false, key: '/apps/RedGarden/Red-Garden-Backup/' + name, path: '/apps/RedGarden/Red-Garden-Backup/' + name, uploadid: 'up-retry', parts, bytes: Number(body.size)})});
});
await p.route('**/api/backup/baidu/part**', async route => {
  partsSent++;
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, partseq: Number(route.request().headers()['x-baidu-partseq']), bytes: Buffer.from(route.request().postDataBuffer() || []).length, md5: createHash('md5').update(route.request().postDataBuffer()).digest('hex')})});
});
await p.route('**/api/backup/baidu/finish', async route => {
  finishes++;
  const body = JSON.parse(route.request().postData() || '{}');
  assert.equal(body.uploadid, 'up-retry');
  if (mergeFailure && finishes === 1) {
    return route.fulfill({status: 503, contentType: 'text/html', headers: {'Retry-After': '20'}, body: '<html>Service unavailable</html>'});
  }
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', key: '/apps/RedGarden/Red-Garden-Backup/retry.red', path: '/apps/RedGarden/Red-Garden-Backup/retry.red', fs_id: '123456', bytes: Number(body.size), sha256: body.sha256, verified: true})});
});
await p.route('**/api/backup/123/**', async route => route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"123 不应被调用"}'}));
const stashCount = () => p.evaluate(async () => {
  const db = await new Promise((resolve, reject) => { const r = indexedDB.open('reeden-transfers-v1'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  return await new Promise((resolve, reject) => { const r = db.transaction('backups').objectStore('backups').count(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
});
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.evaluate(() => { const el = document.querySelector('#backupTo123'); if (el && !el.checked) el.click(); });
  await p.locator('#unifiedInput').setInputFiles([await make('百度备份重试')]);
  await p.waitForFunction(() => document.querySelectorAll('#reviewList .review-card').length === 1 && !document.querySelector('#pauseTransfer').offsetParent, {}, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  const errorText = mergeFailure ? '合并分片时站点接口返回 HTTP 503' : '模拟首次上传失败';
  await p.waitForFunction(msg => (document.querySelector('#pan123BackupStatus')?.textContent || '').includes(msg), errorText, {timeout: 45000});
  if (mergeFailure) {
    assert.match(await p.locator('#pan123BackupStatus').textContent(), /等待约 20 秒/);
    assert.equal(finishes, 1, '长退避期间不应发起自动重试');
  }
  assert.equal(await stashCount(), 1, '首次失败后原包字节必须落到本机暂存');
  assert.equal(await p.locator('#retryImportBackups').isVisible(),true);
  await p.reload();
  await p.evaluate(()=>location.hash='themes');
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.locator('#themeList [data-theme-open]').first().click();
  await p.waitForSelector('#themeDialogBody [data-retry-123]', {state: 'visible', timeout: 10000});
  await p.locator('#themeDialogBody [data-retry-123]').click();
  await p.waitForFunction(() => (document.querySelector('#themeDialogStatus')?.textContent || '').includes('备份成功'), {}, {timeout: 45000});
  assert.equal(begins, mergeFailure ? 1 : 2, '合并阶段的失败无需重新预上传');
  assert.equal(partsSent, 1, '合并重试不得重新传已确认的分片');
  assert.equal(finishes, mergeFailure ? 2 : 1);
  assert.equal(await p.evaluate(() => localStorage.getItem('reeden-baidu-merge-checkpoints')), null);
  assert.equal(await p.locator('#localResumePanel').isVisible(),false,'补备份后清除原始恢复行');
  assert.equal(await stashCount(), 0, '备份成功后本机暂存必须清除');
  const record = await p.evaluate(async () => {
    const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer test-token'}})).json();
    return (data.records || []).find(row => String(row.name || '').includes('百度备份重试'));
  });
  assert.ok(record?.original_baidu?.key, '重试成功后必须写回百度备份字段');
  assert.equal(record?.original_baidu_error, '');
  assert.equal(record?.original_baidu?.fs_id,'123456');
  await p.waitForFunction(()=>[...(document.querySelectorAll('#themeDialogBody .theme-dialog-actions a'))].some(a=>a.textContent.includes('下载原始包')),{}, {timeout:10000});
  const originalHref=await p.locator('#themeDialogBody .theme-dialog-actions a').filter({hasText:'下载原始包'}).getAttribute('href');
  assert.ok(originalHref?.includes('/api/download?')&&originalHref.includes('provider=baidu'),'百度原包应使用受保护的流式下载地址');
  assert.ok(originalHref.includes('fs_id=123456'),'原包下载链接必须使用回执中的文件 ID');
  assert.equal(new URL(originalHref).searchParams.get('path'),'/apps/RedGarden/Red-Garden-Backup/retry.red',
    '下载必须使用百度备份回执里的原始路径，不得按当前主题标题重新拼文件名');
  assert.deepEqual(errors, []);
  console.log(mergeFailure ? 'PASS: 合并遇到 503 后刷新重试，同一会话合并成功，分片只上传一次。' :
    'PASS: 首次备份失败后刷新，重试仍能从本机暂存恢复原包并上传成功。');
} finally {
  await browser.close(); server.close();
}
