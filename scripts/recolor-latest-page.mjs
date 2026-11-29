#!/usr/bin/env node
/**
 * 一次性验收脚本：对线上库「最新一页」主题的预览图，用当前取色算法重新采样，
 * 打印「旧自动分类 vs 新自动分类」对照，然后按 --write 把新的 auto_categories /
 * auto_category 写回（batch-patch，单个事务）。
 *
 * 口令只从环境变量 REEDEN_SYNC_TOKEN 读取，不落盘、不打印。
 *
 *   REEDEN_SYNC_TOKEN=xxxx node scripts/recolor-latest-page.mjs
 *   REEDEN_SYNC_TOKEN=xxxx node scripts/recolor-latest-page.mjs --write
 *   REEDEN_SYNC_TOKEN=xxxx node scripts/recolor-latest-page.mjs --write --page=2 --size=24
 */
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(process.env.PLAYWRIGHT_PACKAGE
  || 'C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node_modules/@playwright/cli/node_modules/playwright');
const {chromium} = require('playwright');
const root = fileURLToPath(new URL('..', import.meta.url));

const token = (process.env.REEDEN_SYNC_TOKEN || '').trim();
if (!token) { console.error('缺少 REEDEN_SYNC_TOKEN 环境变量'); process.exit(2); }
const argv = process.argv.slice(2);
const CACHE = path.join(root, '.recolor-cache.json');
const USE_CACHE = argv.includes('--use-cache');
const WRITE = argv.includes('--write');
const ALL = argv.includes('--all');
const startArg = argv.find(a => a.startsWith('--start='));
const pageArg = argv.find(a => a.startsWith('--page='));
const sizeArg = argv.find(a => a.startsWith('--size='));
const PAGE = pageArg ? Number(pageArg.split('=')[1]) : 1;
const SIZE = sizeArg ? Number(sizeArg.split('=')[1]) : 24;
const START = startArg ? Number(startArg.split('=')[1]) : 0;
const wlimitArg = argv.find(a => a.startsWith('--wlimit='));
const WLIMIT = wlimitArg ? Number(wlimitArg.split('=')[1]) : Infinity;
const API = 'https://red-garden-sync.pages.dev';
const SITE = API + '/';
// 自动分类词库：categories 里等于旧 auto 的词是入库脚本复制进去的遗留，重算时清掉。
const AUTO_VOCAB = new Set(['暖色','冷色','暗色','明亮','低饱和','高饱和','阅读主题','红色系','棕色系','橙色系','黄色系','绿色系','青色系','蓝色系','蓝紫系','紫色系','粉色系','灰色系','黑色系','白色系']);

const browser = await chromium.launch({channel: 'msedge', headless: true});
const context = await browser.newContext({viewport: {width: 1280, height: 900}});
const page = await context.newPage();
page.on('pageerror', e => console.error('[pageerror]', e.message));
await context.addInitScript(({base, tok}) => {
  localStorage.setItem('reeden-api-base', base);
  localStorage.setItem('reeden-sync-write-token', tok);
  localStorage.setItem('reeden-auto-resume-queue', 'off');
}, {base: API, tok: token});

// 用线上页面加载真实 app.js（含当前取色函数），这样重新取色用的就是线上正在跑的代码。
await page.goto(SITE, {waitUntil: 'domcontentloaded'});

// 从 app.js 源码里抽取纯函数，注入页面执行，保证与线上代码完全一致。
const source = await fs.readFile(path.join(root, 'site', 'app.js'), 'utf8');
function slice(named) {
  const start = source.indexOf(named);
  if (start < 0) throw new Error('找不到函数 ' + named);
  // 跳过参数列表（参数默认值里可能有 {}），函数体从随后的第一个 { 开始。
  let paren = 0, braceStart = -1;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') paren++;
    else if (ch === ')') paren--;
    else if (ch === '{' && paren <= 0) { braceStart = i; break; }
  }
  if (braceStart < 0) throw new Error('找不到函数体 ' + named);
  let depth = 0, i = braceStart;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return source.slice(start, i);
}
const toneBlock = [
  slice('const TONE = {').replace(/^const TONE/, 'var TONE'),
  slice('function hueColorFamily'),
  slice('function isReaderThemePackage'),
  slice('function toneFamilies'),
  slice('function themeToneCategories'),
  slice('function prWarmFallback'),
  slice('function sampleToneFromPixels'),
].join('\n');
await page.addScriptTag({content: toneBlock + '\nwindow.__toneApi={TONE,sampleToneFromPixels,themeToneCategories};'});

