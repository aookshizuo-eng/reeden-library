// 隔离 Worker 与真实网盘。走实际 HTTP 接口和 R2 清单，故障只注入上游边界。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin = 'https://local.invalid';
const dir = '/apps/RedGarden/Red-Garden-Backup';
const chunk = 4 * 1024 * 1024;
const hash = (bytes, alg = 'md5') => createHash(alg).update(bytes).digest('hex');
const name = '原包.red', path = dir + '/' + name;
const data = Buffer.from('保留原包与同步状态');
function manifest(bytes = data) {
  const blocks = [];
  for (let i = 0; i < bytes.length; i += chunk) blocks.push(hash(bytes.subarray(i, i + chunk)));
  return {name, size: bytes.length, md5: hash(bytes), sha256: hash(bytes, 'sha256'), blocks,
    sliceMd5: hash(bytes.subarray(0, 256 * 1024))};
}
const source = manifest();
const finish = {...source, uploadid: 'session', path};
const receipt = {path, size: data.length, fs_id: 'one', isdir: 0, server_filename: name};

async function scenario(opts = {}) {
  const bucket = new MemoryR2();
  const env = {ASSETS: bucket, SYNC_WRITE_TOKEN: 'local', ALLOWED_ORIGINS: origin,
    BAIDU_APP_KEY: 'local', BAIDU_SECRET_KEY: 'local', BAIDU_APP_NAME: 'RedGarden'};
  await bucket.put('system/baidu-backup-oauth.json', JSON.stringify({access_token: 'local', expires_at: Date.now() + 86400000}));
  await bucket.put('system/library-v1.json', JSON.stringify({version: 1, records: [{kind: 'theme', id: 'theme',
    original_sha256: source.sha256, original_size: data.length, original_md5: source.md5}]}));
  const calls = [];
  const files = opts.files || [];
  const upstream = async (url, init) => {
    const query = new URL(url).searchParams;
    const method = query.get('method');
    const entry = {method, form: init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : {}};
    calls.push(entry);
    if (method === 'list') {
      if (opts.list) return opts.list(entry, query);
      return Response.json({errno: 0, list: files, has_more: 0});
    }
    if (method === 'precreate') return Response.json({errno: 0, ...opts.precreate || {uploadid: 'session', return_type: 1}});
    if (method === 'upload') {
      const bytes = Buffer.from(await init.body.get('file').arrayBuffer());
      entry.bytes = bytes.length;
      if (opts.upload) return opts.upload(entry);
      if (opts.timeout) throw new DOMException('timeout', 'TimeoutError');
      return Response.json({errno: 0, md5: opts.partMd5 ?? hash(bytes)});
    }
    if (method === 'create') {
      if (opts.merge) return opts.merge(entry);
      if (opts.lost) {
        files.push({...receipt, md5: source.md5});
        throw new TypeError('connection reset');
      }
      return Response.json({errno: 0, ...opts.create || {...receipt, path: entry.form.path, size: Number(entry.form.size)}});
    }
    throw new Error('不应访问其他服务');
  };
  async function post(route, payload = {}, headers = {}) {
    const request = new Request(origin + '/api/backup/baidu/' + route, {method: 'POST',
      headers: {Origin: origin, Authorization: 'Bearer local', ...headers},
      body: Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)});
    const response = await handle(request, env, upstream);
    return {status: response.status, retryAfter: response.headers.get('Retry-After'), ...await response.json()};
  }
  function part(bytes = data, headers = {}) {
    return post('part', bytes, {'X-Baidu-Path': encodeURIComponent(path), 'X-Baidu-Uploadid': 'session',
      'X-Baidu-Partseq': '0', 'X-Baidu-Size': String(data.length), 'X-Baidu-MD5': source.md5, ...headers});
  }
  return {bucket, files, calls, post, part};
}

