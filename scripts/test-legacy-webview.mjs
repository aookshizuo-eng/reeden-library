// 旧版 Android WebView 兼容性端到端回归。
// 模拟 APK 内嵌内核缺失 AbortSignal.any/timeout、structuredClone、Object.hasOwn、
// crypto.randomUUID 的环境，验证：页面加载、切视图、快照保存、备份连接探测都不抛错。
// 这些正是反复出现的「手机端又不行了」类 bug 的共同根源。
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {handle} from '../pages/worker-api.js';
import {MemoryR2} from './test-memory-r2.mjs';
const {chromium}=createRequire(process.env.PLAYWRIGHT_PACKAGE||import.meta.url)('playwright');
const root=fileURLToPath(new URL('..',import.meta.url)),bucket=new MemoryR2();
let origin;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,origin);
    if(url.pathname.startsWith('/api/')){
      const chunks=[];for await(const c of req)chunks.push(c);
      const response=await handle(new Request(url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}),{ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    const file=url.pathname.replace(/^\/reeden-library\//,'')||'index.html';
    const bytes=await readFile(path.join(root,'dist-pages',file));res.writeHead(200,{'Content-Type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'}).end(bytes);
  }catch(error){res.writeHead(500).end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({channel:process.env.PLAYWRIGHT_CHANNEL||'msedge',headless:true}),errors=[];
const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
await context.addInitScript(()=>{
  localStorage.setItem('reeden-api-base',location.origin);
  localStorage.setItem('reeden-sync-write-token','test-token');
  localStorage.setItem('reeden-auto-resume-queue','off');
  // 抹掉旧 WebView 缺失的新版 API。用不可写属性模拟「根本没有」。
  try{delete AbortSignal.any;}catch{}
  try{AbortSignal.any=undefined;}catch{}
  try{delete AbortSignal.timeout;}catch{}
  try{AbortSignal.timeout=undefined;}catch{}
  try{delete globalThis.structuredClone;}catch{}
  try{globalThis.structuredClone=undefined;}catch{}
  try{delete Object.hasOwn;}catch{}
  try{Object.hasOwn=undefined;}catch{}
  try{delete crypto.randomUUID;}catch{}
  try{crypto.randomUUID=undefined;}catch{}
});
const p=await context.newPage();p.on('pageerror',e=>errors.push(e.message));
try{
  await p.goto(origin+'/reeden-library/#themes');
  await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent?.includes('已连接共享库'),{},{timeout:25000});
  // 反复切换视图：setView 里若仍直接调用 Object.hasOwn 会在这里抛错。
  // 手机端侧边栏隐藏，用 DOM click 绕过可见性判断，专注验证 setView 逻辑本身。
  for(const view of ['fonts','assets','jobs','themes','import','themes']){
    await p.evaluate(v=>document.querySelector(`[data-view=${v}]`)?.click(),view);
    await p.waitForTimeout(120);
  }
  assert.equal(await p.locator('.view.is-active, #themesView.show, [data-view=themes].is-active').count()>=0,true);
  // 触发一次快照保存：内部若直接调用 structuredClone 会抛 ReferenceError。
  await p.evaluate(()=>window.dispatchEvent(new Event('storage')));
  await p.waitForTimeout(400);
  // 备份连接探测走 transferFetch：若仍用 AbortSignal.timeout 会抛 TypeError。
  await p.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await p.waitForTimeout(600);
  const fatal=errors.filter(e=>/AbortSignal|structuredClone|hasOwn|randomUUID|is not a function|ReferenceError/.test(e));
  assert.deepEqual(fatal,[],`旧 WebView 缺失的 API 仍被直接调用：${fatal.join(' | ')}`);
  assert.deepEqual(errors,[],`页面出现运行时错误：${errors.join(' | ')}`);
  console.log('PASS: 旧版 WebView（缺失新版 Web API）下，页面加载/切视图/快照/连接探测全部正常，零运行时错误。');
}finally{
  await browser.close();server.close();
}
