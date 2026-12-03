import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright-core';
const ROOT=join(dirname(fileURLToPath(import.meta.url)),'../..');
const PORT=Number(process.env.E2E_PORT||3299)+10;const BASE=`http://127.0.0.1:${PORT}`;
const chrome=process.env.CHROME_PATH||'/usr/bin/google-chrome';
let server,browser,temp;
before(async()=>{
 temp=mkdtempSync(join(tmpdir(),'llm-navigation-'));
 server=spawn(process.execPath,['server.js'],{cwd:ROOT,env:{...process.env,HOST:'127.0.0.1',PORT:String(PORT),VAD_PORT:String(PORT+1),MONITOR_DATA_DIR:join(temp,'monitor'),LOG_DIR:join(temp,'logs')},stdio:'ignore'});
 for(let i=0;i<150;i++){try{if((await fetch(BASE+'/api/health')).ok)break;}catch{}await delay(100);}
 browser=await chromium.launch({executablePath:chrome,args:['--no-sandbox']});
});
after(async()=>{if(browser)await browser.close();if(server){const done=new Promise(r=>server.once('exit',r));server.kill('SIGTERM');await done;}if(temp)rmSync(temp,{recursive:true,force:true});});
async function context(){const c=await browser.newContext();await c.addInitScript(()=>localStorage.setItem('llm-monitor-autosync-v1','0'));return c;}
async function managementPage(c){
 // Model the deployed management listener: / is its monitor landing, but /index.html is the explicit tool entry.
 await c.route(BASE+'/',r=>r.fulfill({status:302,headers:{location:'/monitor.html'},body:''}));
 const p=await c.newPage();await p.goto(BASE+'/monitor.html');return p;
}
test('cold navigation never inserts unstyled oversized shell icons',async()=>{
 const c=await context();try{
  await c.route('**/ui/*.css',async r=>{await delay(650);await r.continue();});
  await c.addInitScript(()=>{
   window.shellPaint=[];
   const observer=new MutationObserver(()=>{
    const svg=document.querySelector('.ui-sidebar svg');if(!svg)return;
    const style=getComputedStyle(svg),box=svg.getBoundingClientRect();
    window.shellPaint.push({width:box.width,height:box.height,fill:style.fill,styles:['tokens.css','components.css','shell.css'].every(n=>!!document.querySelector('link[data-ui-style="'+n+'"]')?.sheet)});
    observer.disconnect();
   });observer.observe(document,{subtree:true,childList:true});
  });
  const p=await c.newPage();
  for(const path of ['/voice.html','/monitor.html','/index.html']){
   await p.goto(BASE+path);const samples=await p.evaluate(()=>window.shellPaint);
   assert.equal(samples.length,1,path+' shell observed');
   assert.ok(samples[0].width<=32 && samples[0].height<=32,path+' first shell SVG must be small: '+JSON.stringify(samples[0]));
   assert.equal(samples[0].fill,'none',path+' shell SVG must never become a filled polygon');
   assert.ok(samples[0].styles,path+' shared styles must be available before inserting the shell');
  }
 }finally{await c.close();}
});
test('speed navigation escapes a management root redirect',async()=>{
 const c=await context();try{const p=await managementPage(c);
 await p.locator('.ui-nav-link').filter({hasText:'速度测试'}).click();await p.waitForLoadState('domcontentloaded');
 assert.equal(new URL(p.url()).pathname,'/index.html','speed navigation must use the explicit tool entry, not management root');
 await p.locator('#apiUrl').waitFor({state:'visible'});
 }finally{await c.close();}
});
