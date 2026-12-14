import {createHash} from 'node:crypto';
// 浏览器端到端：一次性导入多个 .red 主题包，勾选原包备份，验证每个主题的原包
// 都走百度链路、结果写回 original_baidu、没有落到「未备份」。
// 复现用户场景「多个主题备份原包」+「上传到最后一个莫名失败」。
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
const make = async name => ({name: name + '.red', mimeType: 'application/octet-stream', buffer: Buffer.from(await codec.writeZipEntries([{name: 'theme.json', bytes: Buffer.from(JSON.stringify({name, author: '多包备份测试'}))}, {name: 'shelf.png', bytes: png}], {store: true}))});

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
const pauseCase=process.argv.includes('--pause');
let hold=pauseCase;
const uploads = [], checks = [], begins = [], recordWrites = [];
// 流水线验收：记录「原包开始上传」和「主题记录写入 R2」的先后。旧实现是整批记录
// 全部写完才发第一个 begin；流水线要求首条主题一入库就开传，两者必须交错。
await p.route('**/api/objects/records/**', async route => {
  await new Promise(resolve => setTimeout(resolve, 120));
  recordWrites.push(Date.now());
  await route.continue();
});
await p.route('**/api/backup/baidu/status', route => route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"connected":true,"name":"会员账号","expires_at":4102444800000}'}));
await p.route('**/api/backup/baidu/check', route => { checks.push(1); return route.fulfill({status: 200, contentType: 'application/json', body: '{"ok":true,"exists":false,"matches":false}'}); });
// 分片双段直传：begin 决定 uploadid 与片数，part 逐片上传，finish 建文件。
await p.route('**/api/backup/baidu/begin', route => {
  const body = JSON.parse(route.request().postData() || '{}'), name = String(body.name || '');
  if(hold)return; // keep both active backup slots occupied until the user pauses
  begins.push(Date.now());
  uploads.push(name);
  assert.equal(body.md5?.length, 32, 'begin 必须带原包 MD5');
  const parts = Math.max(1, Math.ceil(Number(body.size) / (4 * 1024 * 1024)));
  assert.equal(body.blocks.length, parts, '分片数量应与 4MB 切片一致');
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', reused: false, key: '/apps/RedGarden/Red-Garden-Backup/' + name, path: '/apps/RedGarden/Red-Garden-Backup/' + name, uploadid: 'up-' + name, parts, bytes: Number(body.size)})});
});
await p.route('**/api/backup/baidu/part**', route => {
  const headers = route.request().headers();
  const partName = decodeURIComponent(headers['x-baidu-filename'] || '');
  assert.equal(decodeURIComponent(headers['x-baidu-uploadid'] || ''), 'up-' + partName, '分片必须复用 begin 的 uploadid');
  assert.ok(decodeURIComponent(headers['x-baidu-path'] || '').startsWith('/apps/'), '分片路径必须是网盘应用目录');
  return route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, partseq: Number(headers['x-baidu-partseq']), bytes: Buffer.from(route.request().postDataBuffer() || []).length, md5: createHash('md5').update(route.request().postDataBuffer()).digest('hex')})});
});
await p.route('**/api/backup/baidu/finish', route => {
  const body = JSON.parse(route.request().postData() || '{}'), name = String(body.name || '');
  // 让建文件带轻微延迟，制造多个主题写回的并发窗口。
  return new Promise(resolve => setTimeout(() => resolve(route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify({ok: true, provider: 'baidu', key: '/apps/RedGarden/Red-Garden-Backup/' + name, path: '/apps/RedGarden/Red-Garden-Backup/' + name, fs_id: 'fs-' + name, bytes: Number(body.size), sha256: body.sha256, verified: true})})), 30));
});
await p.route('**/api/backup/baidu/upload', route => {
  uploads.push('整包上传:' + route.request().headers()['x-baidu-filename']);
  return route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"不应再整包上传"}'});
});
await p.route('**/api/backup/123/**', route => route.fulfill({status: 500, contentType: 'application/json', body: '{"ok":false,"error":"123 不应被调用"}'}));
const names = ['多包备份A', '多包备份B', '多包备份C', '多包备份D'];
try {
  await p.goto(origin + '/reeden-library/#import', {waitUntil: 'domcontentloaded'});
  await p.waitForFunction(() => document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'), {}, {timeout: 20000});
  await p.evaluate(() => { const el = document.querySelector('#backupTo123'); if (el && !el.checked) el.click(); });
  assert.equal(await p.locator('#backupTo123').isChecked(), true, '导入页必须勾选原包备份');
  await p.locator('#unifiedInput').setInputFiles(await Promise.all(names.map(make)));
  await p.waitForFunction(n => document.querySelectorAll('#reviewList .review-card').length === n, names.length, {timeout: 60000});
  await p.locator('#commitSelectedThemes').click();
  if(pauseCase){
    await p.waitForFunction(()=>document.querySelector('#reviewList .review-card')===null&&!document.querySelector('#pauseTransfer').hidden,null,{timeout:15000});
    await p.locator('#pauseTransfer').click();
    await p.locator('#retryImportBackups').waitFor({state:'visible',timeout:5000});
    hold=false;
    await p.locator('#retryImportBackups').click();
  }
  await p.waitForFunction(() => /本次 \d+ 个原包已备份/.test(document.querySelector('#pan123BackupStatus')?.textContent || ''), {}, {timeout: 60000}).catch(async () => {
    const diag = await p.evaluate(() => ({status: document.querySelector('#pan123BackupStatus')?.textContent || '', stage: document.querySelector('#transferProgressStage')?.textContent || ''}));
    console.log('DIAG', JSON.stringify({diag, uploads, checks, errors})); throw new Error('未等待到多主题百度备份完成');
  });
  // 直接查共享库：4 个主题都必须有 original_baidu，且没有错误。
  const rows = await p.evaluate(async names => {
    const token = localStorage.getItem('reeden-sync-write-token');
    const data = await (await fetch('/api/themes', {headers: {Authorization: 'Bearer ' + token}})).json();
    return (data.records || []).filter(row => names.some(n => String(row.name || '').includes(n))).map(row => ({name: row.name, key: row.original_baidu?.key || '', err: row.original_baidu_error || ''}));
  }, names);
  assert.equal(rows.length, names.length, `应有 ${names.length} 个主题入库，实际 ${rows.length}`);
  for (const row of rows) {
    assert.ok(row.key.startsWith('/apps/RedGarden/'), `主题「${row.name}」原包未写入百度备份：${JSON.stringify(row)}`);
    assert.equal(row.err, '', `主题「${row.name}」残留备份错误`);
  }
  assert.equal(uploads.length, names.length, `应有 ${names.length} 个原包上传，实际 ${uploads.length}`);
  // 流水线：第一个原包必须在最后一条主题记录写进 R2 之前就开始上传。
  assert.equal(recordWrites.length >= names.length, true, `每个主题都应写入一条记录，实际 ${recordWrites.length}`);
  assert.equal(begins.length, names.length, `应有 ${names.length} 次 begin，实际 ${begins.length}`);
  assert.equal(checks.length,0,'begin 应同时查重');
  if(!pauseCase)assert.ok(Math.min(...begins) < Math.max(...recordWrites),
    `原包备份没有和 R2 入库并行：首个原包开始上传 ${Math.min(...begins)}，最后一条记录写入 ${Math.max(...recordWrites)}`);
  assert.deepEqual(errors, [], '页面不应有运行时错误');
  if(pauseCase)console.log('PASS: 两项在传、两项等待时暂停并从导入页重试，四条全部恢复且各写一次。');
  else console.log(`PASS: ${names.length} 个主题一次性导入，原包边入库边上传百度（最早 begin 早于最后一条 R2 记录），全部写回 original_baidu，无遗漏、无错误。`);
} finally {
  await browser.close(); server.close();
}
