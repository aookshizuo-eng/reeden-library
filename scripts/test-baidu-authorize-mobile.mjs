// 手机端授权按钮：window.open 被拦时必须仍然能打开百度授权页。
// 复现的是真实故障：先 await 拿地址、再 window.open，手机上用户手势已失效 → 点了没反应。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const require = createRequire(process.env.PLAYWRIGHT_PACKAGE || import.meta.url), {chromium, devices} = require('playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const AUTH_URL = 'https://openapi.baidu.com/oauth/2.0/authorize?response_type=code&client_id=TESTKEY&redirect_uri=oob&scope=basic+netdisk';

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
  } catch (error) { if (!res.headersSent) res.writeHead(404); res.end(error.message); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge', headless: true});
const errors = [];

async function openSettings(context) {
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/backup/baidu/status', route => route.fulfill({status: 200, contentType: 'application/json',
    body: '{"ok":true,"configured":true,"connected":false,"name":"","expires_at":0}'}));
  await page.route('**/api/backup/baidu/authorize', route => route.fulfill({status: 200, contentType: 'application/json',
    body: JSON.stringify({ok: true, url: AUTH_URL})}));
  await page.route('https://openapi.baidu.com/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8',
    body: '<title>与百度连接</title><p>授权码：TESTCODE</p>'}));
  await page.goto(origin + '/reeden-library/#storage', {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => document.querySelector('#baiduAuthorizeLink') && !document.querySelector('#baiduAuthorizeLink').hidden,
    {}, {timeout: 20000});
  return page;
}

try {
  // 1) 手机 + 弹窗被拦：必须退回当前页跳转，而不是静默失败。
  const mobile = await browser.newContext({...devices['iPhone 13']});
  await mobile.addInitScript(() => {
    localStorage.setItem('reeden-api-base', location.origin);
    localStorage.setItem('reeden-sync-write-token', 'test-token');
    localStorage.setItem('reeden-backup-provider', 'baidu');
    localStorage.setItem('reeden-baidu-connected', 'off');
    localStorage.setItem('reeden-auto-resume-queue', 'off');
    window.open = () => null; // 模拟 iOS/微信 webview 的弹窗拦截
  });
  const phone = await openSettings(mobile);
  const href = await phone.locator('#baiduAuthorizeLink').getAttribute('href');
  assert.equal(href, AUTH_URL, '兜底文字链接必须带真实授权地址');
  assert.equal(await phone.locator('#baiduAuthorizeLink').isVisible(), true, '手机上兜底链接必须可见');
  await phone.locator('#baiduOpenAuthorize').click();
  await phone.waitForURL(/openapi\.baidu\.com\/oauth\/2\.0\/authorize/, {timeout: 15000});
  assert.match(phone.url(), /client_id=TESTKEY/, '弹窗被拦时必须当前页跳到授权地址');
  assert.match(await phone.title(), /百度连接/, '应真的打开了百度授权页');
  await mobile.close();
  console.log('PASS: 手机弹窗被拦时按钮仍能打开百度授权页（当前页跳转）。');

  // 2) 桌面 + 弹窗可用：新标签打开，原页面不跳走。
  const desktop = await browser.newContext({viewport: {width: 1440, height: 960}});
  await desktop.addInitScript(() => {
    localStorage.setItem('reeden-api-base', location.origin);
    localStorage.setItem('reeden-sync-write-token', 'test-token');
    localStorage.setItem('reeden-backup-provider', 'baidu');
    localStorage.setItem('reeden-baidu-connected', 'off');
    localStorage.setItem('reeden-auto-resume-queue', 'off');
  });
  const page = await openSettings(desktop);
  const [popup] = await Promise.all([desktop.waitForEvent('page'), page.locator('#baiduOpenAuthorize').click()]);
  // 先同步开的是 about:blank 占位窗，导航到百度是紧随其后的一步，这里等地址落定。
  await popup.waitForURL(/client_id=TESTKEY/, {timeout: 15000});
  assert.match(popup.url(), /client_id=TESTKEY/, '桌面端应在新闻标签打开授权页');
  assert.match(page.url(), /#storage$/, '桌面端原页面不应跳走');
  await page.waitForFunction(() => /已打开百度授权页面/.test(document.querySelector('#baiduBackupStatus')?.textContent || ''), {}, {timeout: 10000});
  await desktop.close();
  console.log('PASS: 桌面端在新闻标签打开授权页，原页面保持不动。');

  assert.deepEqual(errors, [], '不应有前端异常');
  console.log('PASS: 手机/桌面授权入口全部通过。');

  // 3) APK：主 WebView 不允许离开本站，按钮不硬跳，改成复制链接 + 展示可复制输入框。
  const apk = await browser.newContext({...devices['iPhone 13'], permissions: ['clipboard-read', 'clipboard-write']});
  await apk.addInitScript(() => {
    localStorage.setItem('reeden-api-base', location.origin);
    localStorage.setItem('reeden-sync-write-token', 'test-token');
    localStorage.setItem('reeden-backup-provider', 'baidu');
    localStorage.setItem('reeden-baidu-connected', 'off');
    localStorage.setItem('reeden-auto-resume-queue', 'off');
    window.RedGardenNative = {capability: () => '{"canDelete":true,"pan123Login":true,"shareTarget":true}'};
    window.__opened = 0;
    const realOpen = window.open.bind(window);
    window.open = (...args) => { window.__opened += 1; return realOpen(...args); };
  });
  const app = await openSettings(apk);
  await app.locator('#baiduOpenAuthorize').click();
  await app.waitForFunction(() => /授权链接/.test(document.querySelector('#baiduBackupStatus')?.textContent || ''), {}, {timeout: 15000});
  assert.match(app.url(), /#storage$/, 'APK 内点击授权按钮不应离开本站');
  assert.equal(await app.evaluate(() => window.__opened), 0, 'APK 内不应尝试 window.open');
  assert.equal(await app.locator('#baiduAuthorizeUrl').inputValue(), AUTH_URL, '必须把授权链接摊出来给用户复制');
  assert.equal(await app.locator('#baiduAuthorizeUrlRow').isVisible(), true, '授权链接输入框必须可见');
  const clip = await app.evaluate(() => navigator.clipboard.readText().catch(() => ''));
  assert.equal(clip, AUTH_URL, '点按钮应把授权链接写进剪贴板');
  await apk.close();
  console.log('PASS: APK 内不跳转，改为复制授权链接并展示可复制输入框。');
} finally {
  await browser.close();
  server.close();
}