test('秒传已完成时不需要 uploadid，也不再 create', async () => {
  const {post, calls} = await scenario({precreate: {return_type: 2, info: receipt}});
  const result = await post('begin', source);
  assert.equal(result.verified, true, JSON.stringify(result));
  assert.equal(result.fs_id, receipt.fs_id);
  assert.equal(result.key, path);
  assert.equal(result.reused, true);
  assert.equal(calls.find(c => c.method === 'precreate').form['slice-md5'], source.sliceMd5);
  assert.deepEqual(calls.map(c => c.method), ['list', 'precreate']);
});

test('9 MiB 断点恢复只发中间缺少的 4 MiB，合并仍按完整分片表', async () => {
  const bytes = Buffer.alloc(9 * 1024 * 1024, 7);
  bytes[chunk] = 9;
  const file = manifest(bytes);
  const {post, calls} = await scenario({precreate: {return_type: 1, uploadid: 'session', block_list: [1]}});
  const response = await post('upload', bytes, {'X-Baidu-Filename': encodeURIComponent(name),
    'X-Baidu-Size': String(bytes.length), 'X-Baidu-Blocks': JSON.stringify(file.blocks),
    'X-Baidu-MD5': file.md5, 'X-Baidu-SHA256': file.sha256});
  assert.equal(response.verified, true, JSON.stringify(response));
  assert.equal(calls.filter(c => c.method === 'upload').reduce((n, c) => n + c.bytes, 0), chunk);
  assert.deepEqual(JSON.parse(calls.find(c => c.method === 'create').form.block_list), file.blocks);
});

test('未知摘要的同名同大小文件不能复用，改名后可幂等重试', async () => {
  const {post} = await scenario({files: [receipt]});
  assert.equal((await post('check', source)).matches, false);
  const first = await post('begin', source);
  assert.equal(first.path, dir + '/原包-' + source.md5.slice(0, 8) + '.red');
  assert.equal((await post('finish', {...finish, path: first.path})).verified, true);
  const next = await post('begin', source);
  assert.equal(next.reused, true);
  assert.equal(next.key, first.path);
});

test('重新列目录后，不得把已被替换的文件关联到旧 SHA', async () => {
  const {post, files} = await scenario();
  await post('begin', source);
  assert.equal((await post('finish', finish)).verified, true);
  files.push({...receipt, fs_id: 'two'});
  await post('list');
  assert.equal((await post('check', source)).matches, false);
});

test('百度返回错误分片摘要时必须失败', async () => {
  const {part} = await scenario({partMd5: '0'.repeat(32)});
  const result = await part();
  assert.equal(result.status, 422);
  assert.match(result.error, /MD5/);
});

test('百度分片服务带 Retry-After 时不在 Worker 密集重试', async () => {
  const {part, calls} = await scenario({upload: () => new Response('<html>503</html>', {status: 503, headers: {'Retry-After': '6'}})});
  const result = await part();
  assert.equal(result.status, 503);
  assert.equal(result.upstreamStatus, 503);
  assert.equal(result.stage, 'part');
  assert.equal(result.retryAfter, '6');
  assert.deepEqual(calls.map(c => c.method), ['upload']);
});

test('拒绝截断分片、越界序号、目录穿越和负数文件长度', async () => {
  const {post, part, calls} = await scenario();
  assert.equal((await part(data.subarray(1))).status, 400);
  assert.equal((await part(data, {'X-Baidu-Partseq': '1'})).status, 400);
  assert.equal((await part(data, {'X-Baidu-Path': encodeURIComponent(dir + '/../a.red')})).status, 400);
  assert.equal((await post('begin', {...source, size: -1})).status, 400);
  assert.equal(calls.length, 0);
});

test('create 确认字节数和文件 ID，错误结果不得进入目录缓存', async () => {
  for (const create of [{size: data.length + 1, fs_id: 'bad'}, {size: data.length}]) {
    const {post} = await scenario({create});
    await post('begin', source);
    assert.notEqual((await post('finish', finish)).status, 200);
    assert.equal((await post('check', source)).matches, false);
  }
});

