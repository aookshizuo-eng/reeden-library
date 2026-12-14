// Real RED files only. HTTP browser -> Worker -> isolated R2 and Baidu protocol adapter.
// Usage: node scripts/test-backup-roundtrip.mjs small.red medium.red large.red
import {readFile, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url)('playwright');
const codec=createRequire(import.meta.url)('../site/free_codec.js');
const root=fileURLToPath(new URL('../dist-pages/',import.meta.url));
const chunksize=4194304, digest=(b,algo='md5')=>createHash(algo).update(b).digest('hex');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const files=process.argv.slice(2);
if(!files.length){console.log('SKIP: supply real .red files on the command line for the offline roundtrip test');process.exit(0);}
const samples=await Promise.all(files.map(async file=>({file,size:(await stat(file)).size})));
samples.sort((a,b)=>a.size-b.size);
const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||'msedge',headless:true});
const before=process.env.BASELINE==='1', repeats=Number(process.env.REPEATS||1);
// UPLOAD_ONLY=1 tests real browser PUT and cross-origin Baidu requests separately.
// Pass COMPARE_APP to run a previous client against the same local server.
// This function runs only in the test page, after app.js has been served.
async function uploadBench(parallel){
  const codec=await browserCodec();
  const bytes=new Uint8Array(await (await fetch("./original.red")).arrayBuffer());
  const hashes=await hashOriginal(codec,bytes,"test");
  const start=performance.now();
  const path=await uploadBrowserObject("originals",hashes.sha256,"red",bytes,"application/octet-stream","test");
  const put=performance.now()-start;
  const record=await uploadBrowserRecord({
    id:"theme-"+hashes.sha256.slice(0,16),kind:"theme",name:"test",source_name:"test.red",
    original_sha256:hashes.sha256,sha256:hashes.sha256,original_size:bytes.length,
    original_url:path,library_url:path,compressed_url:path
  },codec);
  backupBlobs.set(bytes,new Blob([bytes]));
  if(parallel){
    const extra=new Uint8Array(await (await fetch('./parallel.red')).arrayBuffer());
    const sha=await codec.sha256Hex(extra);
    const send=XMLHttpRequest.prototype.send;
    let count=0,queued,started,finished,other;
    XMLHttpRequest.prototype.send=function(body){
      if(body===extra) started=performance.now();
      const result=send.call(this,body);
      if(body instanceof Blob && ++count===4){
        queueMicrotask(()=>{
          queued=performance.now();
          other=uploadBrowserObject("originals",sha,"red",extra,"application/octet-stream","parallel")
            .then(path=>{finished=performance.now();return path;});
        });
      }
      return result;
    };
    const begin=performance.now();
    try{
      await backupOriginalToBaidu(record,codec,bytes);
      const baiduMs=Math.round(performance.now()-begin);
      const stored=await other;
      if(!stored || !started) throw Error("Concurrent PUT was not started");
      const copy=await fetch(apiUrl(stored),{headers:requestHeaders()});
      if(!copy.ok || await codec.sha256Hex(new Uint8Array(await copy.arrayBuffer()))!==sha) throw Error("R2 readback failed");
      return {queueMs:Math.round(started-queued),r2Ms:Math.round(finished-queued),baiduMs};
    }finally{XMLHttpRequest.prototype.send=send;}
  }
  const begin=performance.now();
  await backupOriginalToBaidu(record,codec,bytes);
  return {putMs:Math.round(put),baiduMs:Math.round(performance.now()-begin)};
}
const uploadOnly=process.env.UPLOAD_ONLY==='1';
let failures=0;
async function run({file,size},scenario){
  const src=await readFile(file), sha=digest(src,'sha256');
  const parts=Array.from({length:Math.ceil(size/chunksize)},(_,i)=>src.subarray(i*chunksize,(i+1)*chunksize));
  const blocks=parts.map(b=>digest(b));
  const store=new Map(), calls=[], traffic=[], errors=[], bucket=new MemoryR2();
  if(scenario==='partial') parts.forEach((b,i)=>{if(i%2===0)store.set(blocks[i],b);});
  const env={ASSETS:bucket,SYNC_WRITE_TOKEN:'local-only',BAIDU_APP_KEY:'offline-test-app',BAIDU_SECRET_KEY:'offline',BAIDU_APP_NAME:'RedGarden'};
  await bucket.put('system/baidu-backup-oauth.json',JSON.stringify({access_token:'local',refresh_token:'local',expires_at:Date.now()+86400000}));
  let origin,remote=null,restored=null,creates=0,attempt=0,disconnected=false;
  const adapter=async(input,options={})=>{
    const url=new URL(input),method=url.searchParams.get('method');
    const ok=data=>Response.json({errno:0,...data});
    if(method==='list')return ok({list:remote?[remote]:[],has_more:0});
    if(method==='precreate'){
      const values=Object.fromEntries(options.body);
      assert.deepEqual(JSON.parse(values.block_list),blocks);
      assert.equal(values['content-md5'],digest(src));
      const pending=blocks.flatMap((hash,i)=>store.has(hash)?[]:[i]);
      return ok({uploadid:'offline-'+ ++attempt,return_type:1,block_list:pending});
    }
    if(method==='upload'){
      const i=Number(url.searchParams.get('partseq'));
      const b=Buffer.from(await options.body.get('file').arrayBuffer());
      assert.equal(digest(b),blocks[i]);
      if(scenario==='corrupt'&&i===0)b[0]^=1;
      const md5=digest(b);store.set(md5,b);return ok({md5});
    }
    if(method==='create'){
      const fields=Object.fromEntries(options.body);
      const ids=JSON.parse(fields.block_list);
      if(!ids.every(hash=>store.has(hash)))return Response.json({errno:31363});
      restored=Buffer.concat(ids.map(hash=>store.get(hash)));creates++;
      remote={fs_id:1111,path:fields.path,server_filename:fields.path.split('/').at(-1),size:restored.length,isdir:0,md5:digest(restored)};
      return ok(remote);
    }
    throw new Error('Unexpected provider method: '+method);
  };
  let preflights=0;
  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,origin), key=url.pathname;
      if(!key.startsWith('/api/')){
        const asset=key.replace(/^\/reeden-library\//,'')||'index.html';
        if(!/^(?:assets\/)?[\w.-]+$/.test(asset))return res.writeHead(404).end();
        if(uploadOnly && asset==='original.red') return res.end(src);
        if(uploadOnly && asset==='parallel.red' && process.env.PARALLEL_RED) return res.end(await readFile(process.env.PARALLEL_RED));
        let data=await readFile(path.join(root,asset));
        if(uploadOnly && asset==='app.js'){
          if(process.env.COMPARE_APP) data=await readFile(process.env.COMPARE_APP);
          data+='\nwindow.uploadBench='+uploadBench.toString()+';';
        }
        return res.writeHead(200,{'Content-Type':asset.endsWith('js')?'application/javascript':asset.endsWith('css')?'text/css':'text/html'}).end(data);
      }
      if(uploadOnly && req.method==='OPTIONS'){if(key.endsWith('/part'))preflights++;await wait(80);}
      const chunks=[];for await(const c of req)chunks.push(c);const body=Buffer.concat(chunks);
      const at=performance.now(), route=key.split('/').pop();
      if(key.startsWith('/api/backup/baidu/')&&req.method==='POST'){
        calls.push({route,at});
        const part=Number(req.headers['x-baidu-partseq']);
        if(route==='part')traffic.push({part,len:body.length});
        // Fixed local latency per request and per part. No real cloud writes.
        await wait(80+(route==='part'?150:0));
        if(scenario==='interrupt'&&route==='part'&&part===1&&attempt===1)return res.destroy();
      }
      const response=await handle(new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body})}),env,adapter);
      if(scenario==='disconnect'&&key.startsWith('/api/objects/compressed/')&&req.method==='PUT'&&!disconnected){
        disconnected=true;return res.destroy();
      }
      if(scenario==='lostFinish'&&route==='finish'&&!disconnected){
        disconnected=true;return res.destroy();
      }
      const responseData=Buffer.from(await response.arrayBuffer());
      if(response.status>=400&&response.status!==404)errors.push([route,response.status,responseData.toString().slice(0,140)]);
      res.writeHead(response.status,Object.fromEntries(response.headers)).end(responseData);
    }catch(e){errors.push(e.message.slice(0,200));if(!res.headersSent)res.writeHead(500);res.end('local failure');}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));origin=env.ALLOWED_ORIGINS='http://127.0.0.1:'+server.address().port;
  const apiServer=uploadOnly?createServer(server.listeners('request')[0]):null;
  if(apiServer) await new Promise(r=>apiServer.listen(0,'127.0.0.1',r));
  const apiOrigin=apiServer?'http://127.0.0.1:'+apiServer.address().port:origin;
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.addInitScript(apiOrigin=>{
    for(const [k,v] of Object.entries({'api-base':apiOrigin,'sync-write-token':'local-only','backup-123-enabled':'on','baidu-connected':'on','auto-resume-queue':'off','local-cleanup-enabled':'off'}))localStorage.setItem('reeden-'+k,v);
    window.longs=[];new PerformanceObserver(l=>window.longs.push(...l.getEntries().map(e=>[e.startTime,e.duration]))).observe({type:'longtask',buffered:true});
  },apiOrigin);
  const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));
  let coverGets=0; p.on("request",r=>{if(r.method()==="GET"&&r.url().includes("/api/objects/previews/"))coverGets++});const status=()=>p.evaluate(()=>['pan123BackupStatus','transferProgressTitle','reviewBatchStatus','themeDialogStatus'].map(k=>document.getElementById(k)?.textContent).join(' | '));
  try{
    await p.goto(origin+'/reeden-library/#import');
    await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'));
    if(uploadOnly){
      const times=await p.evaluate(parallel=>window.uploadBench(parallel),!!process.env.PARALLEL_RED);
      if(process.env.PARALLEL_RED && !process.env.COMPARE_APP) assert.ok(times.queueMs<100,'R2 queued behind Baidu');
      assert.ok(restored?.equals(src)&&creates===1);
      console.log(JSON.stringify({size,...times,preflights,parts:traffic.length,partWindowMs:Math.round(calls.find(c=>c.route==='finish').at-calls.find(c=>c.route==='part').at),pass:true}));
      return;
    }
    await p.locator('#unifiedInput').setInputFiles(file);
    await p.waitForFunction(()=>document.querySelectorAll('.review-card').length===1&&document.querySelector('#pauseTransfer').hidden,null,{timeout:90000});
    const tStart=await p.evaluate(()=>performance.now()),start=performance.now();
    await p.locator('#commitSelectedThemes').click();
    await p.waitForFunction(()=>document.querySelector('#pauseTransfer').hidden&&(/本次 \d+ 个原包|备份未完成/.test(document.querySelector('#pan123BackupStatus').textContent)||document.querySelector('.review-card')&&/失败/.test(document.querySelector('#reviewBatchStatus').textContent)),null,{timeout:120000});
    const cutoff=performance.now();
    let resumedBytes=0;
    if(scenario==='interrupt'&&!restored){
      const sent=traffic.length;
      await p.reload();await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'));
      await p.evaluate(()=>location.hash='themes');
      await p.locator('#themeList [data-theme-open]').first().click();
      await p.locator('#themeDialogBody [data-retry-123]').click();
      await p.waitForFunction(()=>/备份成功|备份失败/.test(document.querySelector('#themeDialogStatus').textContent));
      resumedBytes=traffic.slice(sent).reduce((n,o)=>n+o.len,0);
    }
    const latest=await status();
    const recs=(await (await fetch(origin+'/api/themes',{headers:{Authorization:'Bearer local-only'}})).json()).records||[];
    const saved=!!recs[0]?.original_baidu?.key;
    const valid=!!restored&&digest(restored,'sha256')===sha&&restored.equals(src);
    let entries=0;
    if(valid){
      const unpacked=await codec.readZipEntries(restored);
      entries=unpacked.length;
      assert.ok(entries>0);
      const gifs=unpacked.filter(e=>codec.mimeFromBytes(e.bytes)==='image/gif');
      if(gifs.length&&recs[0]?.compressed_url){
        const compressed=await fetch(new URL(recs[0].compressed_url,origin),{headers:{Authorization:'Bearer local-only'}});
        const output=await codec.readZipEntries(new Uint8Array(await compressed.arrayBuffer()));
        const {GifReader}=createRequire(import.meta.url)('../site/omggif.js');
        for(const entry of gifs){
          const original=new GifReader(entry.bytes);
          const packed=new GifReader(output.find(e=>e.name===entry.name).bytes);
          assert.deepEqual([packed.width,packed.height,packed.numFrames(),packed.loopCount()],[original.width,original.height,original.numFrames(),original.loopCount()]);
          for(let i=0;i<original.numFrames();i++)assert.equal(packed.frameInfo(i).delay,original.frameInfo(i).delay);
        }
      }
      assert.equal((await codec.inspectContainer(restored)).format,(await codec.inspectContainer(src)).format);
    }
    if(valid&&scenario==='normal'&&size===samples[0].size&&size<50*1024*1024){
      // Restore the assembled original through the site's actual import flow
      // in a fresh browser profile and a separate, empty test library.
      const originalBucket=env.ASSETS;
      const clean=await browser.newContext();
      try{
        env.ASSETS=new MemoryR2();
        await clean.addInitScript(()=>{
          localStorage.setItem('reeden-api-base',location.origin);
          localStorage.setItem('reeden-sync-write-token','local-only');
          localStorage.setItem('reeden-backup-123-enabled','off');
          localStorage.setItem('reeden-auto-resume-queue','off');
        });
        const restore=await clean.newPage();
        await restore.goto(origin+'/reeden-library/#import');
        await restore.waitForFunction(()=>document.querySelector('#apiBaseStatus').textContent.includes('已连接共享库'));
        await restore.locator('#unifiedInput').setInputFiles({name:path.basename(file),mimeType:'application/octet-stream',buffer:restored});
        await restore.waitForFunction(()=>document.querySelector('.review-card')&&document.querySelector('#pauseTransfer').hidden);
        await restore.locator('#commitSelectedThemes').click();
        await restore.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('保存到 R2')&&document.querySelector('#pauseTransfer').hidden);
        const restoredRow=(await (await fetch(origin+'/api/themes',{headers:{Authorization:'Bearer local-only'}})).json()).records[0];
        assert.equal(restoredRow.original_sha256,sha);
        assert.equal(restoredRow.name,recs[0].name);
        const downloaded=await fetch(new URL(restoredRow.original_url,origin),{headers:{Authorization:'Bearer local-only'}});
        assert.equal(downloaded.status,200);
        assert.ok(Buffer.from(await downloaded.arrayBuffer()).equals(src));
      }finally{await clean.close();env.ASSETS=originalBucket;}
    }
    const pass=scenario==='corrupt'?!saved&&creates===0:valid&&saved&&creates===1&&recs.length===1;
    const long=await p.evaluate(start=>window.longs.filter(e=>e[0]>=start).map(e=>e[1]),tStart);
    const result={coverGets,scenario,size,pass,valid,saved,entries,creates,commitMs:Math.round(cutoff-start),backupMs:calls.length?Math.round(cutoff-calls[0].at):null,transferred:traffic.reduce((n,o)=>n+o.len,0),resumedBytes,partRequests:traffic.length,apiCalls:calls.length,maxLongMs:Math.max(0,...long),errors};
    if(!pass||scenario==='corrupt')result.note=latest.slice(0,260);
    console.log(JSON.stringify(result));
    if(!before&&(!pass||scenario==='interrupt'&&resumedBytes>=size))failures++;
  }catch(e){console.log(JSON.stringify({scenario,size,exception:e.message.slice(0,240),status:await status(),errors}));failures++;}
  finally{apiServer?.closeAllConnections();apiServer?.close();await context.close();server.closeAllConnections();server.close();}
}
try{
  for(let round=0;round<repeats;round++)for(const sample of samples)await run(sample,'normal');
  if(!uploadOnly){
    const mid=samples.find(s=>s.size>chunksize*2);
    if(mid)for(const s of ['partial','interrupt'])await run(mid,s);
    for(const s of ['corrupt','disconnect','lostFinish'])await run(samples[0],s);
  }
}finally{await browser.close();}
assert.equal(failures,0,'backup roundtrip failures');
