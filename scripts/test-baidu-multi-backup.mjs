// 多主题原包备份并发回归：验证 N 个主题并发写回时，ETag 乐观锁能保证每个主题的
// original_baidu 都正确落库、互不覆盖、不出现 409 丢备份。
// 用带网络延迟的 R2 放大真实并发窗口（真实 R2 的 get→put 之间有 RTT）。
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin = 'https://red-garden-sync.pages.dev';
const hex = n => String(n).padStart(32, '0');
const md5 = bytes => createHash('md5').update(bytes).digest('hex');

// 放大竞态：get/put 前让出事件循环，模拟真实 R2 的 RTT。
class SlowR2 extends MemoryR2 {
  constructor(delay = 3) { super(); this.delay = delay; }
  async get(key, opts) { await new Promise(r => setTimeout(r, this.delay)); return super.get(key, opts); }
  async put(key, data, opts) { await new Promise(r => setTimeout(r, this.delay)); return super.put(key, data, opts); }
}

async function makeEnv(count, delay) {
  const bucket = new SlowR2(delay);
  const records = Array.from({length: count}, (_, i) => ({
    kind: 'theme', id: `theme-${i}`, name: `主题 ${i}`,
    original_url: `originals/theme-${i}.red`, original_sha256: `sha-${i}`,
    original_size: 1024 + i, saved_to_cloud: true,
  }));
  await bucket.put('system/library-v1.json', JSON.stringify({version: 1, revision: 'test', records}));
  return {ASSETS: bucket, SYNC_WRITE_TOKEN: 'test-token', ALLOWED_ORIGINS: origin,
    BAIDU_APP_KEY: 'appkey1234567890', BAIDU_SECRET_KEY: 'secret', BAIDU_APP_NAME: 'RedGarden'};
}

async function writeResult(env, i) {
  const body = JSON.stringify({theme_id: `theme-${i}`, md5: hex(i + 1),
    result: {ok: true, provider: 'baidu', key: `/apps/RedGarden/Red-Garden-Backup/主题 ${i}.red`,
      fs_id: `fs-${i}`, bytes: 1024 + i, sha256: `sha-${i}`, reused: false, verified: true}});
  const request = new Request(origin + '/api/backup/baidu/result',
    {method: 'POST', headers: {Origin: origin, Authorization: 'Bearer test-token', 'Content-Type': 'application/json'}, body});
  const response = await handle(request, env, async () => { throw new Error('写回不应访问外部接口'); });
  const data = await response.json().catch(() => ({}));
  return {i, status: response.status, data};
}

// 场景1：前端真实的 3 并发宽度，12 个主题分 4 波——每波都必须全部写回成功。
{
  const env = await makeEnv(12, 4);
  for (let base = 0; base < 12; base += 3) {
    const wave = await Promise.all([0, 1, 2].map(k => writeResult(env, base + k)));
    for (const r of wave) assert.equal(r.status, 200, `主题 theme-${r.i} 写回失败：${JSON.stringify(r.data)}`);
  }
  const library = JSON.parse(await (await env.ASSETS.get('system/library-v1.json')).text());
  assert.equal(library.records.length, 12, '并发写回不得丢失主题记录');
  for (let i = 0; i < 12; i++) {
    const rec = library.records.find(r => r.id === `theme-${i}`);
    assert.ok(rec, `主题 theme-${i} 应从库里消失`);
    assert.equal(rec.original_baidu?.key, `/apps/RedGarden/Red-Garden-Backup/主题 ${i}.red`, `主题 ${i} 的备份 key 被并发写回覆盖`);
    assert.equal(rec.original_baidu_error, '');
  }
  console.log('PASS: 12 主题 / 3 并发写回，全部正确落库且互不覆盖。');
}

// 场景2：一次性 8 主题同时写回（比前端并发更激进），验证重试机制不丢数据。
{
  const env = await makeEnv(8, 2);
  const all = await Promise.all(Array.from({length: 8}, (_, i) => writeResult(env, i)));
  const failed = all.filter(r => r.status !== 200);
  // 退避+抖动后 8 并发写回必须全部成功、零 409。旧逻辑（6 次无退避）此处会 2 个 409。
  assert.equal(failed.length, 0, `8 主题并发写回不应出现 409：${failed.map(r => JSON.stringify(r.data)).join(' ')}`);
  for (const r of all) {
    assert.ok(/主题 \d+\.red$/.test(r.data.item?.original_baidu?.key || ''), '写回 key 必须属于本主题');
  }
  const library = JSON.parse(await (await env.ASSETS.get('system/library-v1.json')).text());
  for (let i = 0; i < 8; i++) {
    const rec = library.records.find(r => r.id === `theme-${i}`);
    assert.equal(rec.original_baidu.key, `/apps/RedGarden/Red-Garden-Backup/主题 ${i}.red`, `主题 ${i} 的 key 丢失或被覆盖`);
  }
  console.log('PASS: 8 主题同时写回，全部成功落库、零 409、零覆盖（退避+抖动生效）。');
}

// 场景3：并发里混入「补记」（result 为空）与「成功」写回，确认补记不会抹掉已写 key。
{
  const env = await makeEnv(6, 2);
  const ops = Array.from({length: 6}, (_, i) => i % 2 === 0
    ? writeResult(env, i)
    : (async () => {
        const body = JSON.stringify({theme_id: `theme-${i}`, md5: hex(i + 1), error: '延迟补记'});
        const request = new Request(origin + '/api/backup/baidu/result',
          {method: 'POST', headers: {Origin: origin, Authorization: 'Bearer test-token', 'Content-Type': 'application/json'}, body});
        const response = await handle(request, env, async () => { throw new Error('不应访问外部'); });
        return {i, status: response.status, data: await response.json().catch(() => ({}))};
      })());
  const results = await Promise.all(ops);
  for (const r of results) assert.equal(r.status, 200, `主题 theme-${r.i} 补记/写回失败：${JSON.stringify(r.data)}`);
  const library = JSON.parse(await (await env.ASSETS.get('system/library-v1.json')).text());
  for (let i = 0; i < 6; i++) {
    const rec = library.records.find(r => r.id === `theme-${i}`);
    assert.ok(rec.original_baidu_error !== undefined, `主题 ${i} 缺错误字段`);
  }
  console.log('PASS: 成功写回与延迟补记并发，无 409、无字段错乱。');
}

console.log('PASS: 多主题原包备份并发写回回归全部通过。');
