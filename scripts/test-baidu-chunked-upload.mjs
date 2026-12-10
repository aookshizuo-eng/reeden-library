// 回归：百度原包备份的分片双段直传（begin / part / finish）。
// 旧的整包 POST 会让 Worker 同时持有整包与分片副本，40MB+ 原包撞内存上限后
// 平台回一条没有正文的 503，界面只能显示「百度上传失败（HTTP 503）」。
// 这里验证拆片后的完整链路、同名同大小复用、以及分片遇到 503 时的重试。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin = 'https://red-garden-sync.pages.dev';
const bucket = new MemoryR2();
const env = {
  ASSETS: bucket, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin,
  BAIDU_APP_KEY: 'appkey1234567890', BAIDU_SECRET_KEY: 'super-secret', BAIDU_APP_NAME: 'RedGarden',
};
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const calls = [];
let remoteFile = null;

async function mockFetch(url, options = {}) {
  const u = new URL(String(url));
  if (u.hostname === 'pan.baidu.com') {
    const method = u.searchParams.get('method');
    assert.ok(u.searchParams.get('access_token'), `${method} 的 access_token 必须在 URL 查询串`);
    if (method === 'list') {
      const dir = u.searchParams.get('dir') || '';
      calls.push({kind: 'list', dir});
      if (dir === '/apps') return new Response(JSON.stringify({errno: 0, list: [], has_more: 0}), {status: 200});
      return new Response(JSON.stringify({errno: 0, list: remoteFile ? [remoteFile] : [], has_more: 0}), {status: 200});
    }
    if (method === 'precreate') {
      const body = Object.fromEntries(options.body);
      calls.push({kind: 'precreate', blocks: JSON.parse(body.block_list), path: body.path, rtype: body.rtype});
      return new Response(JSON.stringify({errno: 0, uploadid: 'up-1', return_type: 0}), {status: 200});
    }
    if (method === 'create') {
      const body = Object.fromEntries(options.body);
      calls.push({kind: 'create', blocks: JSON.parse(body.block_list), uploadid: body.uploadid, path: body.path});
      remoteFile = {path: body.path, server_filename: body.path.split('/').pop(), isdir: 0, size: Number(body.size), fs_id: 'fs-9', md5: 'remote-md5'};
      return new Response(JSON.stringify({errno: 0, fs_id: 'fs-9', path: body.path, size: Number(body.size)}), {status: 200});
    }
  }
  if (u.hostname === 'd.pcs.baidu.com') {
    const partseq = Number(u.searchParams.get('partseq'));
    const chunk = Buffer.from(await options.body.get('file').arrayBuffer());
    calls.push({kind: 'part', partseq, bytes: chunk.length});
    return new Response(JSON.stringify({errno: 0, md5: md5(chunk)}), {status: 200});
  }
  throw new Error(`未预期的外部请求：${url}`);
}

async function call(path, {method = 'GET', body, headers = {}} = {}) {
  const request = new Request(origin + path, {method, headers: {Origin: origin, Authorization: 'Bearer test-token', ...headers}, body});
  const response = await handle(request, env, mockFetch);
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return {status: response.status, data, text, headers: response.headers};
}

await bucket.put('system/library-v1.json', JSON.stringify({version: 1, revision: 'test', records: []}));
await bucket.put('system/baidu-backup-oauth.json', JSON.stringify({access_token: 'at-1', refresh_token: 'rt-1', expires_at: Date.now() + 86400000}));

const size = 9 * 1024 * 1024 + 321;           // 3 片：4MB + 4MB + 余量
const chunkSize = 4 * 1024 * 1024;
const payload = Buffer.alloc(size, 7);
const blocks = [0, 1, 2].map(index => md5(payload.subarray(index * chunkSize, Math.min(size, (index + 1) * chunkSize))));
const name = '多片主题.red';
const body = {name, size, md5: md5(payload), blocks};

// 预检：跨域时自定义头必须被放行，否则请求根本发不出去。
const preflight = await call('/api/backup/baidu/part', {method: 'OPTIONS', headers: {'Access-Control-Request-Headers': 'x-baidu-path'}});
const allowed = preflight.headers.get('Access-Control-Allow-Headers') || '';
for (const header of ['X-Baidu-Uploadid', 'X-Baidu-Path', 'X-Baidu-Partseq']) {
  assert.ok(allowed.includes(header), `CORS 预检必须放行 ${header}：${allowed}`);
}

