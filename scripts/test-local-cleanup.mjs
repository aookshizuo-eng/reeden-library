// Build first. Uses Playwright (or PLAYWRIGHT_PACKAGE pointing at its package.json).
// All deleted files are disposable OPFS fixtures, never the user's local files.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile, mkdir, mkdtemp, writeFile, unlink, rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';

const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url)('playwright');
const codec=createRequire(import.meta.url)('../site/free_codec.js');
const root=fileURLToPath(new URL('..',import.meta.url)),bucket=new MemoryR2();
let origin;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,origin);
    if(url.pathname.startsWith('/api/')){
      const chunks=[];for await(const part of req)chunks.push(part);
      const response=await handle(new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}),{ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    const file=url.pathname.replace(/^\/reeden-library\//,'')||'index.html';
    const bytes=await readFile(path.join(root,'dist-pages',file));
    res.writeHead(200,{'Content-Type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'}).end(bytes);
  }catch(error){res.writeHead(500).end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||'msedge',headless:true});
const errors=[];
async function page(){
  const context=await browser.newContext({viewport:{width:1280,height:900}});
  await context.addInitScript(()=>{
    localStorage.setItem('reeden-api-base',location.origin);localStorage.setItem('reeden-sync-write-token','test-token');localStorage.setItem('reeden-auto-resume-queue','off');localStorage.setItem('reeden-local-cleanup','1');
    window.cleanupCalls={folders:0,fileRequests:0,fileRemoves:0,activation:[]};
    const query=FileSystemDirectoryHandle.prototype.queryPermission;
    FileSystemDirectoryHandle.prototype.queryPermission=function(...args){return window.cleanupRevoked?Promise.resolve('prompt'):query.apply(this,args);};
    FileSystemFileHandle.prototype.requestPermission=async()=>{window.cleanupCalls.fileRequests++;throw new DOMException('User activation is required to request permissions.','SecurityError');};
    FileSystemFileHandle.prototype.remove=async()=>{window.cleanupCalls.fileRemoves++;throw new Error('Per-file deletion must not be used');};
  });
  const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));
  await p.goto(origin+'/reeden-library/#import');await p.waitForFunction(()=>document.querySelector('#apiBaseStatus').textContent.includes('已连接共享库'));
  return p;
}
const svg=label=>`<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>`;
async function seed(p,files,selected=files.map(x=>x.path)){
  await p.evaluate(async({files,selected})=>{
    const root=await(await navigator.storage.getDirectory()).getDirectoryHandle('batch-cleanup-'+crypto.randomUUID(),{create:true});
    const handles=new Map();
    for(const item of files){const parts=item.path.split('/'),name=parts.pop();let parent=root;for(const part of parts)parent=await parent.getDirectoryHandle(part,{create:true});const handle=await parent.getFileHandle(name,{create:true}),writer=await handle.createWritable();await writer.write(typeof item.text==='string'?item.text:Uint8Array.from(item.text));await writer.close();handles.set(item.path,handle);}
    window.cleanupRoot=root;window.cleanupPaths=[...handles.keys()];window.cleanupPickResult='allow';
    window.showOpenFilePicker=async()=>selected.map(name=>{
      const handle=handles.get(name);
      return {getFile:()=>handle.getFile(),isSameEntry:other=>handle.isSameEntry(other),queryPermission:async()=> 'prompt',requestPermission:()=>handle.requestPermission({mode:'readwrite'}),remove:()=>handle.remove()};
    });
    window.showDirectoryPicker=async options=>{
      window.cleanupCalls.folders++;window.cleanupCalls.activation.push(navigator.userActivation.isActive);
      if(options.mode!=='readwrite')throw new Error('Expected directory write access');
      if(window.cleanupPickResult==='cancel')throw new DOMException('Canceled','AbortError');
      if(window.cleanupPickResult==='deny')throw new DOMException('Permission denied','NotAllowedError');
      window.cleanupRevoked=false;return window.cleanupRoot;
    };
  },{files,selected});
}
async function removeSelected(p){
  await p.locator('#selectAllReview').check();await p.locator('#removeSelectedImports').click();await p.locator('#removeImportWithLocal').click();await p.waitForSelector('#cleanupDialog[open]');
}
async function remaining(p){return p.evaluate(async()=>{const found=[];async function walk(dir,prefix=''){for await(const entry of dir.values()){if(entry.kind==='directory')await walk(entry,prefix+entry.name+'/');else found.push(prefix+entry.name);}}await walk(window.cleanupRoot);return found.sort();});}
async function checkCalls(p,folders){const calls=await p.evaluate(()=>window.cleanupCalls);assert.equal(calls.folders,folders);assert.equal(calls.fileRequests,0);assert.equal(calls.fileRemoves,0);assert.ok(calls.activation.every(Boolean),'directory picker must start in the user click');}
try{
  // Regression: 60 read-only handles used to prompt twice, then fail 58 times.
  const bulk=await page(),files=Array.from({length:60},(_,i)=>({path:`${i%3===0?'一/':i%3===1?'二/深/':''}作者 - 主题${i}.svg`,text:svg('作品'+i)}));
  await seed(bulk,[...files,{path:'保留.svg',text:svg('unselected')},{path:'保留同名.svg',text:svg('identical-copy')},{path:'无关.txt',text:'untouched'}],files.map(x=>x.path));
  await bulk.locator('#chooseUnifiedFiles').click();await bulk.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===60);
  await removeSelected(bulk);assert.equal(await bulk.locator('#cleanupList input:checked').count(),60);assert.equal(await bulk.locator('#cleanupList input:disabled').count(),0);
  await bulk.locator('#cleanupConfirm').click();await bulk.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 60'));
  assert.deepEqual(await remaining(bulk),['保留.svg','保留同名.svg','无关.txt']);await checkCalls(bulk,1);
  console.log('PASS: 60 real OPFS files across nested folders deleted with one directory grant and zero per-file permission requests.');

  const rememberedName=await bulk.evaluate(()=>window.cleanupRoot.name);
  await bulk.reload();await bulk.waitForFunction(()=>document.querySelector('#apiBaseStatus').textContent.includes('已连接共享库'));
  await bulk.evaluate(async name=>{
    window.cleanupRoot=await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
    window.showOpenFilePicker=async()=>[await window.cleanupRoot.getFileHandle('保留.svg')];
    window.showDirectoryPicker=async()=>{window.cleanupCalls.folders++;throw new Error('已授权文件夹不应再次打开选择器');};
  },rememberedName);
  await bulk.locator('#chooseUnifiedFiles').click();await bulk.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===1);
  await bulk.locator('#commitSelectedThemes').click();await bulk.waitForSelector('#cleanupDialog[open]');
  assert.equal(await bulk.locator('#cleanupConfirm').innerText(),'删除所选（1）','saved write access should be reused after reload and a new upload');
  await bulk.locator('#cleanupConfirm').click();await bulk.waitForFunction(()=>document.querySelector('#unifiedImportStatus').textContent.includes('已删除 1 个'));
  assert.deepEqual(await remaining(bulk),['保留同名.svg','无关.txt']);await checkCalls(bulk,0);
  console.log('PASS: a separate upload after reload uses the remembered folder without opening the directory picker.');

  await bulk.locator('#unifiedInput').setInputFiles([{name:'保留同名.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('identical-copy'))}]);
  await bulk.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===1);
  await bulk.locator('#commitSelectedThemes').click();await bulk.waitForSelector('#cleanupDialog[open]');
  assert.match(await bulk.locator('#cleanupConfirm').innerText(),/授权文件夹/,'a cached copy cannot be identified as an ordinary input without a source handle');
  await bulk.locator('#cleanupCancel').click();
  assert.deepEqual(await remaining(bulk),['保留同名.svg','无关.txt']);await checkCalls(bulk,0);

  const locked=await page();
  const lockedRed=await codec.writeZipEntries([{name:'theme.json',bytes:Buffer.from(JSON.stringify({name:'被占用测试主题',author:'本机测试'}))}],{store:true});
  await seed(locked,[{path:'主题目录/被占用.red',text:[...lockedRed]},{path:'不可读取/无关.svg',text:svg('unrelated')}],['主题目录/被占用.red']);
  await locked.evaluate(async()=>{
    window.showOpenFilePicker=async()=>[await (await window.cleanupRoot.getDirectoryHandle('主题目录')).getFileHandle('被占用.red')];
    const values=FileSystemDirectoryHandle.prototype.values;
    FileSystemDirectoryHandle.prototype.values=function(){
      if(this.name==='不可读取')throw new DOMException('Cannot enumerate this child directory','NotAllowedError');
      return values.call(this);
    };
    const remove=FileSystemDirectoryHandle.prototype.removeEntry;
    window.cleanupLocked=true;
    FileSystemDirectoryHandle.prototype.removeEntry=function(name,...rest){
      if(window.cleanupLocked&&name==='被占用.red')return Promise.reject(new DOMException('The file is locked','NoModificationAllowedError'));
      if(window.cleanupPretendDeleted&&name==='被占用.red')return Promise.resolve();
      return remove.call(this,name,...rest);
    };
  });
  await locked.locator('#chooseUnifiedFiles').click();await locked.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===1&&document.querySelector('#pauseTransfer').hidden);
  await locked.locator('#commitSelectedThemes').click();await locked.waitForSelector('#cleanupDialog[open]');
  await locked.locator('#cleanupConfirm').click();
  await locked.waitForFunction(()=>/已删除 0 个.*被占用\.red.*占用/.test(document.querySelector('#cleanupNote').textContent),null,{timeout:3500});
  assert.equal(await locked.locator('#cleanupDialog[open]').count(),1,'failed deletes must keep the result visible');
  assert.equal(await locked.evaluate(async()=>Boolean(await (await window.cleanupRoot.getDirectoryHandle('主题目录')).getFileHandle('被占用.red'))),true);
  await locked.evaluate(()=>{window.cleanupLocked=false;window.cleanupPretendDeleted=true;});
  await locked.locator('#cleanupConfirm').click();
  await locked.waitForFunction(()=>/已删除 0 个.*删除后该文件名仍存在/.test(document.querySelector('#cleanupNote').textContent));
  assert.equal(await locked.locator('#cleanupDialog[open]').count(),1,'a no-op OS delete must not be reported as success');
  await locked.evaluate(()=>window.cleanupPretendDeleted=false);
  await locked.locator('#cleanupConfirm').click();
  await locked.waitForSelector('#cleanupDialog[open]',{state:'detached'});
  await locked.waitForFunction(()=>document.querySelector('#unifiedImportStatus').textContent.includes('已删除 1 个'));
  assert.equal(await locked.evaluate(async()=>{
    const folder=await window.cleanupRoot.getDirectoryHandle('主题目录');
    try{await folder.getFileHandle('被占用.red');return false;}catch(error){return error.name==='NotFoundError';}
  }),true);
  await checkCalls(locked,1);
  console.log('PASS: known originals are found without scanning unrelated directories, and a failed OS delete stays visible and can be retried without another picker.');

  const canceled=await page();await seed(canceled,[{path:'甲.svg',text:svg('a')},{path:'乙.svg',text:svg('b')}]);
  await canceled.locator('#chooseUnifiedFiles').click();await canceled.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===2);await removeSelected(canceled);
  await canceled.evaluate(()=>window.cleanupPickResult='cancel');await canceled.locator('#cleanupConfirm').click();await canceled.waitForFunction(()=>!document.querySelector('#cleanupConfirm').disabled);assert.equal((await remaining(canceled)).length,2);assert.equal(await canceled.locator('#cleanupDialog').isVisible(),true);
  await canceled.evaluate(()=>window.cleanupPickResult='deny');await canceled.locator('#cleanupConfirm').click();await canceled.waitForFunction(()=>document.querySelector('#cleanupNote').textContent.includes('授权失败'));assert.equal((await remaining(canceled)).length,2);
  await canceled.evaluate(()=>window.cleanupPickResult='allow');await canceled.locator('#cleanupList input').nth(1).uncheck();await canceled.locator('#cleanupConfirm').click();await canceled.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 1'));assert.deepEqual(await remaining(canceled),['乙.svg']);await checkCalls(canceled,3);
  console.log('PASS: cancellation and denial preserve every file; retry keeps the unchecked source.');

  const safe=await page();await seed(safe,[{path:'一/重复.svg',text:svg('same')},{path:'二/重复.svg',text:svg('same')},{path:'改变.svg',text:svg('new!')},{path:'匹配.svg',text:svg('okay')}],[]);
  await safe.locator('#unifiedInput').setInputFiles([{name:'重复.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('same'))},{name:'改变.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('old!'))},{name:'匹配.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('okay'))}]);
  await safe.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===3);await removeSelected(safe);await safe.locator('#cleanupConfirm').click();await safe.waitForFunction(()=>document.querySelector('#cleanupNote').textContent.includes('仍有 2 个未匹配'));assert.equal((await remaining(safe)).length,4);
  await safe.locator('#cleanupList input').nth(0).uncheck();await safe.locator('#cleanupList input').nth(1).uncheck();
  if(process.env.CLEANUP_SCREENSHOTS){await mkdir(process.env.CLEANUP_SCREENSHOTS,{recursive:true});await safe.screenshot({path:path.join(process.env.CLEANUP_SCREENSHOTS,'cleanup-desktop.png')});await safe.setViewportSize({width:390,height:844});await safe.screenshot({path:path.join(process.env.CLEANUP_SCREENSHOTS,'cleanup-mobile.png')});assert.ok(await safe.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
  await safe.locator('#cleanupConfirm').click();await safe.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 1'));assert.deepEqual(await remaining(safe),['一/重复.svg','二/重复.svg','改变.svg']);await checkCalls(safe,1);
  console.log('PASS: ambiguous duplicates and same-size changed files stay intact; matched files can be deleted independently.');

  const uploaded=await page(),themeFiles=[];
  for(const name of ['木の草本木','木の淡淡的','木の等风','木の白昼','木の晓雾','木の暮色']){
    const bytes=await codec.writeZipEntries([{name:'theme.json',bytes:Buffer.from(JSON.stringify({name,author:'颗🍊头'}))}],{store:true});
    themeFiles.push({path:`${name}.red`,text:[...bytes]});
  }
  // The selected middle original is in a different folder. Choose only the
  // folder with the other five and leave all six selected in the dialog.
  await seed(uploaded,themeFiles.map((item,i)=>({...item,path:(i===1?'另一个文件夹/':'已授权文件夹/')+item.path})));
  await uploaded.evaluate(async()=>{
    window.cleanupOriginalRoot=window.cleanupRoot;
    window.cleanupRoot=await window.cleanupRoot.getDirectoryHandle('空文件夹',{create:true});
    localStorage.setItem('reeden-backup-123-enabled','off');
  });
  const diskDir=await mkdtemp(path.join(tmpdir(),'reeden-cleanup-'));
  const inputs=themeFiles.map(item=>path.join(diskDir,item.path));
  try {
    for(let i=0;i<inputs.length;i++)await writeFile(inputs[i],Buffer.from(themeFiles[i].text),{flag:'wx'});
    await uploaded.locator('#unifiedInput').setInputFiles(inputs);
    await uploaded.waitForFunction(()=>document.querySelectorAll('#reviewList .review-card').length===6&&document.querySelector('#pauseTransfer').hidden);
    await uploaded.locator('#commitSelectedThemes').click();await uploaded.waitForSelector('#cleanupDialog[open]');
    assert.match(await uploaded.locator('#cleanupDialogDescription').innerText(),/6 个文件已上传成功/);
    await uploaded.locator('#cleanupConfirm').click();
    await uploaded.waitForFunction(()=>document.querySelector('#cleanupNote').textContent.includes('仍有 6 个未匹配'));
    assert.match(await uploaded.locator('#cleanupNote').innerText(),/尚未删除任何文件/);
    assert.equal(await uploaded.locator('#cleanupList input:checked').count(),6);
    await uploaded.evaluate(async()=>window.cleanupRoot=await window.cleanupOriginalRoot.getDirectoryHandle('已授权文件夹'));
    assert.equal((await remaining(uploaded)).length,5,'granting an unrelated folder must not delete anything');
    await uploaded.getByRole('button',{name:/授权文件夹并删除/}).click();
    await uploaded.waitForSelector('#cleanupDialog[open]',{state:'detached',timeout:3200});
    await uploaded.waitForFunction(()=>document.querySelector('#unifiedImportStatus').textContent.includes('已删除 5 个'));
    assert.match(await uploaded.locator('#unifiedImportStatus').innerText(),/保留 1 个/);
    assert.deepEqual(await remaining(uploaded),[]);
    assert.deepEqual(await uploaded.evaluate(async name=>{
      const handle=await (await window.cleanupOriginalRoot.getDirectoryHandle('另一个文件夹')).getFileHandle(name);
      return [...new Uint8Array(await (await handle.getFile()).arrayBuffer())];
    },themeFiles[1].path),themeFiles[1].text,'the unmatched file must remain byte-for-byte intact');
    assert.equal(await uploaded.evaluate(async()=>{
      const result=await (await fetch('/api/themes',{headers:{Authorization:'Bearer test-token'}})).json();return result.records.filter(row=>row.author==='颗🍊头').length;
    }),6,'local cleanup must leave all uploaded theme records intact');
    assert.equal(await uploaded.locator('#cleanupVerified, #retryLocalCleanup').count(),0,'cleanup must not add a second action');
    await checkCalls(uploaded,2);
    console.log('PASS: after uploading six RED themes, the authorize-and-delete button removes the five matches immediately and leaves the unmatched sixth intact.');
  }finally{
    await uploaded.context().close();
    await Promise.all(inputs.map(file=>unlink(file).catch(error=>{if(error.code!=='ENOENT')throw error;})));
    await rmdir(diskDir);
  }

  const across=await page();
  await seed(across,[{path:'一/同名/甲.svg',text:svg('copy')},{path:'二/同名/甲.svg',text:svg('copy')},{path:'二/同名/乙.svg',text:svg('second')}],['一/同名/甲.svg','二/同名/乙.svg']);
  await across.evaluate(async()=>{
    window.cleanupOriginalRoot=window.cleanupRoot;
    window.cleanupRoot=await (await window.cleanupRoot.getDirectoryHandle('二')).getDirectoryHandle('同名');
  });
  await across.locator('#chooseUnifiedFiles').click();await across.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===2);
  await removeSelected(across);await across.locator('#cleanupConfirm').click();await across.waitForFunction(()=>document.querySelector('#cleanupNote').textContent.includes('仍有 1 个未匹配'));
  assert.deepEqual(await remaining(across),['乙.svg','甲.svg'].sort());
  await across.evaluate(async()=>window.cleanupRoot=await (await window.cleanupOriginalRoot.getDirectoryHandle('一')).getDirectoryHandle('同名'));
  await across.locator('#cleanupConfirm').click();await across.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 2'));
  await across.evaluate(()=>window.cleanupRoot=window.cleanupOriginalRoot);
  assert.deepEqual(await remaining(across),['二/同名/甲.svg']);await checkCalls(across,2);
  assert.equal(await across.evaluate(()=>new Promise((resolve,reject)=>{
    const r=indexedDB.open('reeden-transfers-v1');r.onsuccess=()=>{
      const q=r.result.transaction('dirs').objectStore('dirs').get('cleanup-directories');
      q.onsuccess=()=>resolve(q.result.filter(handle=>handle.name==='同名').length);q.onerror=()=>reject(q.error);
    };r.onerror=()=>reject(r.error);
  })),2,'different folders with the same name must both be remembered');
  console.log('PASS: a second folder can complete cleanup; an identical copy at a different path is never substituted for a known original.');

  const folder=await page();await seed(folder,[{path:'甲.svg',text:svg('folder-a')},{path:'深/乙.svg',text:svg('folder-b')}]);await folder.locator('#chooseUnifiedFolder').click();await folder.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===2);
  assert.equal(await folder.evaluate(()=>new Promise((resolve,reject)=>{const r=indexedDB.open('reeden-transfers-v1');r.onsuccess=()=>{const q=r.result.transaction('files').objectStore('files').getAll();q.onsuccess=()=>resolve(q.result.length===2&&q.result.every(row=>row.directory?.kind==='directory'&&row.parent?.kind==='directory'));q.onerror=()=>reject(q.error);};})),true,'recovery checkpoints retain the granted root');
  await removeSelected(folder);await folder.locator('#cleanupConfirm').click();await folder.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 2'));assert.deepEqual(await remaining(folder),[]);await checkCalls(folder,1);
  console.log('PASS: an already-authorized folder needs no second picker; recovery checkpoints retain root handles.');

  const restored=await page();await seed(restored,[{path:'恢复甲.svg',text:svg('resume-a')},{path:'深/恢复乙.svg',text:svg('resume-b')}]);await restored.locator('#chooseUnifiedFolder').click();await restored.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===2);
  await restored.reload();await restored.waitForSelector('#localResumePanel:not([hidden])');
  await restored.evaluate(async()=>{
    const rows=await new Promise(resolve=>{const r=indexedDB.open('reeden-transfers-v1');r.onsuccess=()=>{const q=r.result.transaction('files').objectStore('files').getAll();q.onsuccess=()=>resolve(q.result);};});
    window.cleanupRoot=rows[0].directory;window.cleanupRevoked=true;
    window.showDirectoryPicker=async()=>{window.cleanupCalls.folders++;window.cleanupCalls.activation.push(navigator.userActivation.isActive);window.cleanupRevoked=false;return window.cleanupRoot;};
  });
  await restored.locator('#resumeLocalTransfers').click();await restored.waitForSelector('#cleanupDialog[open]');assert.match(await restored.locator('#cleanupConfirm').innerText(),/授权文件夹/);await checkCalls(restored,0);
  await restored.locator('#cleanupConfirm').click();await restored.waitForFunction(()=>document.querySelector('#unifiedImportStatus').textContent.includes('已删除 2'));assert.deepEqual(await remaining(restored),[]);await checkCalls(restored,1);
  console.log('PASS: after reload, real uploads resume from checkpoints; expired folder permission is renewed once by a click.');

  const native=await page();await native.evaluate(()=>{
    window.showDirectoryPicker=undefined;window.showOpenFilePicker=undefined;
    window.RedGardenNative={capability:()=>JSON.stringify({canDelete:true}),deleteFiles:payload=>{window.nativeDeleted=JSON.parse(payload);return JSON.stringify({deleted:window.nativeDeleted.length});}};
  });
  await native.locator('#unifiedInput').setInputFiles([{name:'手机.svg',mimeType:'image/svg+xml',buffer:Buffer.from(svg('native'))}]);await native.waitForFunction(()=>document.querySelectorAll('#pendingList .pending-card').length===1);await removeSelected(native);await native.locator('#cleanupConfirm').click();await native.waitForFunction(()=>document.querySelector('#reviewBatchStatus').textContent.includes('本地已删除 1'));assert.equal((await native.evaluate(()=>window.nativeDeleted))[0].name,'手机.svg');await checkCalls(native,0);
  console.log('PASS: Android native deletion remains available without a directory picker.');
  assert.deepEqual(errors,[]);console.log('PASS: no browser runtime errors.');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
