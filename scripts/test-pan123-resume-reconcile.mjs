// [已废弃 / DEPRECATED] 原包备份已统一走百度，123 备份入口整体下掉。
// 本脚本验证的 123 恢复补记链路不再存在，手工全量跑会超时属预期，不纳入 verify-pages。
// 保留仅作历史参考。
// 回归：上传原包中途停一次后，点「恢复/重试备份」时剩余项的本地内存字节已丢失，
// 且原包从未写进 R2，但 123 那边其实已经上传成功。旧实现在查 123 目录之前就因
// 缺少字节判失败，库里一直显示「123 备份失败」。本测试用真实 UI 复现这条链路：
//   上传 -> 123 收到文件但状态写回失败 -> 刷新页面(字节丢失) -> 清空待写队列 -> 点重试
// 断言：第二次不再重传，直接查目录补记成功，且旧的失败标记被清掉。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';
const require=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url),{chromium}=require('playwright');
const root=fileURLToPath(new URL('..',import.meta.url)),codec=createRequire(import.meta.url)('../site/free_codec.js');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB7sAAAAASUVORK5CYII=','base64');
const make=async name=>({name:name+'.red',mimeType:'application/octet-stream',buffer:Buffer.from(await codec.writeZipEntries([{name:'theme.json',bytes:Buffer.from(JSON.stringify({name,author:'恢复回填测试'}))},{name:'shelf.png',bytes:png}],{store:true}))});
const bucket=new MemoryR2();let origin;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,origin);
    if(url.pathname.startsWith('/api/')){
      const chunks=[];for await(const c of req)chunks.push(c);
      const response=await handle(new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}),{ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    const file=url.pathname.replace(/^\/reeden-library\//,'')||'index.html',bytes=await readFile(path.join(root,'dist-pages',file));
    res.writeHead(200,{'Content-Type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'}).end(bytes);
  }catch(error){if(!res.headersSent)res.writeHead(500);res.end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||'msedge',headless:true}),errors=[];
const context=await browser.newContext({viewport:{width:1440,height:960}});
await context.addInitScript(()=>{
  localStorage.setItem('reeden-api-base',location.origin);
  localStorage.setItem('reeden-sync-write-token','test-token');
  localStorage.setItem('reeden-auto-resume-queue','off');
  localStorage.setItem('reeden-pan123-token','mock-session-token');
  localStorage.setItem('reeden-pan123-folder','Red-Garden-Backup');
  localStorage.setItem('reeden-backup-123-enabled','on');
});
const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));
let puts=0,uploadRequests=0,writeAttempts=0,failWrites=true,uploaded=null;
await p.route('**/b/api/**',async route=>{
  const u=new URL(route.request().url()),api=u.pathname;let data={};
  if(api.endsWith('/file/list/new')){
    const parent=u.searchParams.get('parentFileId');
    if(parent==='0')data={InfoList:[{FileName:'Red-Garden-Backup',Type:1,FileId:'9'}]};
    else data={InfoList:uploaded?[{FileName:uploaded.name,Type:0,Size:uploaded.size,Etag:uploaded.etag,FileId:'888'}]:[]};
  }else if(api.endsWith('/file/upload_request')){
    const body=route.request().postDataJSON()||{};
    if(body.type===0&&body.size>0)uploaded={name:body.fileName,size:body.size,etag:String(body.etag)};
    if(body.size>0)uploadRequests++;data={Reuse:false,Bucket:'bucket',Key:'key',StorageNode:'https://m74.123624.com',FileId:'777',UploadId:'up'};
  }else if(api.endsWith('/file/s3_upload_object/auth'))data={presignedUrls:{'1':'https://m74.123624.com/part1'}};
  else if(api.endsWith('/file/upload_complete/v2'))data={file_info:{FileId:'777'}};
  else if(api.endsWith('/user/info'))data={Nickname:'恢复测试'};
  return route.fulfill({status:200,contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'},body:JSON.stringify({code:0,data})});
});
await p.route('**/m74.123624.com/**',async route=>{puts++;return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':'*','ETag':'mock'}});});
await p.route('**/api/backup/123/result',async route=>{
  writeAttempts++;
  if(failWrites)return route.fulfill({status:500,contentType:'application/json',body:'{"ok":false,"error":"模拟写回失败"}'});
  return route.continue();
});
const readState=()=>p.evaluate(async()=>{
  const token=localStorage.getItem('reeden-sync-write-token');
  const r=await fetch('/api/library?kind=theme',{headers:token?{Authorization:'Bearer '+token}:{}});
  const j=await r.json().catch(()=>({}));
  const item=(j.records||[]).find(x=>String(x.name||'').includes('恢复回填'))||{};
  return {hasBackup:!!item.original_123?.key,error:item.original_123_error||'',md5:item.original_md5||'',queued:JSON.parse(localStorage.getItem('reeden-pan123-pending-results')||'[]').length};
});
try{
  await p.goto(origin+'/reeden-library/#import',{waitUntil:'domcontentloaded'});
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'),{},{timeout:20000});
  await p.locator('#unifiedInput').setInputFiles([await make('恢复回填测试')]);
  await p.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===1&&!document.querySelector('#pauseTransfer').offsetParent,{},{timeout:60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(()=>/本次 \d+ 个原包已备份/.test(document.querySelector('#pan123BackupStatus')?.textContent||''),{},{timeout:60000});
  const first=await readState();
  assert.equal(first.hasBackup,false,'第一次写回失败时库里不应有备份标记');
  assert.equal(first.error,'','已上传到 123 时不得标成备份失败');
  assert.equal(first.queued,1,'写回失败应落进本机待写队列');
  assert.ok(puts>0,'第一次必须真的把原包 PUT 到 123');

  // 刷新页面：内存字节暂存丢失；再清掉待写队列，模拟在另一台设备点「重试备份」。
  failWrites=false;
  await p.reload({waitUntil:'domcontentloaded'});
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'),{},{timeout:20000});
  await p.evaluate(()=>localStorage.removeItem('reeden-pan123-pending-results'));
  const putsBefore=puts,uploadsBefore=uploadRequests;
  await p.waitForFunction(()=>{const b=document.querySelector('#retryPan123Backups');return b&&!b.disabled;},{},{timeout:20000});
  await p.evaluate(()=>document.querySelector('#retryPan123Backups').click());
  // 写回是异步的：先给重试留出的目录查询/写回窗口，再轮询库记录。
  await p.waitForTimeout(2500);
  await p.waitForFunction(async()=>{
    const token=localStorage.getItem('reeden-sync-write-token');
    const r=await fetch('/api/library?kind=theme',{headers:token?{Authorization:'Bearer '+token}:{}});
    const j=await r.json().catch(()=>({}));
    return (j.records||[]).some(x=>String(x.name||'').includes('恢复回填')&&x.original_123?.key);
  },{},{timeout:30000});
  const second=await readState();
  const report={first,second,puts,putsBefore,uploadRequests,uploadsBefore,writeAttempts,errors};
  console.log(JSON.stringify(report,null,2));
  assert.equal(second.hasBackup,true,'重试应直接从 123 目录补记成功');
  assert.equal(second.error,'','补记成功后旧失败标记必须清掉');
  assert.equal(puts,putsBefore,'文件已在 123，重试不得再次 PUT 分块');
  assert.equal(uploadRequests,uploadsBefore,'文件已在 123，重试不得再次申请上传');
  assert.deepEqual(errors,[]);
  console.log('PASS: 恢复时 123 已上传的原包被幂等补记成功，未重传、未误报失败。');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
