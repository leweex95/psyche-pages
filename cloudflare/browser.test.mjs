// Synthetic browser workflow: local HTTP adapter only, never deployed.
import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import {mkdir,mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {chromium} from "playwright";
import {fixture,origin,authCookie} from "./fixture.mjs";

test("login, private shell, round trip, sign out, desktop/mobile screenshots",async()=>{
 const f=fixture(),temp=await mkdtemp(join(tmpdir(),"psyche-browser-"));
 await promisify(execFile)("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-subj","/CN=localhost","-days","1","-keyout",join(temp,"key.pem"),"-out",join(temp,"cert.pem")]);
 const server=https.createServer({key:await readFile(join(temp,"key.pem")),cert:await readFile(join(temp,"cert.pem"))},async(req,res)=>{
  try{
   const url=new URL(req.url,"http://127.0.0.1");
   const chunks=[];for await(const c of req)chunks.push(c);
   const headers=new Headers();
   for(const [k,v] of Object.entries(req.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(", "):v);
   if(headers.get("Origin")===local)headers.set("Origin",origin);
   const method=req.method;
   const result=await f.request(url.pathname+url.search,{method,headers,body:["GET","HEAD"].includes(method)?undefined:Buffer.concat(chunks)});
   const out=Object.fromEntries(result.headers);if(result.headers.getSetCookie().length)out["set-cookie"]=result.headers.getSetCookie();
   res.writeHead(result.status,out);res.end(Buffer.from(await result.arrayBuffer()));
  }catch{res.writeHead(500);res.end();}
 });
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
 const local="https://127.0.0.1:"+server.address().port;
 const url=local;
 const pythonStep=async()=>JSON.parse((await promisify(execFile)("python3",["bridge-fixture.py",url],{timeout:10000})).stdout).acknowledged;
 const output=process.env.PSYCHE_SCREENSHOTS||"/tmp/psyche-screenshots";await mkdir(output,{recursive:true});
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||"/usr/bin/google-chrome",args:["--no-sandbox"]});
 try{
  for(const [name,width,height] of [["desktop",1365,900],["mobile",390,844]]){
   const context=await browser.newContext({viewport:{width,height},ignoreHTTPSErrors:true});
   const page=await context.newPage(),errors=[],external=[];
   page.on("pageerror",e=>errors.push(String(e)));
   page.on("request",r=>{if(!r.url().startsWith(url+"/")&&!r.url().startsWith("https://github.com/login/oauth/authorize?"))external.push(r.url());});
   let redirects=0;
   await context.route("https://github.com/login/oauth/authorize?*",async route=>{
    const request=new URL(route.request().url());redirects++;
    assert.equal(request.searchParams.get("code_challenge_method"),"S256");
    const callback=new URL(url+"/auth/callback");callback.searchParams.set("state",request.searchParams.get("state"));callback.searchParams.set("code","synthetic_code");
    await route.fulfill({status:303,headers:{Location:callback.toString()},body:""});
   });
   await page.goto(url+"/");await page.getByText("Continue with GitHub").waitFor();
   await page.screenshot({path:output+"/login-"+name+".png",fullPage:true});
   await page.getByRole("button",{name:"Continue with GitHub"}).click();
   await page.getByText("Your private workspace").waitFor();
   assert.equal(redirects,1);
   const sessionCookie=(await context.cookies()).find(c=>c.name===authCookie);
   assert.ok(sessionCookie?.secure&&sessionCookie.httpOnly&&sessionCookie.sameSite==="Lax");
   const session=authCookie+"="+sessionCookie.value;
   assert.equal(await pythonStep(),false);
   await page.locator("#refresh").click();
   await page.waitForFunction(()=>document.querySelector("#bridge-state").textContent==="Connected");
   await page.locator("#ping").click();
   let acknowledged=false;
   for(let i=0;i<20;i++){acknowledged=await pythonStep();if(acknowledged)break;await new Promise(r=>setTimeout(r,50));}
   assert.equal(acknowledged,true);
   await page.locator("#refresh").click();
   await page.waitForFunction(()=>document.querySelector("#ping-state").textContent==="Passed");
   await page.screenshot({path:output+"/workspace-"+name+".png",fullPage:true});
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
   assert.ok(await page.evaluate(()=>localStorage.length===0&&sessionStorage.length===0));
   await page.getByRole("button",{name:"Sign out",exact:true}).click();
   await page.getByText("Continue with GitHub").waitFor();
   assert.equal((await f.request("/api/status",{headers:{Cookie:session}})).status,403);
   assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   await context.close();
  }
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve));await rm(temp,{recursive:true,force:true});}
});
