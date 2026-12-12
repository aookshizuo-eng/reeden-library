// Worker 侧百度原包上传的「上游调用次数」回归。
// 真实账号里备份目录有两千多个原包，百度 list 接口每页最多 1000 条：一次「没命中」
// 的查重要翻 3 页，每页 200~450ms、响应体几百 KB 还要 Worker 解析。以前每条主题
// 都要查两次（客户端 check + begin），批量备份十几条就是几十次翻页串行叠在前面，
// 既慢又把「偶发 502 / 限流」的概率放大成整条主题失败。
// 这里用 mock 上游固定住这些次数：目录索引必须每批只翻一次，上传成功的新文件要
// 立刻进索引，自定义备份目录必须真的生效，create 撞上「已存在」要能按真实目录救回来。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin = 'https://red-garden-sync.pages.dev';
const bucket = new MemoryR2();
const env = {ASSETS: bucket, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin,
  BAIDU_UPLOAD_APP_KEY: 'appkey-for-test', BAIDU_UPLOAD_APP_SECRET: 'secret-for-test', BAIDU_APP_NAME: 'RedGarden'};
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const json = data => new Response(JSON.stringify(data), {status: 200});
const FOLDER = '/apps/RedGarden/Red-Garden-Backup';
const BACKLOG = 2400; // 3 页：1000 + 1000 + 400，模拟「库里两千多个原包」
const BASE = Array.from({length: BACKLOG}, (_, index) => ({name: `历史原包-${String(index).padStart(4, '0')}.red`, size: 1024, fs_id: `fs-old-${index}`}));

const files = new Map(); // dir -> Map(name -> {size, fs_id})
const listCalls = [];
let precreateCalls = 0, createCalls = 0, partCalls = 0;
let failNextCreateAsExists = false;

function folderOf(dir) {
  if (!files.has(dir)) files.set(dir, new Map(dir === FOLDER ? BASE.map(item => [item.name, {size: item.size, fs_id: item.fs_id}]) : []));
  return files.get(dir);
}
async function mockFetch(url, options = {}) {
  const u = new URL(String(url));
  const form = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : {};
  if (u.hostname === 'openapi.baidu.com') return json({access_token: 'at-1', refresh_token: 'rt-1', expires_in: 2592000, baidu_user_name: '会员账号'});
  if (u.pathname.includes('/xpan/file')) {
    const method = u.searchParams.get('method');
    if (method === 'list') {
      const dir = u.searchParams.get('dir') || '', start = Number(u.searchParams.get('start') || 0);
      listCalls.push({dir, start});
      if (dir === '/apps') return json({errno: 0, list: [{path: '/apps/RedGarden', server_filename: 'RedGarden', isdir: 1}], has_more: 0});
      const entries = [...folderOf(dir).entries()];
      const page = entries.slice(start, start + 1000).map(([name, item]) => ({path: `${dir}/${name}`, server_filename: name, isdir: 0, size: item.size, fs_id: item.fs_id, md5: ''}));
      return json({errno: 0, list: page, has_more: start + 1000 < entries.length ? 1 : 0});
    }
    if (method === 'precreate') {
      precreateCalls++;
      assert.ok(u.searchParams.get('access_token'), 'precreate 的 access_token 必须在查询串');
      return json({errno: 0, uploadid: `up-${precreateCalls}`, return_type: 0});
    }
    if (method === 'create') {
      createCalls++;
      const path = String(form.path || ''), size = Number(form.size);
      if (failNextCreateAsExists) {
        failNextCreateAsExists = false;
        // 模拟「上一次 create 其实成功了、响应丢了」：目录里已经有同名同大小的文件。
        folderOf(path.slice(0, path.lastIndexOf('/'))).set(path.split('/').pop(), {size, fs_id: 'fs-recovered'});
        return json({errno: 31061, error_msg: '文件已存在'});
      }
      const dir = path.slice(0, path.lastIndexOf('/')), name = path.split('/').pop();
      folderOf(dir).set(name, {size, fs_id: `fs-${name}`});
      return json({errno: 0, fs_id: `fs-${name}`, path, size});
    }
    throw new Error(`未预期的 xpan 方法：${method}`);
  }
  if (u.hostname === 'd.pcs.baidu.com') {
    partCalls++;
    const chunk = await options.body.get('file').arrayBuffer();
    return json({errno: 0, md5: md5(Buffer.from(chunk))});
  }
  throw new Error(`未预期的外部请求：${url}`);
}
async function call(path, {method = 'GET', body, headers = {}} = {}) {
  const request = new Request(origin + path, {method, headers: {Origin: origin, Authorization: 'Bearer test-token', ...headers}, body});
  const response = await handle(request, env, mockFetch);
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return {status: response.status, data, text};
}
// 6 片 + 1 字节 → 1 片；为了少打请求，正文按 1 片（4MB 内）上传。
const CHUNK = 1024 * 1024;
async function uploadTheme(name, {folder = 'Red-Garden-Backup', expectReused = false} = {}) {
  const payload = Buffer.alloc(CHUNK, 1);
  const blocks = [md5(payload)];
  const begin = await call('/api/backup/baidu/begin', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name, size: payload.length, md5: md5(payload), blocks, folder})});
  assert.equal(begin.status, 200, begin.text);
  if (expectReused) { assert.equal(begin.data.reused, true, `${name} 应命中已有文件：${begin.text}`); return begin.data; }
  assert.equal(begin.data.reused, false, `${name} 不应被当成已有文件：${begin.text}`);
  const remotePath = begin.data.path;
  assert.ok(remotePath.includes(`/${folder}/`), `自定义备份目录必须生效，实际 ${remotePath}`);
  const part = await call(`/api/backup/baidu/part?uploadid=${encodeURIComponent(begin.data.uploadid)}&partseq=0`, {method: 'POST', body: payload,
    headers: {'Content-Type': 'application/octet-stream', 'X-Baidu-Uploadid': encodeURIComponent(begin.data.uploadid),
      'X-Baidu-Path': encodeURIComponent(remotePath), 'X-Baidu-Filename': encodeURIComponent(name), 'X-Baidu-Partseq': '0'}});
  assert.equal(part.status, 200, part.text);
  const finish = await call('/api/backup/baidu/finish', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name, size: payload.length, md5: md5(payload), sha256: 'a'.repeat(64), blocks: [part.data.md5 || blocks[0]], uploadid: begin.data.uploadid, path: remotePath})});
  assert.equal(finish.status, 200, finish.text);
  assert.equal(finish.data.ok, true);
  return finish.data;
}

