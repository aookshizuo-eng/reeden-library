// [已废弃 / DEPRECATED] 原包备份已统一走百度，123 备份入口整体下掉。
// 本脚本验证的 123 分页查重链路不再存在，手工全量跑会超时属预期，不纳入 verify-pages。
// 保留仅作历史参考。
// 回归：123 备份目录超过 100 条时，恢复重试必须翻页查到已上传的原包。
// 旧实现只取 /file/list/new 第一页，几百个原包后恢复就查不到，服务端还会回
// 「检测到同名文件…是否继续？」这种问句，被当成失败提示给用户。
// 本测试用真实 UI 复现：上传（第二页命中）→ 刷新丢字节 → 点重试 → 幂等补记。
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
const make=async name=>({name:name+'.red',mimeType:'application/octet-stream',buffer:Buffer.from(await codec.writeZipEntries([{name:'theme.json',bytes:Buffer.from(JSON.stringify({name,author:'分页查重测试'}))},{name:'shelf.png',bytes:png}],{store:true}))});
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
let puts=0,uploadRequests=0,uploaded=null,secondPageHits=0,failWrites=true,writeAttempts=0,conflictMode=false,pendingUpload=null;
await p.route('**/b/api/**',async route=>{
  const u=new URL(route.request().url()),api=u.pathname;let data={};
  if(api.endsWith('/file/list/new')){
    const parent=u.searchParams.get('parentFileId'),next=u.searchParams.get('next');
    if(parent==='0')data={InfoList:[{FileName:'Red-Garden-Backup',Type:1,FileId:'9'}]};
    else if(next==='0'){
      // 第一页塞满 100 个无关文件，逼查找逻辑翻到第二页。
      data={InfoList:Array.from({length:100},(_,i)=>({FileName:`filler-${i}.red`,Type:0,Size:1,Etag:'0',FileId:String(1000+i)})),Next:'page2'};
    }else if(next==='page2'){
      secondPageHits++;
      data={InfoList:uploaded?[{FileName:uploaded.name,Type:0,Size:uploaded.size,Etag:uploaded.etag,FileId:'888'}]:[],Next:'-1'};
    }
  }else if(api.endsWith('/file/upload_request')){
    const body=route.request().postDataJSON()||{};
    if(body.type===0&&body.size>0){
      pendingUpload={name:body.fileName,size:body.size,etag:String(body.etag)};
      if(!conflictMode)uploaded=pendingUpload;
      uploadRequests++;
    }
    // 复现 123 的服务端问句：它不是失败原因，前端应给「继续补记」入口。
    if(conflictMode)return route.fulfill({status:200,contentType:'application/json',headers:{'Access-Control-Allow-Origin':'*'},body:JSON.stringify({code:500,message:'检测到1个同名文件，文件名应用主题.red已存在，是否继续？'})});
    data={Reuse:false,Bucket:'bucket',Key:'key',StorageNode:'https://m74.123624.com',FileId:'777',UploadId:'up'};
  }else if(api.endsWith('/file/s3_upload_object/auth'))data={presignedUrls:{'1':'https://m74.123624.com/part1'}};
  else if(api.endsWith('/file/upload_complete/v2'))data={file_info:{FileId:'777'}};
  else if(api.endsWith('/user/info'))data={Nickname:'分页测试'};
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
  const item=(j.records||[]).find(x=>String(x.name||'').includes('分页查重'))||{};
  return {hasBackup:!!item.original_123?.key,error:item.original_123_error||'',queued:JSON.parse(localStorage.getItem('reeden-pan123-pending-results')||'[]').length};
});
try{
  await p.goto(origin+'/reeden-library/#import',{waitUntil:'domcontentloaded'});
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'),{},{timeout:20000});
  await p.locator('#unifiedInput').setInputFiles([await make('分页查重测试')]);
  await p.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===1&&!document.querySelector('#pauseTransfer').offsetParent,{},{timeout:60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(()=>/本次 \d+ 个原包已备份/.test(document.querySelector('#pan123BackupStatus')?.textContent||''),{},{timeout:60000});
  const first=await readState();
  assert.equal(first.hasBackup,false,'首轮写回失败时库里没有备份标记');
  assert.equal(first.queued,1,'写回失败应落进本机待写队列');
  assert.ok(secondPageHits>0,'首轮上传后校验必须翻到第二页');

  // 刷新丢掉内存字节，模拟在另一台设备/新会话里点「重试待备份」。
  failWrites=false;
  await p.reload({waitUntil:'domcontentloaded'});
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'),{},{timeout:20000});
  await p.evaluate(()=>localStorage.removeItem('reeden-pan123-pending-results'));
  const putsBefore=puts,uploadsBefore=uploadRequests,hitsBefore=secondPageHits;
  await p.waitForFunction(()=>{const b=document.querySelector('#retryPan123Backups');return b&&!b.disabled;},{},{timeout:20000});
  await p.evaluate(()=>document.querySelector('#retryPan123Backups').click());
  await p.waitForTimeout(2500);
  await p.waitForFunction(async()=>{
    const token=localStorage.getItem('reeden-sync-write-token');
    const r=await fetch('/api/library?kind=theme',{headers:token?{Authorization:'Bearer '+token}:{}});
    const j=await r.json().catch(()=>({}));
    return (j.records||[]).some(x=>String(x.name||'').includes('分页查重')&&x.original_123?.key);
  },{},{timeout:30000});
  const second=await readState();
  // 批量补备份按钮：主题库勾选后应能补所选。
  await p.evaluate(()=>document.querySelector('[data-view="themes"]')?.click());
  await p.waitForSelector('#themeList .theme-card',{timeout:20000});
  const bulk=await p.evaluate(()=>{
    const el=document.querySelector('#bulkBackup123Theme');
    const rect=document.querySelector('#toast').getBoundingClientRect();
    return {exists:!!el,toastY:Math.round(rect.top)};
  });
  assert.ok(bulk.exists,'主题库批量工具栏应有「补备份」按钮');
  assert.ok(bulk.toastY<120,'提示应固定在顶部，不再贴底被弹窗遮挡');
  assert.equal(second.hasBackup,true,'重试应翻页查到 123 里的原包并补记');
  assert.equal(second.error,'','补记后不得残留失败标记');
  assert.equal(puts,putsBefore,'重试不得再次 PUT 分块');
  assert.equal(uploadRequests,uploadsBefore,'重试不得再次申请上传');
  assert.ok(secondPageHits>hitsBefore,'重试必须真的翻到第二页查找');

  // 用真实服务端问句制造失败：新主题上传时 upload_request 回「是否继续？」，
  // 目录里又暂时查不到。详情弹窗必须显示错误区并给「继续补记」按钮。
  conflictMode=true;
  await p.evaluate(()=>document.querySelector('[data-view="import"]')?.click());
  await p.locator('#unifiedInput').setInputFiles([await make('冲突补记测试')]);
  await p.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===1&&!document.querySelector('#pauseTransfer').offsetParent,{},{timeout:60000});
  await p.locator('#commitSelectedThemes').click();
  await p.waitForFunction(async()=>{
    const token=localStorage.getItem('reeden-sync-write-token');
    const r=await fetch('/api/library?kind=theme',{headers:token?{Authorization:'Bearer '+token}:{}});
    const j=await r.json().catch(()=>({}));
    return (j.records||[]).some(x=>String(x.name||'').includes('冲突补记')&&String(x.original_123_error||'').includes('是否继续'));
  },{},{timeout:60000});
  await p.evaluate(()=>document.querySelector('[data-view="themes"]')?.click());
  await p.waitForSelector('#themeList .theme-card',{timeout:20000});
  await p.locator('#themeList .theme-card',{hasText:'冲突补记'}).locator('.theme-card-hit').first().click();
  await p.waitForSelector('#themeDialog[open]',{timeout:10000});
  const dialog=await p.evaluate(()=>{
    const note=document.querySelector('#themeDialogBody .backup-retry-note');
    const retry=note?.querySelector('[data-retry-123]');
    const all=note?.querySelector('[data-retry-all-123]');
    return {hasNote:!!note,noteText:note?.textContent||'',retryLabel:retry?.textContent||'',hasBulk:!!all};
  });
  assert.ok(dialog.hasNote,'详情弹窗必须显示备份错误区，不能只靠底部提示');
  assert.match(dialog.noteText,/已有同名原包/,'同名问句应转成看得懂的提示');
  assert.equal(dialog.retryLabel,'继续补记','同名问句应给可点的继续入口');
  assert.ok(dialog.hasBulk,'错误区应有批量补全部失败入口');
  // 稍后 123 目录可见了：点「继续补记」应翻页命中并补记成功，不再重传。
  uploaded=pendingUpload;conflictMode=false;
  await p.locator('#themeDialogBody [data-retry-123]').click();
  await p.waitForFunction(()=>/备份成功/.test(document.querySelector('#themeDialogStatus')?.textContent||''),{},{timeout:30000}).catch(async()=>{
    console.log('DIAG_RETRY',JSON.stringify(await p.evaluate(()=>({status:document.querySelector('#themeDialogStatus')?.textContent||'',note:document.querySelector('#themeDialogBody .backup-retry-note')?.textContent||'',provider:localStorage.getItem('reeden-backup-provider'),connected:localStorage.getItem('reeden-baidu-connected')}))));
    throw new Error('继续补记未成功');
  });
  const recovered=await p.evaluate(async()=>{
    const token=localStorage.getItem('reeden-sync-write-token');
    const j=await (await fetch('/api/library?kind=theme',{headers:{Authorization:'Bearer '+token}})).json();
    const item=(j.records||[]).find(x=>String(x.name||'').includes('冲突补记'))||{};
    return {hasBackup:!!item.original_123?.key,error:item.original_123_error||''};
  });
  assert.equal(recovered.hasBackup,true,'点继续补记后应补记成功');
  assert.equal(recovered.error,'','点继续补记后旧失败标记必须清掉');

  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({first,second,puts,putsBefore,uploadRequests,uploadsBefore,secondPageHits,hitsBefore,bulk,dialog,recovered},null,2));
  console.log('PASS: 超过一页的 123 备份目录在恢复时正确翻页命中；同名问句有可见的继续入口，未重传。');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
