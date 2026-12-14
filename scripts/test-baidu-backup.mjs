// Worker 侧百度原包备份回归：用 mock 上游验证 OAuth(oob) → 查重 → 预上传 →
// 分片 → 创建文件 → 结果写回 → 恢复补记 → 令牌刷新的完整链路。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin = 'https://red-garden-sync.pages.dev';
const bucket = new MemoryR2();
const env = {
  ASSETS: bucket, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin,
  BAIDU_APP_KEY: 'appkey1234567890', BAIDU_SECRET_KEY: 'super-secret-should-never-leak', BAIDU_APP_NAME: 'RedGarden',
};
const md5 = bytes => createHash('md5').update(bytes).digest('hex');
const calls = [];
let remoteFile = null;
let refreshCount = 0;

async function mockFetch(url, options = {}) {
  const u = new URL(String(url));
  const body = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : {};
  if (u.hostname === 'openapi.baidu.com') {
    calls.push({kind: 'oauth', grant: body.grant_type || u.searchParams.get('grant_type')});
    if ((body.grant_type || u.searchParams.get('grant_type')) === 'refresh_token') {
      refreshCount++;
      return new Response(JSON.stringify({access_token: 'at-refreshed', refresh_token: 'rt-refreshed', expires_in: 2592000}), {status: 200});
    }
    return new Response(JSON.stringify({access_token: 'at-1', refresh_token: 'rt-1', expires_in: 2592000, baidu_user_name: '会员账号', scope: 'basic netdisk'}), {status: 200});
  }
  if (u.pathname.includes('/xpan/file')) {
    const method = u.searchParams.get('method') || body.method;
    // 百度写接口只从查询串读 access_token；放表单体会被判 error 3。
    if (method === 'precreate' || method === 'create' || method === 'filemanager') {
      assert.ok(u.searchParams.get('access_token'), `${method} 的 access_token 必须在 URL 查询串`);
      assert.ok(!('access_token' in body), `${method} 的 access_token 不能放进表单体`);
    }
    if (method === 'list') {
      const dir = u.searchParams.get('dir') || body.dir || '';
      calls.push({kind: 'list', dir});
      // 自动认领应用目录时会先列 /apps；这里模拟账号下只有一个应用。
      if (dir === '/apps') return new Response(JSON.stringify({errno: 0, list: [{path: '/apps/RedGarden', server_filename: 'RedGarden', isdir: 1}], has_more: 0}), {status: 200});
      return new Response(JSON.stringify({errno: 0, list: remoteFile ? [remoteFile] : [], has_more: 0}), {status: 200});
    }
    if (method === 'precreate') {
      calls.push({kind: 'precreate', blocks: JSON.parse(body.block_list), rtype: body.rtype, path: body.path});
      return new Response(JSON.stringify({errno: 0, uploadid: 'upload-id-1', return_type: 0, block_list: [0, 0]}), {status: 200});
    }
    if (method === 'create') {
      if (body.isdir === '1') {
        calls.push({kind: 'mkdir', path: body.path});
        return new Response(JSON.stringify({errno: 0, fs_id: 'dir-1'}), {status: 200});
      }
      calls.push({kind: 'create', blocks: JSON.parse(body.block_list), rtype: body.rtype, uploadid: body.uploadid});
      remoteFile = {path: body.path, server_filename: String(body.path).split('/').pop(), isdir: 0, size: Number(body.size), fs_id: 'fs-123', md5: 'whole-md5'};
      return new Response(JSON.stringify({errno: 0, fs_id: 'fs-123', path: body.path, size: Number(body.size)}), {status: 200});
    }
  }
  if (u.hostname === 'd.pcs.baidu.com') {
    calls.push({kind: 'part', partseq: Number(u.searchParams.get('partseq'))});
    const chunk = await options.body.get('file').arrayBuffer();
    return new Response(JSON.stringify({errno: 0, md5: md5(Buffer.from(chunk))}), {status: 200});
  }
  throw new Error(`未预期的外部请求：${url}`);
}

async function call(path, {method = 'GET', body, headers = {}, runtime = env} = {}) {
  const request = new Request(origin + path, {method, headers: {Origin: origin, Authorization: 'Bearer test-token', ...headers}, body});
  const response = await handle(request, runtime, mockFetch);
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return {status: response.status, data, text};
}

// 共享库里放一条待备份主题，结果写回要真的落到记录上。
await bucket.put('system/library-v1.json', JSON.stringify({version: 1, revision: 'test', records: [{
  kind: 'theme', id: 'theme-baidu-test', name: '百度备份测试', original_url: 'originals/test.red', original_sha256: 'sha',
  original_size: 5 * 1024 * 1024 + 123, original_md5: '', saved_to_cloud: true,
}]}));