await bucket.put('system/baidu-backup-oauth.json', JSON.stringify({access_token: 'at-1', refresh_token: 'rt-1', expires_at: Date.now() + 20 * 86400 * 1000, name: '会员账号'}));

// 1) 6 条新主题连续上传：目录只允许翻一次（3 页），不能每条主题都翻 3 页。
const names = Array.from({length: 6}, (_, index) => `批量原包-${index}.red`);
for (const name of names) await uploadTheme(name);
const pagesAfterBatch = listCalls.length;
assert.equal(pagesAfterBatch <= 4, true, `6 条主题的上游目录翻页应 ≤ 4 页（一次索引 3 页），实际 ${pagesAfterBatch} 页：${JSON.stringify(listCalls)}`);
assert.equal(createCalls, names.length, '每条主题都应创建一次文件');
assert.equal(precreateCalls, names.length, '每条主题都应预上传一次');

// 2) 索引已热：紧接着的 3 条主题不应再翻目录（自己的上传已经写进索引）。
for (const name of ['热索引-1.red', '热索引-2.red', '热索引-3.red']) await uploadTheme(name);
assert.equal(listCalls.length, pagesAfterBatch, `索引热了以后不应再翻目录，实际新增 ${listCalls.length - pagesAfterBatch} 页`);

// 3) 同名同大小 → 直接复用，不再预上传（幂等补记路径）。
const reusedBefore = precreateCalls;
await uploadTheme('批量原包-0.red', {expectReused: true});
assert.equal(precreateCalls, reusedBefore, '命中已有文件时不得再预上传');

// 4) 自定义备份目录：体里的 folder 必须真正生效（以前只读头部，自定义目录被忽略）。
await uploadTheme('自定义目录-1.red', {folder: 'Red-Garden-自建'});

// 5) create 撞上「文件已存在」：查真实目录按大小确认，当作成功救回来。
failNextCreateAsExists = true;
const recovered = await uploadTheme('响应丢失-1.red');
assert.equal(recovered.fs_id, 'fs-recovered', `「已存在」应救回已有文件，实际 ${JSON.stringify(recovered)}`);

assert.equal(partCalls >= names.length + 4, true, '分片必须真的走 superfile2');
console.log(`PASS: 6+3+1+1 条原包上传只翻 ${pagesAfterBatch} 页目录（无缓存时需 ${names.length * 3} 页以上），`
  + `自定义目录生效、同名复用不重传、create「已存在」按真实目录救回。`);