const begin = await call('/api/backup/baidu/begin', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
assert.equal(begin.status, 200, begin.text);
assert.equal(begin.data.ok, true);
assert.equal(begin.data.reused, false, '首次上传不应判为复用');
assert.equal(begin.data.uploadid, 'up-1');
assert.equal(begin.data.parts, 3, '9MB 应拆成 3 片');
assert.equal(begin.data.path, '/apps/RedGarden/Red-Garden-Backup/多片主题.red');
assert.equal(calls.find(item => item.kind === 'precreate').rtype, '2', 'precreate 必须带 rtype=2，避免覆盖同名原包');

// 第 2 片第一次 503，重试后应成功；其余分片正常。
let failedOnce = false;
{
  const original = mockFetch;
  // 只让 partseq=1 的第一次请求失败。
  mockFetch = async (url, options) => {
    const u = new URL(String(url));
    if (!failedOnce && u.hostname === 'd.pcs.baidu.com' && u.searchParams.get('partseq') === '1') {
      failedOnce = true;
      calls.push({kind: 'part', partseq: 1, bytes: 0, injected503: true});
      return new Response('<html>503 Service Unavailable</html>', {status: 503});
    }
    return original(url, options);
  };
}
const finalBlocks = [...blocks];
for (const index of [0, 1, 2]) {
  const chunk = payload.subarray(index * chunkSize, Math.min(size, (index + 1) * chunkSize));
  const part = await call(`/api/backup/baidu/part?uploadid=up-1&partseq=${index}`, {method: 'POST', headers: {
    'Content-Type': 'application/octet-stream', 'X-Baidu-Uploadid': 'up-1',
    'X-Baidu-Path': encodeURIComponent('/apps/RedGarden/Red-Garden-Backup/多片主题.red'),
    'X-Baidu-Filename': encodeURIComponent(name), 'X-Baidu-Partseq': String(index),
  }, body: chunk});
  assert.equal(part.status, 200, `第 ${index + 1} 片应成功（503 需自动重试）：${part.text}`);
  assert.equal(part.data.md5, md5(chunk));
  finalBlocks[index] = part.data.md5;
}
assert.equal(failedOnce, true, '应真的注入过一次 503');
assert.equal(calls.filter(item => item.kind === 'part' && item.injected503).length, 1);
assert.equal(calls.filter(item => item.kind === 'part' && !item.injected503).length, 3, '3 片各上传一次成功');

const finish = await call('/api/backup/baidu/finish', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name, size, sha256: 'a'.repeat(64), blocks: finalBlocks, uploadid: 'up-1', path: '/apps/RedGarden/Red-Garden-Backup/多片主题.red'})});
assert.equal(finish.status, 200, finish.text);
assert.equal(finish.data.fs_id, 'fs-9');
assert.deepEqual(calls.find(item => item.kind === 'create').blocks, finalBlocks);

// 再次备份同一原包：同名 + 同大小直接复用，不该再 precreate / 传片。
const partsBefore = calls.filter(item => item.kind === 'part').length;
const again = await call('/api/backup/baidu/begin', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
assert.equal(again.data.reused, true, '同名同大小必须复用已有原包');
assert.equal(again.data.parts, 0);
assert.equal(calls.filter(item => item.kind === 'part').length, partsBefore, '复用不得重新上传分片');

// 参数校验：分片数量不匹配、分片超过 4MB、路径越界都必须拒绝。
const wrongBlocks = await call('/api/backup/baidu/begin', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({name: 'x.red', size, md5: 'a'.repeat(32), blocks: [blocks[0]]})});
assert.equal(wrongBlocks.status, 400);
const oversized = await call('/api/backup/baidu/part?uploadid=up-1&partseq=0', {method: 'POST', headers: {'X-Baidu-Uploadid': 'up-1', 'X-Baidu-Path': encodeURIComponent('/apps/RedGarden/x.red'), 'X-Baidu-Partseq': '0'}, body: Buffer.alloc(chunkSize + 1, 1)});
assert.equal(oversized.status, 400, '单请求分片不得超过 4MB');
const escape = await call('/api/backup/baidu/part?uploadid=up-1&partseq=0', {method: 'POST', headers: {'X-Baidu-Uploadid': 'up-1', 'X-Baidu-Path': encodeURIComponent('/etc/passwd'), 'X-Baidu-Partseq': '0'}, body: Buffer.alloc(8, 1)});
assert.equal(escape.status, 400, '分片路径必须限定在 /apps/ 下');

console.log('PASS: 百度原包分片双段直传（begin/part/finish）、503 分片重试、同名复用与参数校验全部通过。');
