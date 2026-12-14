// Worker 侧百度原包上传的「上游调用次数」回归。
// 真实账号里备份目录有两千多个原包，百度 list 接口每页最多 1000 条：一次「没命中」
// 的查重要翻 3 页，每页 200~450ms、响应体几百 KB 还要 Worker 解析。以前每条主题
// 都要查两次（客户端 check + begin），批量备份十几条就是几十次翻页串行叠在前面，
// 既慢又把「偶发 502 / 限流」的概率放大成整条主题失败。
// 这里用 mock 上游固定住这些次数：整份清单只翻一次并落进 R2，
// 冷启动（isolate 换新）不再翻目录，上传成功的新文件要立刻进清单，
// 自定义备份目录必须真的生效，create 撞上「已存在」要能按真实目录救回来。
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
      const page = entries.slice(start, start + 1000).map(([name, item]) => ({path: `${dir}/${name}`, server_filename: name, isdir: 0, size: item.size, fs_id: item.fs_id, md5: item.md5 || ''}));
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
        // 目录的摘要与原文件一致才可救回，缺少摘要的反例见 test-baidu-integrity。
        folderOf(path.slice(0, path.lastIndexOf('/'))).set(path.split('/').pop(), {size, fs_id: 'fs-recovered', md5: JSON.parse(form.block_list)[0]});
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
// currentEnv 默认就是同一个 env 对象；测「isolate 被回收」时换成新对象身份，
// 迫使 Worker 只能从 R2 读清单（WeakMap 里那份按 env 隔离，自然取不到）。
let currentEnv = env;
async function call(path, {method = 'GET', body, headers = {}} = {}) {
  const request = new Request(origin + path, {method, headers: {Origin: origin, Authorization: 'Bearer test-token', ...headers}, body});
  const response = await handle(request, currentEnv, mockFetch);
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return {status: response.status, data, text};
}
// 6 片 + 1 字节 → 1 片；为了少打请求，正文按 1 片（4MB 内）上传。
const CHUNK = 1024 * 1024;
const SHA = 'b'.repeat(64);
// 直接改 R2 里那份清单，模拟「时间过去了」和「别的设备只在清单上留了一条」。
async function rewriteIndex(mutate) {
  const object = await bucket.get('system/baidu-index-v1.json');
  const data = JSON.parse(await object.text());
  mutate(data);
  await bucket.put('system/baidu-index-v1.json', JSON.stringify(data));
}
async function uploadTheme(name, {folder = 'Red-Garden-Backup', expectReused = false, sha256 = SHA} = {}) {
  const payload = Buffer.alloc(CHUNK, 1);
  const blocks = [md5(payload)];
  const begin = await call('/api/backup/baidu/begin', {method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name, size: payload.length, md5: md5(payload), sha256, blocks, folder})});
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
    body: JSON.stringify({name, size: payload.length, md5: md5(payload), sha256, blocks: [part.data.md5 || blocks[0]], uploadid: begin.data.uploadid, path: remotePath})});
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

// 3) 同名 + 同大小 + 同 sha256 → 直接复用，不再预上传（幂等补记路径）。
const reusedBefore = precreateCalls;
await uploadTheme('批量原包-0.red', {expectReused: true});
assert.equal(precreateCalls, reusedBefore, '命中已有文件时不得再预上传');
// 客户端的 check 也必须走同一份清单：命中就直接判「已备份」，连预上传都不用。
const pagesBeforeCheck = listCalls.length;
const checked = await call('/api/backup/baidu/check', {method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({name: '批量原包-0.red', size: CHUNK, sha256: SHA, folder: 'Red-Garden-Backup'})});
assert.equal(checked.status, 200, checked.text);
assert.equal(checked.data.exists, true, `check 应命中清单里的原包：${checked.text}`);
assert.equal(checked.data.matches, true);
assert.equal(listCalls.length, pagesBeforeCheck, 'check 命中时不应翻目录');

// 4) 自定义备份目录：体里的 folder 必须真正生效（以前只读头部，自定义目录被忽略）。
await uploadTheme('自定义目录-1.red', {folder: 'Red-Garden-自建'});

// 5) create 撞上「文件已存在」：查真实目录按大小及摘要确认，当作成功救回来。
failNextCreateAsExists = true;
const recovered = await uploadTheme('响应丢失-1.red');
assert.equal(recovered.fs_id, 'fs-recovered', `「已存在」应救回已有文件，实际 ${JSON.stringify(recovered)}`);

assert.equal(partCalls >= names.length + 4, true, '分片必须真的走 superfile2');

// 6) 清单真的落进了 R2：两千多个文件的清单必须是一份小 JSON。
const indexKey = 'system/baidu-index-v1.json';
const indexObject = await bucket.get(indexKey);
assert.ok(indexObject, '备份目录清单必须持久化到 R2');
const indexData = JSON.parse(await indexObject.text());
const indexEntry = indexData.dirs[FOLDER];
assert.ok(indexEntry, `清单里必须有 ${FOLDER}`);
for (const name of names) assert.ok(indexEntry.files[name], `刚上传的 ${name} 必须立刻进清单`);
assert.equal(Number(indexEntry.files[names[0]].size), CHUNK, '清单条目必须记真实大小');
assert.equal(indexEntry.files[names[0]].sha, SHA, '清单条目必须记下内容 SHA256，否则又退回按名字比对');
assert.ok(indexObject.size < 260 * 1024, `2400 个文件的清单应很小，实际 ${indexObject.size} 字节`);