const config = await call('/api/backup/baidu/config');
assert.equal(config.status, 200);
assert.equal(config.data.configured, true);
assert.equal(config.data.appKeyMasked.includes('secret'), false);
assert.equal(config.data.redirectUri, 'oob');

const authorize = await call('/api/backup/baidu/authorize');
assert.equal(authorize.status, 200);
assert.match(authorize.data.url, /client_id=appkey1234567890/);
assert.match(authorize.data.url, /redirect_uri=oob/);

const token = await call('/api/backup/baidu/token', {method: 'POST', body: JSON.stringify({code: 'auth-code-1'})});
assert.equal(token.status, 200);
assert.equal(token.data.connected, true);
assert.equal(token.data.name, '会员账号');
assert.doesNotMatch(token.text, /super-secret-should-never-leak/);

const status = await call('/api/backup/baidu/status');
assert.equal(status.data.connected, true);
assert.doesNotMatch(status.text, /at-1|rt-1|super-secret/);

const check = await call('/api/backup/baidu/check', {method: 'POST', body: JSON.stringify({name: '百度备份测试.red', size: 5 * 1024 * 1024 + 123, md5: 'x'.repeat(32)})});
assert.equal(check.data.exists, false);

const payload = Buffer.alloc(5 * 1024 * 1024 + 123, 7);
const chunkSize = 4 * 1024 * 1024;
const blocks = [md5(payload.subarray(0, chunkSize)), md5(payload.subarray(chunkSize))];
const upload = await call('/api/backup/baidu/upload', {method: 'POST', body: payload, headers: {
  'Content-Type': 'application/octet-stream',
  'X-Baidu-Filename': encodeURIComponent('百度备份测试.red'),
  'X-Baidu-Size': String(payload.length),
  'X-Baidu-MD5': md5(payload),
  'X-Baidu-SHA256': createHash('sha256').update(payload).digest('hex'),
  'X-Baidu-Blocks': JSON.stringify(blocks),
}});
assert.equal(upload.status, 200, upload.text);
assert.equal(upload.data.ok, true);
assert.equal(upload.data.fs_id, 'fs-123');
assert.equal(calls.filter(item => item.kind === 'precreate').length, 1);
assert.equal(calls.filter(item => item.kind === 'part').length, 2);
assert.deepEqual(calls.filter(item => item.kind === 'part').map(item => item.partseq), [0, 1]);
// autoinit=1 会自动建整条目录链，逐级 mkdir 是每文件 2.4 秒的纯浪费。
assert.equal(calls.filter(item => item.kind === 'mkdir').length, 0, '上传原包不应逐级 mkdir（百度 autoinit 自动建目录）');
const create = calls.find(item => item.kind === 'create');
assert.deepEqual(create.blocks, [md5(payload.subarray(0, chunkSize)), md5(payload.subarray(chunkSize))]);
// rtype=2：同名但分片不同时由网盘自动改名，绝不覆盖已有原包。
assert.equal(create.rtype, '2');
assert.equal(calls.find(item => item.kind === 'precreate').rtype, '2');

const result = await call('/api/backup/baidu/result', {method: 'POST', body: JSON.stringify({theme_id: 'theme-baidu-test', md5: md5(payload), result: upload.data})});
assert.equal(result.status, 200, result.text);
assert.equal(result.data.item.original_baidu.key, '/apps/RedGarden/Red-Garden-Backup/百度备份测试.red');
assert.equal(result.data.item.original_baidu_error, '');

// 回归：并发批次里记录版本变化（原包从 R2 迁到网盘，original_url 由非空变空）。
// 旧写回要求 current.original_url === source.original_url，直接返回 409，明明上传
// 成功却让主题变回「未备份」。现在只按稳定 kind+id 定位，必须仍能写回。
const changed = JSON.parse(JSON.stringify(result.data.item));
changed.original_url = ''; // 模拟记录已被别的写操作更新
changed.updated_at = new Date(Date.now() + 5000).toISOString();
const indexKey = 'system/library-v1.json';
const library = JSON.parse(await (await bucket.get(indexKey)).text());
const at = library.records.findIndex(row => row.id === 'theme-baidu-test');
assert.ok(at >= 0, '库里应能找到刚备份的主题');
library.records[at] = changed;
await bucket.put(indexKey, JSON.stringify(library));
const raced = await call('/api/backup/baidu/result', {method: 'POST', body: JSON.stringify({theme_id: 'theme-baidu-test', md5: md5(payload), result: upload.data})});
assert.equal(raced.status, 200, '记录版本变化不应让备份写回失败：' + raced.text);
assert.equal(raced.data.item.original_baidu.key, '/apps/RedGarden/Red-Garden-Backup/百度备份测试.red');
// 补记/重试（result 为空）时也不能抹掉已备份的 key。
const retryWrite = await call('/api/backup/baidu/result', {method: 'POST', body: JSON.stringify({theme_id: 'theme-baidu-test', md5: md5(payload), error: '延迟补记'})});
assert.equal(retryWrite.status, 200);
assert.equal(retryWrite.data.item.original_baidu.key, '/apps/RedGarden/Red-Garden-Backup/百度备份测试.red', '补记不得抹掉已写入的备份 key');
assert.equal(retryWrite.data.item.original_baidu_error, '');

