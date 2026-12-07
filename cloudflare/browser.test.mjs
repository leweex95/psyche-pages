// Synthetic browser workflow: local HTTP adapter only, never deployed.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {mkdir} from "node:fs/promises";
import {chromium} from "playwright";
import {fixture,origin,authCookie} from "./fixture.mjs";

test("login, private shell, round trip, sign out, desktop/mobile screenshots",async()=>{
 const f=fixture();
 const server=http.createServer(async(req,res)=>{
  try{
   const url=new URL(req.url,"http://127.0.0.1");
   const chunks=[];for await(const c of req)chunks.push(c);
   const headers=new Headers();
   for(const [k,v] of Object.entries(req.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(", "):v);
   if(headers.has("Origin"))headers.set("Origin",origin);
   const method=req.method;
   const result=await f.request(url.pathname+url.search,{method,headers,body:["GET","HEAD"].includes(method)?undefined:Buffer.concat(chunks)});
   const out=Object.fromEntries(result.headers);if(result.headers.getSetCookie().length)out["set-cookie"]=result.headers.getSetCookie();
   res.writeHead(result.status,out);res.end(Buffer.from(await result.arrayBuffer()));
  }catch{res.writeHead(500);res.end();}
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 const url="http://127.0.0.1:"+server.address().port;
 const output=process.env.PSYCHE_SCREENSHOTS||"/tmp/psyche-screenshots";await mkdir(output,{recursive:true});
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||"/usr/bin/google-chrome",args:["--no-sandbox"]});
 try{
  for(const [name,width,height] of [["desktop",1365,900],["mobile",390,844]]){
   const context=await browser.newContext({viewport:{width,height}});
   const page=await context.newPage(),errors=[],external=[];
   page.on("pageerror",e=>errors.push(String(e)));
   page.on("request",r=>{if(!r.url().startsWith(url+"/"))external.push(r.url());});
   await page.goto(url+"/");await page.getByText("Continue with GitHub").waitFor();
   await page.screenshot({path:output+"/login-"+name+".png",fullPage:true});
   const session=await f.login();
   await context.addCookies([{name:authCookie,value:session.split("=")[1],url,httpOnly:true,sameSite:"Lax"}]);
   await page.reload();await page.getByText("Your private workspace").waitFor();
   await f.agent("/bridge/poll",{protocol:1});
   await page.locator("#refresh").click();
   await page.locator("#bridge-state").getByText("Connected",{exact:true}).waitFor();
   await page.locator("#ping").click();
   let cmd;
   for(let i=0;i<20;i++){cmd=(await(await f.agent("/bridge/poll",{protocol:1})).json()).command;if(cmd)break;await new Promise(r=>setTimeout(r,50));}
   assert.equal(cmd?.op,"ping");
   assert.equal((await f.agent("/bridge/ack",{protocol:1,id:cmd.id})).status,200);
   await page.locator("#refresh").click();
   await page.locator("#ping-state").getByText("Passed",{exact:true}).waitFor();
   await page.screenshot({path:output+"/workspace-"+name+".png",fullPage:true});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   assert.ok(await page.evaluate(()=>localStorage.length===0&&sessionStorage.length===0));
   await page.getByRole("button",{name:"Sign out",exact:true}).click();
   await page.getByText("Continue with GitHub").waitFor();
   assert.equal((await f.request("/api/status",{headers:{Cookie:session}})).status,403);
   assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   await context.close();
  }
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});