test('网盘自动改名时只给最终路径登记内容指纹，重发 finish 不会重复创建', async () => {
  const remotePath = dir + '/原包_1.red';
  const {post, calls} = await scenario({create: {...receipt, path: remotePath}});
  await post('begin', source);
  assert.equal((await post('finish', finish)).key, remotePath);
  assert.equal((await post('check', source)).matches, false);
  assert.equal((await post('check', {...source, name: '原包_1.red'})).matches, true);
  assert.equal((await post('finish', finish)).key, remotePath);
  assert.equal(calls.filter(c => c.method === 'create').length, 1);
});

test('create 响应丢失后凭网盘摘要补记，重发 finish 只返回已有结果', async () => {
  const {post, calls} = await scenario({lost: true});
  await post('begin', source);
  assert.equal((await post('finish', finish)).verified, true);
  assert.equal((await post('finish', finish)).fs_id, receipt.fs_id);
  assert.equal(calls.filter(c => c.method === 'create').length, 1);
});

test('finish 遇到目录接口 503 仍能合并，成功重试无需翻目录', async () => {
  const {post, calls} = await scenario({list: () => new Response('<html>503</html>', {status: 503})});
  assert.equal((await post('finish', finish)).verified, true);
  assert.equal((await post('finish', finish)).fs_id, receipt.fs_id);
  assert.deepEqual(calls.map(c => c.method), ['create']);
});

test('合并 503 保留来源与退避提示，核对找到目标时不查后续目录页', async () => {
  let available = false;
  const {post, calls} = await scenario({
    list: (_, query) => {
      assert.equal(query.get('start'), '0');
      return Response.json({errno: 0, list: available ? [{...receipt, md5: source.md5}] : [], has_more: 1});
    },
    merge: () => new Response('<html>503</html>', {status: 503, headers: {'Retry-After': '4'}}),
  });
  const error = await post('finish', finish);
  assert.equal(error.status, 503);
  assert.equal(error.upstreamStatus, 503);
  assert.equal(error.stage, 'merge');
  assert.equal(error.retryAfter, '4');
  available = true;
  const result = await post('finish', finish);
  assert.equal(result.verified, true);
  assert.deepEqual(calls.map(c => c.method), ['create', 'list', 'create', 'list']);
});

test('create 冲突时仅名字和大小相同不得误认', async () => {
  const {post, files} = await scenario({create: {errno: 31061, error_msg: '文件已存在'}});
  await post('begin', source);
  files.push(receipt);
  assert.equal((await post('finish', finish)).status, 409);
  assert.equal((await post('check', source)).matches, false);
});

test('写回拒绝未校验、错摘要和错大小，成功写回可安全重发', async () => {
  const {post, bucket} = await scenario();
  const result = {ok: true, verified: true, bytes: data.length, fs_id: 'one', key: path, sha256: source.sha256};
  const save = changes => post('result', {theme_id: 'theme', md5: source.md5, result: {...result, ...changes}});
  for (const changes of [{verified: false}, {sha256: '0'.repeat(64)}, {bytes: 1}, {key: ''}]) {
    assert.notEqual((await save(changes)).status, 200);
  }
  assert.equal((await save({})).status, 200);
  const count = bucket.items.size;
  assert.equal((await save({})).status, 200);
  assert.equal(bucket.items.size, count);
});

test('本地改名和网盘改名均可复用，摘要冲突不能秒传', async()=>{
  const {post,files,calls}=await scenario();
  await post('begin',source);
  assert.equal((await post('finish',finish)).verified,true);
  const renamed={...source,matchContent:true,name:'本机改名.red'};
  const n=calls.length;
  const reused=await post('begin',renamed);
  assert.equal(reused.reuseMode,'indexed');
  assert.equal(reused.key,path);
  assert.equal(calls.length,n,'复用不应向百度传输任何数据');
  files.push({...receipt,path:dir+'/云端改名.red',server_filename:'云端改名.red'});
  await post('list');
  const check=await post('check',renamed);
  assert.equal(check.matches,true);
  assert.equal(check.path,dir+'/云端改名.red');
  assert.equal((await post('begin',{...renamed,sha256:'f'.repeat(64)})).reused,false);
});