// 7) isolate 被回收（新 env 对象、同一 R2）：不许再翻目录，直接用清单。
const pagesBeforeCold = listCalls.length;
currentEnv = {...env};
await uploadTheme('冷启动-1.red');
assert.equal(listCalls.length, pagesBeforeCold, `冷启动后不应再翻目录，实际新增 ${listCalls.length - pagesBeforeCold} 页`);

// 8) 清单一天核对一次（不是每次上传都核对）：超过一天只重翻一次，之后继续复用。
await rewriteIndex(data => { data.dirs[FOLDER].refreshed_at = Date.now() - 25 * 60 * 60 * 1000; });
currentEnv = {...env}; // 再一次冷启动：只能从 R2 读到「该核对」的清单
const pagesBeforeStale = listCalls.length;
await uploadTheme('过期清单-1.red');
assert.equal(listCalls.length - pagesBeforeStale, 3, `该核对的清单只应重翻一次（3 页），实际 ${listCalls.length - pagesBeforeStale} 页`);
await uploadTheme('过期清单-2.red');
await uploadTheme('过期清单-3.red');
assert.equal(listCalls.length - pagesBeforeStale, 3, '重翻之后的主题必须复用新清单，不能再翻页');
// 重翻目录拿不到 sha，但同名同大小的旧条目必须把 sha 带回来，否则内容比对就退化了。
// 这里必须重新读文件：上面那个 indexEntry 是翻目录之前解析的旧对象，用它断言会永远通过。
const afterRefresh = JSON.parse(await (await bucket.get(indexKey)).text());
assert.equal(afterRefresh.dirs[FOLDER].files[names[0]].sha, SHA, '重新翻目录后必须沿用已知的 SHA256，不能只剩名字+大小');
assert.equal(Number(afterRefresh.dirs[FOLDER].refreshed_at) > 0, true);

// 9) 条目太久没被真实目录确认（超过 3 天）就不许凭它判「已存在」：网盘里那份可能
//    早被删了，宁可让 precreate 去问百度（同名同内容会秒传，零字节）。
await rewriteIndex(data => {
  const entry = data.dirs[FOLDER].files['历史原包-0000.red'];
  entry.size = CHUNK; // 清单里写着同名同大小，若直接信任就会被判「已备份」
  entry.at = Date.now() - 4 * 24 * 60 * 60 * 1000;
  data.dirs[FOLDER].refreshed_at = Date.now(); // 清单本身是新的，只有这一条陈旧
});
currentEnv = {...env};
folderOf(FOLDER).set('历史原包-0000.red', {size: CHUNK, fs_id: 'fs-old-0'});
const precreateBeforeTrust = precreateCalls;
const stale = await uploadTheme('历史原包-0000.red');
assert.equal(precreateCalls, precreateBeforeTrust + 1, '陈旧条目必须让 precreate 去问百度，不能直接判已备份');
assert.equal(stale.reused, false);

// 10) 同名同大小但内容不同（重新导出的同名主题）：既不能判「已备份」，也不能覆盖
//     网盘里那份旧内容，必须换个带 MD5 短码的名字单独存。
const OTHER_SHA = 'c'.repeat(64);
await uploadTheme('内容变了.red');
const precreateBeforeConflict = precreateCalls;
const conflict = await uploadTheme('内容变了.red', {sha256: OTHER_SHA});
assert.equal(precreateCalls, precreateBeforeConflict + 1, 'sha 不同必须真的重新上传，不能凭同名同大小判已备份');
assert.notEqual(conflict.path, `${FOLDER}/内容变了.red`, '内容不同绝不能覆盖网盘里已有的同名原包');
assert.ok(/-[a-f0-9]{8}\.red$/.test(conflict.path), `内容不同应改名带 MD5 短码，实际 ${conflict.path}`);
// check 同样按内容判：同 sha 才算已备份，不同 sha 只算「名字被占」。
const sameCheck = await call('/api/backup/baidu/check', {method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({name: '内容变了.red', size: CHUNK, sha256: SHA, folder: 'Red-Garden-Backup'})});
assert.equal(sameCheck.data.exists, true);
assert.equal(sameCheck.data.matches, true, `同 sha 应判已备份：${sameCheck.text}`);
const diffCheck = await call('/api/backup/baidu/check', {method: 'POST', headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({name: '内容变了.red', size: CHUNK, sha256: OTHER_SHA, folder: 'Red-Garden-Backup'})});
assert.equal(diffCheck.data.exists, true);
assert.equal(diffCheck.data.matches, false, `同名同大小但 sha 不同，check 不能判已备份：${diffCheck.text}`);
currentEnv = env;
console.log(`PASS: 清单落进 R2（${indexObject.size} 字节，含每条的 SHA256），6+3+1+1 条原包上传只翻 ${pagesAfterBatch} 页目录`
  + `（无清单时需 ${names.length * 3} 页以上），冷启动 0 页、一天核对一次只重翻 3 页，`
  + `同名+同大小+同 sha 才复用、内容不同必须改名不覆盖、create「已存在」按真实目录救回、陈旧条目不误判已备份。`);
