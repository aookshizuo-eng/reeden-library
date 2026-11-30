#!/usr/bin/env node
/**
 * 一次性迁移：把误入库到主题库的 Reeden「标题样式」(readerTitleStyle) 记录
 * 迁到收藏库，分类「标题样式」，保留原包字节/哈希，删除旧 theme 记录。
 *
 *   REEDEN_SYNC_TOKEN=xxxx node scripts/migrate-title-style-themes.mjs          # 预览
 *   REEDEN_SYNC_TOKEN=xxxx node scripts/migrate-title-style-themes.mjs --write   # 迁移
 *
 * 口令只从环境变量读，不落盘、不打印。
 */
import {createRequire} from 'node:module';
const require = createRequire(process.env.PLAYWRIGHT_PACKAGE
  || 'C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node_modules/@playwright/cli/node_modules/playwright');
const {chromium} = require('playwright');

const token = (process.env.REEDEN_SYNC_TOKEN || '').trim();
if (!token) { console.error('缺少 REEDEN_SYNC_TOKEN 环境变量'); process.exit(2); }
const WRITE = process.argv.includes('--write');
const API = 'https://red-garden-sync.pages.dev';

const browser = await chromium.launch({channel: 'msedge', headless: true});
const context = await browser.newContext({viewport: {width: 1280, height: 900}});
await context.addInitScript(({base, tok}) => {
  localStorage.setItem('reeden-api-base', base);
  localStorage.setItem('reeden-sync-write-token', tok);
}, {base: API, tok: token});
const page = await context.newPage();
await page.goto(API + '/', {waitUntil: 'domcontentloaded'});

const result = await page.evaluate(async ({base, tok, write}) => {
  const headers = {Authorization: 'Bearer ' + tok};
  const listRes = await fetch(base + '/api/library?all=1', {headers});
  if (!listRes.ok) throw new Error('读库失败 ' + listRes.status);
  const data = await listRes.json();
  const items = data.items || data.records || [];
  // 文件名含「标题样式 - 」或标题含「自制标题」，且当前在主题库。
  const themes = items.filter(x => x.kind === 'theme'
    && /标题样式|自制标题/i.test((x.source_name || '') + ' ' + (x.name || '')));
  const plan = [];
  for (const theme of themes) {
    const sha = String(theme.original_sha256 || theme.sha256 || '');
    const source = String(theme.compressed_url || theme.original_url || theme.library_url || '');
    if (!sha || !source) { plan.push({name: theme.name, skip: '缺少 sha 或原包地址'}); continue; }
    const existing = items.find(a => a.kind === 'asset' && [a.sha256, a.original_sha256].includes(sha));
    if (existing) { plan.push({name: theme.name, skip: '收藏库已存在', assetId: existing.id, themeId: theme.id}); continue; }
    const now = new Date().toISOString();
    const record = {
      kind: 'asset', id: `asset-${sha.slice(0, 16)}`, asset_type: 'red', extension: 'red',
      category: '标题样式', red_category: '标题样式', preview_kind: theme.preview_details?.kind || 'single',
      file_name: theme.source_name || theme.file_name || `${theme.name || '标题样式'}.red`,
      name: theme.name || '', author: '', style: '', tags: [],
      sha256: sha, original_sha256: sha, bytes: theme.bytes || theme.original_size || 0,
      mime: 'application/octet-stream', container_format: theme.container_format || 'red_private_v2',
      compression_supported: false,
      object_url: source, url: source,
      preview_url: theme.preview_light_url || theme.preview_dark_url || '',
      saved_to_cloud: true, cloud: 'cloudflare_r2', sync_status: {library: 'synced'}, sync_error: '',
      created_at: theme.created_at || now, updated_at: now, imported_at: now,
    };
    plan.push({name: theme.name, themeId: theme.id, record, source});
  }

  const out = [];
  for (const item of plan) {
    if (item.skip) { out.push({name: item.name, result: 'skip', reason: item.skip}); continue; }
    if (!write) { out.push({name: item.name, result: 'plan', assetId: item.record.id}); continue; }
    try {
      // 写收藏记录（记录对象 PUT 会由 Worker 更新索引）。
      const bytes = new TextEncoder().encode(JSON.stringify(item.record));
      const shaResp = await crypto.subtle.digest('SHA-256', bytes);
      const shaHex = [...new Uint8Array(shaResp)].map(b => b.toString(16).padStart(2, '0')).join('');
      const putRes = await fetch(base + `/api/objects/records/${shaHex}.json`, {
        method: 'PUT',
        headers: {...headers, 'Content-Type': 'application/json', 'X-Content-SHA256': shaHex},
        body: bytes,
      });
      if (!putRes.ok) throw new Error('写收藏记录失败 ' + putRes.status + ' ' + (await putRes.text()).slice(0, 120));
      // 删除旧主题记录。
      const delRes = await fetch(base + '/api/library', {
        method: 'DELETE',
        headers: {...headers, 'Content-Type': 'application/json'},
        body: JSON.stringify({items: [{kind: 'theme', id: item.themeId}]}),
      });
      if (!delRes.ok) throw new Error('删除旧主题失败 ' + delRes.status + ' ' + (await delRes.text()).slice(0, 120));
      out.push({name: item.name, result: 'migrated', assetId: item.record.id, themeId: item.themeId});
    } catch (e) {
      out.push({name: item.name, result: 'error', error: String(e.message || e)});
    }
  }
  return {totalThemes: items.filter(x => x.kind === 'theme').length, matched: themes.length, out};
}, {base: API, tok: token, write: WRITE});

console.log(`库中主题 ${result.totalThemes} 个，命中标题样式 ${result.matched} 个。`);
for (const item of result.out) {
  console.log(`- ${item.name}: ${item.result}` + (item.reason ? ` (${item.reason})` : '') + (item.error ? ` [${item.error}]` : ''));
}
console.log(WRITE ? '迁移已执行。' : '仅预览，未写回；加 --write 执行迁移。');
await browser.close();
