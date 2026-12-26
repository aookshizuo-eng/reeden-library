import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const origin='https://red-garden-sync.pages.dev';
const bucket=new MemoryR2();
const env={ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin,
  BAIDU_APP_KEY:'appkey1234567890',BAIDU_SECRET_KEY:'secret',BAIDU_APP_NAME:'RedGarden'};
const bytes=Buffer.from('emoji filename regression');
const md5=createHash('md5').update(bytes).digest('hex');
const sha256=createHash('sha256').update(bytes).digest('hex');
const block=md5;
const calls=[];
async function fetchMock(url,options={}){
  const u=new URL(String(url));
  const form=options.body instanceof URLSearchParams?Object.fromEntries(options.body):{};
  if(u.hostname==='openapi.baidu.com')return new Response(JSON.stringify({access_token:'at',refresh_token:'rt',expires_in:2592000,baidu_user_name:'test'}),{status:200});
  if(u.hostname==='d.pcs.baidu.com'){
    const chunk=await options.body.get('file').arrayBuffer();
    return new Response(JSON.stringify({errno:0,md5:createHash('md5').update(Buffer.from(chunk)).digest('hex')}),{status:200});
  }
  if(u.pathname.includes('/xpan/file')){
    const method=u.searchParams.get('method');
    if(method==='list')return new Response(JSON.stringify({errno:0,list:[],has_more:0}),{status:200});
    if(method==='precreate'){
      calls.push({method,path:form.path});
      return new Response(JSON.stringify({errno:0,uploadid:'emoji-upload',return_type:0,block_list:[0]}),{status:200});
    }
    if(method==='create'){
      calls.push({method,path:form.path});
      return new Response(JSON.stringify({errno:0,fs_id:'emoji-fs',path:form.path,size:Number(form.size)}),{status:200});
    }
  }
  throw new Error(`unexpected upstream ${url}`);
}
async function call(path,{method='GET',body,headers={}}={}){
  const req=new Request(origin+path,{method,headers:{Origin:origin,Authorization:'Bearer test-token',...headers},body});
  const res=await handle(req,env,fetchMock);
  return {status:res.status,data:await res.json()};
}
await call('/api/backup/baidu/token',{method:'POST',body:JSON.stringify({code:'ok'}),headers:{'Content-Type':'application/json'}});
const name='应用主题 - 颗🍊头 - 圣诞主题.red';
const out=await call('/api/backup/baidu/upload',{method:'POST',body:bytes,headers:{
  'Content-Type':'application/octet-stream','X-Baidu-Filename':encodeURIComponent(name),
  'X-Baidu-Size':String(bytes.length),'X-Baidu-MD5':md5,'X-Baidu-SHA256':sha256,
  'X-Baidu-Blocks':JSON.stringify([block])
}});
assert.equal(out.status,200,JSON.stringify(out.data));
assert.equal(out.data.ok,true);
assert.ok(out.data.path.includes('颗_头'),out.data.path);
assert.ok(!Array.from(out.data.path).some(char=>char.codePointAt(0)>0xffff),out.data.path);
assert.match(out.data.path,new RegExp(`-${sha256.slice(0,8)}\\.red$`));
assert.equal(calls[0].method,'precreate');
assert.equal(calls[0].path,out.data.path);
console.log('PASS: 百度 emoji 文件名已清洗并追加内容摘要，路径只含兼容字符。');
