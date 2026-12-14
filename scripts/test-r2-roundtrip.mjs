// Optional real-file integration run. Supply .red paths as arguments.
// --workerd uses a locally installed Miniflare with a fresh, nonpersistent R2.
// No production requests, no keys, no writes to the supplied files.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const args = process.argv.slice(2);
const files = args.filter(value => !value.startsWith('--'));
const useWorkerd = args.includes('--workerd');
const rounds = 5;
const origin = 'https://local.test';
const bindings = {SYNC_WRITE_TOKEN: 'local-only', ALLOWED_ORIGINS: origin};
const env = {...bindings, ASSETS:new MemoryR2()};
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let worker;
if (useWorkerd) {
  const {Miniflare, convertV4MiniflareOptions} = createRequire(import.meta.url)('miniflare');
  const script = await readFile(new URL('../pages/worker-api.js', import.meta.url), 'utf8');
  const options = {cf:false, workers:[{name:'local-test', script, modules:true,
    compatibilityDate:'2026-11-12', r2Buckets:['ASSETS'], bindings}]};
  worker = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
}

const call = (name, bytes, headers = {}, method = bytes ? 'PUT' : 'GET') => {
  const url = 'http://worker.test/api/objects/originals/' + encodeURIComponent(name);
  const options = {method, headers:{Origin:origin, Authorization:'Bearer local-only', ...headers}, body:bytes};
  return worker ? worker.dispatchFetch(url, options) : handle(new Request(url, options), env);
};
const upload = (name, bytes, digest) => call(name, bytes, {'Content-Length':String(bytes.length), 'X-Content-SHA256':digest});
try {
  const writeRecord=async record=>{
    const body=Buffer.from(JSON.stringify(record)), hash=sha(body);
    const url='http://worker.test/api/objects/records/'+hash+'.json';
    const options={method:'PUT',headers:{Origin:origin,Authorization:'Bearer local-only','X-Content-SHA256':hash},body};
    return worker?worker.dispatchFetch(url,options):handle(new Request(url,options),env);
  };
  const record={kind:'theme',id:'check',name:'Roundtrip',compressed_url:'/api/objects/compressed/not-present.red'};
  assert.equal((await writeRecord(record)).status,409,'cold index must reject missing objects');
  delete record.compressed_url;
  assert.equal((await writeRecord(record)).status,201);
  const etag=async()=> (await env.ASSETS.head('system/library-v1.json')).etag;
  const before=worker?null:await etag();
  assert.equal((await writeRecord(record)).status,201);
  if(!worker)assert.equal(await etag(),before,'replay should not change revision');
  if (!files.length) console.log('Pass .red file paths to run local upload and restore timings.');
  for (const [index, path] of files.entries()) {
    const bytes = await readFile(path);
    assert.equal(bytes.subarray(0, 3).toString(), 'RED');
    const hash = sha(bytes);
    const timings = [];
    const retrieval = [];
    const range = 'bytes=0-63';
    const initial = 'warmup-' + index + '.red';
    const warm = await upload(initial, bytes, hash);
    assert.equal(warm.status, 201, await warm.text());
    for (let iteration=0; iteration<rounds; iteration++) {
      const name = index + '-' + iteration + '.red';
      const start = performance.now();
      const response = await upload(name, bytes, hash);
      const text = await response.text();
      timings.push(performance.now() - start);
      assert.equal(response.status, 201, text);
      const saved = JSON.parse(text);
      assert.equal(saved.bytes, bytes.length);
      assert.equal(saved.sha256, hash);
      const meta = await call(saved.filename, undefined, {}, 'HEAD');
      assert.equal(meta.status, 200);
      assert.equal(meta.headers.get('X-Content-SHA256'), hash);
      assert.equal(meta.headers.get('Content-Length'), String(bytes.length));
      const readStart = performance.now();
      const restored = await call(saved.filename);
      assert.equal(restored.status, 200);
      const data = await restored.arrayBuffer();
      retrieval.push(performance.now() - readStart);
      assert.equal(sha(Buffer.from(data)), hash);
      const part = await call(saved.filename, undefined, {Range:range, 'If-Range':meta.headers.get('ETag')});
      assert.equal(part.status, 206);
      assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(0,64));
    }
    const median = values => Math.round([...values].sort((a,b) => a-b)[Math.floor(values.length/2)] * 10) / 10;
    console.log(JSON.stringify({engine:useWorkerd?'workerd':'MemoryR2', bytes:bytes.length,
      passed:timings.length, uploadMs:timings.map(Math.round), medianMs:median(timings), medianRestoreMs:median(retrieval)}));
  }
} finally {
  if (worker) await worker.dispose();
}
