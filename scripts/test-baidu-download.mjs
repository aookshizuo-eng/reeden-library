import assert from 'node:assert/strict';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin='https://local.invalid';
const env={ASSETS:new MemoryR2(),SYNC_WRITE_TOKEN:'read-token',ALLOWED_ORIGINS:origin,
  BAIDU_APP_KEY:'app-key',BAIDU_SECRET_KEY:'secret',BAIDU_APP_NAME:'RedGarden'};
await env.ASSETS.put('system/baidu-backup-oauth.json',
  JSON.stringify({access_token:'baidu-secret',expires_at:Date.now()+3600000}));
const session=await handle(new Request(origin+'/api/session',{headers:{Origin:origin,Authorization:'Bearer read-token'}}),env);
const {ticket}=await session.json();
assert.ok(ticket);
const bytes=Buffer.from('RED original package');
const calls=[];
const upstream=async(url,init)=>{
  const parsed=new URL(url);
  calls.push({url:parsed,init});
  if(parsed.hostname==='pan.baidu.com'){
    assert.equal(parsed.searchParams.get('method'),'download');
    assert.equal(parsed.searchParams.get('access_token'),'baidu-secret');
    assert.equal(parsed.searchParams.get('path'),'/apps/RedGarden/Backup/原始文件名.red','download must use the exact upload receipt path');
    const fsids=JSON.parse(parsed.searchParams.get('fsids'));
    if(fsids.some(value=>typeof value!=='number'))
      return Response.json({errno:31023,error_msg:'param error, path'});
    assert.deepEqual(fsids,[123456],'XPan download requires numeric fs_ids, not quoted strings');
    return Response.json({errno:0,list:[{fs_id:123456,dlink:'https://d.pcs.baidu.com/file/download?token=short-lived'}]});
  }
  assert.equal(parsed.hostname,'d.pcs.baidu.com');
  assert.equal(init.headers.Range,'bytes=4-11');
  return new Response(bytes.subarray(4,12),{status:206,headers:{'Content-Length':'8','Content-Range':`bytes 4-11/${bytes.length}`,'Accept-Ranges':'bytes'}});
};
const url=origin+'/api/download?provider=baidu&fs_id=123456&path='+encodeURIComponent('/apps/RedGarden/Backup/原始文件名.red')+'&access='+encodeURIComponent(ticket);
const response=await handle(new Request(url,{headers:{Origin:origin,Range:'bytes=4-11'}}),env,upstream);
assert.equal(response.status,206);
assert.equal(await response.text(),bytes.subarray(4,12).toString());
assert.equal(response.headers.get('Content-Length'),'8');
assert.equal(response.headers.get('Content-Range'),`bytes 4-11/${bytes.length}`);
assert.equal(response.headers.get('Accept-Ranges'),'bytes');
assert.match(response.headers.get('Content-Disposition'),/filename\*=UTF-8''/);
assert.match(decodeURIComponent(response.headers.get('Content-Disposition')),/原始文件名\.red/);
assert.equal(response.headers.get('Cache-Control'),'private, no-store');
assert.equal(calls.length,2,'download-link lookup and a streamed data request only');
assert.ok(!response.headers.get('Content-Disposition').includes('baidu-secret'));
const directBytes=Buffer.from('direct Baidu response bytes');
const direct=await handle(new Request(url,{headers:{Origin:origin,Range:'bytes=4-11'}}),env,async(requestUrl,init)=>{
  assert.equal(new URL(requestUrl).searchParams.get('path'),'/apps/RedGarden/Backup/原始文件名.red');
  assert.equal(init.headers.Range,'bytes=4-11');
  return new Response(directBytes.subarray(4,12),{status:206,headers:{
    'Content-Type':'application/octet-stream','Content-Length':'8','Content-Range':`bytes 4-11/${directBytes.length}`,'Accept-Ranges':'bytes'
  }});
});
assert.equal(direct.status,206,'HTTP 200/206 binary bytes must be streamed directly, not parsed as JSON');
assert.equal(await direct.text(),directBytes.subarray(4,12).toString());
const htmlError=await handle(new Request(url,{headers:{Origin:origin}}),env,async()=>new Response('<html>upstream error</html>',{status:200,headers:{'Content-Type':'text/html'}}));
assert.equal(htmlError.status,502,'HTTP 200 HTML errors must not be downloaded as RED files');
assert.match((await htmlError.json()).error,/文本而非文件/);
const unauthorized=await handle(new Request(origin+'/api/download?provider=baidu&fs_id=123456'),env,upstream);
assert.equal(unauthorized.status,401);
const invalid=await handle(new Request(origin+'/api/download?provider=baidu&fs_id=not-numeric&access='+encodeURIComponent(ticket),{headers:{Origin:origin}}),env,upstream);
assert.equal(invalid.status,400);
const invalidPath=await handle(new Request(origin+'/api/download?provider=baidu&fs_id=123456&path='+encodeURIComponent('/apps/Other/Backup/原始文件名.red')+'&access='+encodeURIComponent(ticket),{headers:{Origin:origin}}),env,upstream);
assert.equal(invalidPath.status,400,'the receipt path must stay inside the configured Baidu app folder');
assert.equal(calls.length,2,'invalid file IDs must not contact Baidu');
console.log('PASS: 百度原包按授权回执流式下载，保持私有访问凭证、原文件名与 Range 恢复，不落 R2 或整包缓冲。');