// 强制刷新库（绕过本机快照），拿到全部记录。
const records = await page.evaluate(async (base) => {
  const r = await fetch(base + '/api/library?all=1', {headers: {Authorization: 'Bearer ' + (localStorage.getItem('reeden-sync-write-token') || '')}});
  if (!r.ok) throw new Error('读库失败 ' + r.status + ' ' + (await r.text()).slice(0, 200));
  const d = await r.json();
  return d.items || d.records || [];
}, API);
// 与 UI 默认排序一致：updated_at 倒序，再 name 兜底。
const collator = new Intl.Collator('zh-CN');
const ts = t => Date.parse(t.updated_at || t.created_at || '') || 0;
const themes = records.filter(r => r.kind === 'theme')
  .sort((a, b) => ts(b) - ts(a) || collator.compare(a.name || '', b.name || ''));
const pageItems = ALL ? themes.slice(START) : themes.slice((PAGE - 1) * SIZE, PAGE * SIZE);
console.log(`库中共 ${themes.length} 个主题，${ALL ? `全库重取色（从 ${START} 起）` : `取第 ${PAGE} 页`} ${pageItems.length} 个。`);

// 对每个主题：取预览图 -> canvas 采样 -> 重新算分类。
// 全库模式在浏览器内分批并发（12 路），避免 2362 次跨进程往返导致超时。
const inputs = pageItems.map(theme => ({
  id: theme.id, name: theme.name || theme.family || theme.id,
  preview: theme.preview_light_url || theme.preview_dark_url || '',
  oldAuto: theme.auto_categories || (theme.auto_category ? [theme.auto_category] : []),
  oldCategories: Array.isArray(theme.categories) ? theme.categories : [],
  sha256: theme.record_sha256, details: theme.preview_details || {},
}));
let results;
if (USE_CACHE) {
  const cached = JSON.parse(await fs.readFile(CACHE, 'utf8'));
  const byId = new Map(cached.map(r => [String(r.id), r]));
  results = inputs.map(item => {
    const c = byId.get(String(item.id)) || {};
    return {...item, newAuto: c.newAuto || [], tone: c.tone || null, error: c.error || ''};
  });
  console.log(`从缓存读取 ${cached.length} 条取色结果，匹配本次 ${results.length} 个主题。`);
} else {
const sampledAll = await page.evaluate(async ({base, tok, inputs}) => {
  const out = new Array(inputs.length);
  const CONC = 12;
  async function one(item) {
    const row = {id: item.id, tone: null, cats: [], error: ''};
    if (!item.preview) { row.error = '无预览图'; return row; }
    try {
      let url = item.preview;
      if (/^\/api\//.test(url)) url = base + url;
      const resp = await fetch(url, {headers: {Authorization: 'Bearer ' + tok}});
      if (!resp.ok) throw new Error('预览图 HTTP ' + resp.status);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = () => reject(new Error('图片解码失败')); img.src = objUrl; });
        const c = document.createElement('canvas');
        c.width = 48; c.height = 48;
        const ctx = c.getContext('2d', {willReadFrequently: true});
        ctx.drawImage(img, 0, 0, 48, 48);
        const data = ctx.getImageData(0, 0, 48, 48).data;
        row.tone = window.__toneApi.sampleToneFromPixels(data);
        row.cats = window.__toneApi.themeToneCategories(row.tone, item.details || {});
      } finally { URL.revokeObjectURL(objUrl); }
    } catch (e) { row.error = String(e.message || e); }
    return row;
  }
  let done = 0;
  while (done < inputs.length) {
    const batch = inputs.slice(done, done + CONC);
    const rows = await Promise.all(batch.map(one));
    for (let i = 0; i < rows.length; i++) out[done + i] = rows[i];
    done += batch.length;
    if (done % 240 === 0 || done === inputs.length) console.log('  采样进度', done, '/', inputs.length);
  }
  return out;
}, {base: API, tok: token, inputs});
results = inputs.map((item, i) => {
  const s = sampledAll[i] || {};
  return {...item, newAuto: s.cats || [], tone: s.tone || null, error: s.error || '',
    newCategories: [], removed: []};
});
}

