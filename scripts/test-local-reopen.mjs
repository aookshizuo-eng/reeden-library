import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { handle } from '../pages/worker-api.js';
import { MemoryR2 } from './test-memory-r2.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const bucket=new MemoryR2();
if (!process.argv[2]) throw Error('Pass a .red package for the import test');
let origin;
const server=createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,origin);
  if(u.pathname.startsWith('/api/')){
   const chunks=[];for await(const c of req)chunks.push(c);
   const response=await handle(new Request(u,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})}),{ASSETS:bucket,SYNC_WRITE_TOKEN:'test-token',ALLOWED_ORIGINS:origin},async()=>{throw new Error('no external connections')});
   res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
  }
  const file=u.pathname.slice(1)||'index.html';
  const bytes=await readFile(path.join(process.cwd(),'dist-pages',file));res.writeHead(200,{'Content-Type':file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'}).end(bytes);
 }catch(error){res.writeHead(404).end(error.message);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
console.log(origin);
const browser=await chromium.launch({channel:'msedge',headless:true});
const context=await browser.newContext({viewport:{width:1440,height:900}});
await context.addInitScript(()=>{localStorage.setItem('reeden-api-base',location.origin);localStorage.setItem('reeden-sync-write-token',location.search ? 'changed' : 'test-token');localStorage.setItem('reeden-auto-resume-queue','off');localStorage.setItem('reeden-backup-123-enabled','off')});
const p=await context.newPage();p.on('pageerror',e=>console.error('Page Error',e.message));
await p.route('**/*',r=>r.request().url().startsWith(origin)?r.continue():r.abort());
const bytes=await readFile(process.argv[2]);
await p.route('**/__shared__/*',r=>r.fulfill({body:bytes}));
let calls=[];
p.on('request',r=>{if(r.url().includes('/api/'))calls.push(new URL(r.url()).pathname)});
try{
 await p.goto(origin+'/#themes');await p.waitForFunction(()=>document.querySelector('#apiBaseStatus')?.textContent.includes('已连接共享库'));
 await p.evaluate(()=>window.onRedGardenSharedFiles(JSON.stringify([{name:'test.red',id:'1.red'}])));
 await p.waitForFunction(()=>!document.querySelector('#commitSelectedThemes')?.disabled,null,{timeout:10000});
 await p.locator('#commitSelectedThemes').click();
 await p.waitForFunction(()=>document.querySelector('#unifiedImportStatus').textContent.includes('整批上传完成'),null,{timeout:30000});
 await p.evaluate(()=>document.querySelector('[data-view=themes]').click());
 await p.waitForTimeout(1200);
 const view=()=>p.evaluate(()=>[document.querySelectorAll('.theme-card').length,document.querySelector('.theme-thumbnail img')?.naturalWidth,document.querySelector('#themeCount').textContent]);
 console.log('import',await view());
 calls=[];await p.reload();await p.waitForTimeout(1200);console.log('reload',await view(),calls);assert.ok((await view())[1]>0);assert.ok(!calls.some(c=>c.startsWith('/api/library')||c.startsWith('/api/objects/')));
 calls=[];await p.route('**/api/**',r=>r.abort());await p.reload();await p.waitForTimeout(1200);console.log('offline',await view(),calls);
 assert.equal((await view())[0],1);
 assert.ok((await view())[1]>0);
 assert.ok(!calls.some(c=>c.startsWith('/api/library')||c.startsWith('/api/objects/')));
 await p.unroute('**/api/**');
 await p.locator('#refreshThemes').click();
 await p.waitForTimeout(900);
 assert.ok(calls.includes('/api/library'));
 assert.equal((await view())[0],1);
 await p.goto(origin+'/?changed=1#themes');
 await p.waitForTimeout(1000);
 assert.equal((await view())[0],0);
 console.log('PASS manual refresh and credential change');
}finally{await browser.close();server.closeAllConnections();server.close()}
