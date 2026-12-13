// 回归：私有 v2 里「公开头不认识 + 资源区也加密」的新变体（实测就是
// 3.16 MB 的「糕随心配06-噢茶店」）。这类包的 manifestLength 约等于整包长度，
// 旧版浏览器照样把加密目录发给 Worker，先撞 1 MB 上限回 413，卡片上写一条
// 「加密目录解析失败（413）：加密目录前缀过长」，主题连原包都收不进来。
// 现在浏览器按公开头就会判定「不支持重封」，不发目录请求，原包直接入库。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';
const require=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url),{chromium}=require('playwright');
const root=fileURLToPath(new URL('..',import.meta.url));
const bucket=new MemoryR2();
const encoder=new TextEncoder();
const MANIFEST_BYTES=1.4*1024*1024, PAYLOAD_BYTES=400*1024;
// 变体夹具：payloadType / assetMode 都不是重封协议认识的取值，加密目录长度
// 1.4 MB（已经超过 Worker 的 1 MB 上限），后面才是「资源区」。
const variant=await (async()=>{
  const header=encoder.encode(JSON.stringify({version:2,resourceType:'themeBundle',payloadType:'directory-encrypted',containerMode:'reedenPrivate',algorithm:'aes-256-gcm-manifest',assetMode:'aes-sequential',manifestNonce:Buffer.from(Array.from({length:12},(_,i)=>i)).toString('base64'),manifestLength:MANIFEST_BYTES}));
  const raw=new Uint8Array(8+header.length+MANIFEST_BYTES+PAYLOAD_BYTES);
  raw.set([0x52,0x45,0x44,0x10],0);new DataView(raw.buffer).setUint32(4,header.length,false);
  raw.set(header,8);
  for(let index=8+header.length;index<raw.length;index++)raw[index]=(index*37+11)&0xff;
  return {name:'糕随心配06-噢茶店.red',mimeType:'application/octet-stream',buffer:Buffer.from(raw),bytes:raw.length};
})();
let directoryHits=0;
let origin;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,origin);
    if(url.pathname.startsWith('/api/')){
      if(url.pathname==='/api/private/directory')directoryHits++;
      const chunks=[];for await(const c of req)chunks.push(c);
      const response=await handle(new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}),{ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin,REEDEN_PRIVATE_FORMAT_KEY_B64:Buffer.from(Array.from({length:32},(_,i)=>i+1)).toString('base64')});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    const file=url.pathname.replace(/^\/reeden-library\//,'')||'index.html',bytes=await readFile(path.join(root,'dist-pages',file));
    res.writeHead(200,{'Content-Type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'}).end(bytes);
  }catch(error){if(!res.headersSent)res.writeHead(500);res.end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||'msedge',headless:true});
const context=await browser.newContext({viewport:{width:1440,height:960}});
await context.addInitScript(()=>{
  localStorage.setItem('reeden-api-base',location.origin);
  localStorage.setItem('reeden-sync-write-token','test-token');
  localStorage.setItem('reeden-auto-resume-queue','off');
  localStorage.setItem('reeden-backup-123-enabled','off');
});
const p=await context.newPage(),errors=[];p.on('pageerror',e=>errors.push(e.message));
try{
  await p.goto(origin+'/reeden-library/#import',{waitUntil:'domcontentloaded'});
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'),{},{timeout:20000});
  await p.locator('#unifiedInput').setInputFiles([variant]);
  await p.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===1&&!document.querySelector('#pauseTransfer').offsetParent,{},{timeout:30000});
  const card=await p.locator('#reviewList .review-card').innerText();
  assert.match(card,/暂不支持压缩重封，会原样保留入库/,`卡片必须提前说明只保留原包：${card}`);
  assert.match(card,/暂时画不出预览/,`资源区加密时必须说清没有预览：${card}`);
  assert.doesNotMatch(card,/加密目录解析失败/,`预览阶段就不该出现 413：${card}`);
  const button=await p.locator('#reviewList .commit-theme').textContent();
  assert.match(button,/^确认并原样保存/,`按钮不能承诺压缩：${button}`);
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===0&&/主题已保存|已保存到 R2|收藏库/.test(document.querySelector('#reviewBatchStatus')?.textContent||''),{},{timeout:60000});
  const bodyText=await p.locator('body').innerText();
  assert.doesNotMatch(bodyText,/加密目录解析失败/,`入库后界面不能再残留 413 报错：${bodyText.slice(0,400)}`);
  assert.equal(directoryHits,0,'公开头不认识时必须直接跳过目录接口，别再发 1.4 MB 密文过去撞 413');
  const themes=await p.evaluate(async()=>{
    const token=localStorage.getItem('reeden-sync-write-token');
    const response=await fetch('/api/themes',{headers:token?{Authorization:'Bearer '+token}:{}});
    const data=await response.json().catch(()=>({}));
    return data.records||data.items||[];
  });
  assert.equal(themes.length,1,'原包必须照常入库');
  const record=themes[0];
  assert.equal(record.status,'browser_original','不支持的变体只能标成原样保存');
  assert.equal(record.compression_supported,false,'不能对做不到的压缩承诺 true');
  assert.equal(Number(record.original_size),Number(variant.bytes));
  assert.equal(Number(record.compressed_size),Number(variant.bytes),'保留原包时压缩后大小必须等于原大小');
  assert.match(String(record.original_url||record.compressed_url||''),/\.red$/,'原包地址必须是 .red');
  // 记录里存的是 /api/objects/<key> 形式的地址，桶里核对真实对象是否存在。
  const objectKey=decodeURIComponent(String(record.original_url||record.compressed_url||'').replace(/^.*\/api\/objects\//,''));
  assert.ok(await bucket.get(objectKey),`原包必须真的写进 R2：${objectKey}`);
  assert.equal(record.preview_light_url||'',"",'资源区加密时不应该编造预览');
  assert.deepEqual(errors,[]);
  console.log('PASS: 不认识的私有 RED 变体不再报 413，原包入库并标记原样保存。');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