// 清理 categories 里属于自动词库的遗留词（入库脚本复制进去的），保留手动标签。
for (const r of results) {
  r.newCategories = r.oldCategories.filter(c => !AUTO_VOCAB.has(String(c).trim()));
  r.removed = r.oldCategories.filter(c => AUTO_VOCAB.has(String(c).trim()));
}
if (!USE_CACHE && ALL) {
  await fs.writeFile(CACHE, JSON.stringify(results.map(r => ({id: r.id, newAuto: r.newAuto, tone: r.tone, error: r.error}))));
  console.log(`取色结果已缓存到 ${CACHE}`);
}

if (!ALL) {
  console.log('\n=== 重新取色对照（最新一页）===');
  for (const r of results) {
    const tone = r.tone ? `亮${r.tone.light.toFixed(2)} 饱${r.tone.saturation.toFixed(2)} 主色${r.tone.colorFamily || '-'} 占比${(r.tone.hueStrength || 0).toFixed(2)} ${r.tone.warm ? '暖' : '冷'}` : r.error;
    console.log(`- ${r.name}\n    旧 auto: [${r.oldAuto.join('、')}]  新 auto: [${r.newAuto.join('、')}]\n    旧 category: [${r.oldCategories.join('、')}]  清理后: [${r.newCategories.join('、')}] (删除 [${r.removed.join('、')}])\n    取色: ${tone}`);
  }
} else {
  const changed = results.filter(r => !r.error && JSON.stringify(r.newAuto) !== JSON.stringify(r.oldAuto));
  const brown = results.filter(r => r.tone?.colorFamily === '棕色系');
  console.log(`\n=== 全库取色完成：${results.length} 个，${results.filter(r => r.error).length} 个失败，${changed.length} 个分类变化，${brown.length} 个棕色系 ===`);
  for (const r of brown.slice(0, 40)) console.log(`  棕: ${r.name}  [${r.oldAuto.join('、')}] -> [${r.newAuto.join('、')}]`);
}

if (WRITE) {
  // 写回前重新读一次库拿最新 sha256：全库写回耗时长，前面批次成功后库索引会变，
  // 用采样时的旧 sha256 会让后面批次 409。
  const fresh = await page.evaluate(async (base) => {
    const r = await fetch(base + '/api/library?all=1', {headers: {Authorization: 'Bearer ' + (localStorage.getItem('reeden-sync-write-token') || '')}});
    if (!r.ok) throw new Error('刷新 sha256 失败 ' + r.status);
    const d = await r.json();
    const items = d.items || d.records || [];
    return Object.fromEntries(items.map(x => [String(x.id), x.record_sha256]));
  }, API);
  const eligible = results.filter(r => r.newAuto.length && !r.error
    && (JSON.stringify(r.newAuto) !== JSON.stringify(r.oldAuto)
      || JSON.stringify(r.newCategories) !== JSON.stringify(r.oldCategories)));
  // 只写有变化的；未变的跳过，减少无谓 CAS 冲突。
  const changes = eligible.map(r => ({
    kind: 'theme', id: String(r.id), record_sha256: fresh[String(r.id)] || r.sha256,
    categories: r.newCategories, auto_categories: r.newAuto, auto_category: r.newAuto[0] || '',
  }));
  const todo = changes.slice(0, WLIMIT);
  console.log(`\n准备写回 ${todo.length} 条自动分类（本次上限 ${WLIMIT === Infinity ? '不限' : WLIMIT}，待写总数 ${changes.length}）…`);
  let totalOk = 0, totalFail = 0;
  const BATCH = 150;
  for (let off = 0; off < todo.length; off += BATCH) {
    const chunk = todo.slice(off, off + BATCH);
    const res = await page.evaluate(async ({base, changes, tok}) => {
      const r = await fetch(base + '/api/library/batch-patch', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + tok},
        body: JSON.stringify({changes}),
      });
      const d = await r.json();
      return {status: r.status, ok: d.ok, results: d.results || [], error: d.error};
    }, {base: API, changes: chunk, tok: token});
    const ok = (res.results || []).filter(x => x.item).length;
    const failed = (res.results || []).filter(x => !x.item);
    totalOk += ok; totalFail += failed.length;
    console.log(`  批次 ${off / BATCH + 1}: HTTP ${res.status}, 成功 ${ok}, 失败 ${failed.length}` + (res.error ? ` (${res.error})` : ''));
    for (const f of failed.slice(0, 5)) console.log('    失败:', f.id, f.error);
  }
  console.log(`写回合计: 成功 ${totalOk}, 失败 ${totalFail}`);
}

await browser.close();