// 恢复场景：本地字节丢失，目录里已有文件 → 直接幂等补记，不再 precreate/PUT。
const resumed = await call('/api/backup/baidu/upload', {method: 'POST', body: payload, headers: {
  'Content-Type': 'application/octet-stream',
  'X-Baidu-Filename': encodeURIComponent('百度备份测试.red'),
  'X-Baidu-Size': String(payload.length),
  'X-Baidu-MD5': md5(payload),
  'X-Baidu-Blocks': JSON.stringify(blocks),
}});
assert.equal(resumed.data.reused, true);
assert.equal(calls.filter(item => item.kind === 'precreate').length, 1, '命中已有文件时不得重新预上传');
assert.equal(calls.filter(item => item.kind === 'part').length, 2, '命中已有文件时不得重新分片上传');

// 令牌过期：下一次查询应自动刷新，且刷新值写回 R2。
const stored = JSON.parse(await (await bucket.get('system/baidu-backup-oauth.json')).text());
stored.expires_at = Date.now() - 1000;
await bucket.put('system/baidu-backup-oauth.json', JSON.stringify(stored));
const afterRefresh = await call('/api/backup/baidu/check', {method: 'POST', body: JSON.stringify({name: '百度备份测试.red', size: payload.length})});
assert.equal(afterRefresh.data.exists, true);
assert.equal(refreshCount, 1);
const refreshed = JSON.parse(await (await bucket.get('system/baidu-backup-oauth.json')).text());
assert.equal(refreshed.access_token, 'at-refreshed');

const denied = await handle(new Request(origin + '/api/backup/baidu/status', {headers: {Origin: origin}}), env, mockFetch);
assert.equal(denied.status, 401);

// 应用名没配成变量的场景：授权后列 /apps 自动认领唯一应用目录，并缓存到 R2。
const bucket2 = new MemoryR2();
const autoEnv = {ASSETS: bucket2, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin,
  BAIDU_APP_KEY: 'appkey1234567890', BAIDU_SECRET_KEY: 'super-secret-should-never-leak'};
await bucket2.put('system/library-v1.json', JSON.stringify({version: 1, revision: 'test', records: []}));
const autoToken = await call('/api/backup/baidu/token', {method: 'POST', body: JSON.stringify({code: 'auth-code-2'}), runtime: autoEnv});
assert.equal(autoToken.data.connected, true);
const autoPayload = Buffer.alloc(1024, 3);
const autoUpload = await call('/api/backup/baidu/upload', {method: 'POST', body: autoPayload, headers: {
  'Content-Type': 'application/octet-stream',
  'X-Baidu-Filename': encodeURIComponent('自动目录.red'),
  'X-Baidu-Size': String(autoPayload.length),
  'X-Baidu-MD5': md5(autoPayload),
  'X-Baidu-Blocks': JSON.stringify([md5(autoPayload)]),
}, runtime: autoEnv});
assert.equal(autoUpload.status, 200, autoUpload.text);
assert.equal(autoUpload.data.path, '/apps/RedGarden/Red-Garden-Backup/自动目录.red');
const appCache = JSON.parse(await (await bucket2.get('system/baidu-backup-app.json')).text());
assert.equal(appCache.appName, 'RedGarden');
const appsListCalls = calls.filter(item => item.kind === 'list' && item.dir === '/apps').length;
assert.equal(appsListCalls, 1, '应用目录只应自动识别一次，之后走 R2 缓存');

// Pages 入口曾把 ExecutionContext 当第三个参数传给 handle，导致每个百度请求
// 都报 "fetchImpl is not a function"；入口必须兜底成全局 fetch。
const ctxLike = {waitUntil() {}, passThroughOnException() {}};
const ctxResponse = await handle(new Request(origin + '/api/backup/baidu/status', {headers: {Origin: origin}}), env, ctxLike);
assert.notEqual(ctxResponse.status, 500);
assert.ok(!(await ctxResponse.text()).includes('fetchImpl is not a function'));

console.log('PASS: 百度网盘 OAuth、分片上传、幂等补记、令牌刷新、应用目录自动识别与结果写回全部通过。');
