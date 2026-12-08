// Real browser + actual workerd/SQLite relay + actual companion speech models.
import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import https from "node:https";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {chromium} from "playwright";
import {fixtureEnv,origin,authCookie} from "./fixture.mjs";
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,ms,label){
 const deadline=Date.now()+ms;
 do{if(await fn())return;await pause(150);}while(Date.now()<deadline);
 assert.fail(label);
}
async function terminate(proc){
 if(!proc||proc.exitCode!==null)return;
 proc.kill("SIGTERM");
 await Promise.race([new Promise(r=>proc.once("exit",r)),pause(3000)]);
 if(proc.exitCode===null)proc.kill("SIGKILL");
}
test("real speech through browser, Worker and backend: multiple turns and restart",{timeout:420000},async()=>{
 const state=await mkdtemp(join(tmpdir(),"psyche-real-voice-"));
 const output=resolve(process.env.PSYCHE_VOICE_ARTIFACTS||join(state,"artifacts"));
 const modelRoot=resolve(process.env.PSYCHE_VOICE_MODEL_ROOT);
 const port=8791,host=new URL(origin).hostname;
 await mkdir(output,{recursive:true});
 const events=[],runs=[],errors=[];
 let agent,worker,browser,page,workerLog="",agentLog="",tail="";
 const request=(path,{method="GET",headers={}}={})=>new Promise((resolve,reject)=>{
  const req=https.request({hostname:"127.0.0.1",port,path,method,headers:{Host:host,...headers},
     rejectUnauthorized:false,timeout:5000},res=>{
   const chunks=[];res.on("data",b=>chunks.push(b));res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString()}));
  });req.on("error",reject);req.on("timeout",()=>req.destroy(Error("timeout")));req.end();
 });
 const count=kind=>events.filter(e=>e.event===kind).length;
 const check=()=>{assert.equal(agent?.exitCode,null,"Companion exited: "+agentLog);assert.equal(count("voice_failure"),0,JSON.stringify(events.filter(e=>e.event==="voice_failure")));};
 try{
  const args=["dev","runtime-fixture.mjs","--local","--ip","127.0.0.1","--port",String(port),"--local-protocol","https","--local-upstream",host,"--persist-to",state];
  for(const [key,value] of Object.entries(fixtureEnv))args.push("--var",key+":"+value);
  worker=spawn("./node_modules/.bin/wrangler",args,{env:{...process.env,WRANGLER_SEND_METRICS:"false"},stdio:["ignore","pipe","pipe"]});
  for(const stream of [worker.stdout,worker.stderr])stream.on("data",b=>{workerLog=(workerLog+b).slice(-6000)});
  await until(async()=>{try{return (await request("/")).status===200}catch{return false}},45000,"Local Worker failed to start");
  const login=await request("/auth/login",{method:"POST",headers:{Origin:origin}});
  assert.equal(login.status,303);
  const binding=login.headers["set-cookie"][0].split(";")[0];
  const callback=await request("/auth/callback?code=synthetic_code&state="+new URL(login.headers.location).searchParams.get("state"),{headers:{Cookie:binding}});
  assert.equal(callback.status,303);
  assert.equal(callback.headers.location,"/");
  const cookie=callback.headers["set-cookie"].find(x=>x.startsWith(authCookie+"=")).split(";")[0].split("=")[1];
  agent=spawn(process.env.PSYCHE_FIXTURE_PYTHON,["voice-e2e.py",String(port),modelRoot],{env:{...process.env,HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",HF_HUB_DISABLE_TELEMETRY:"1"},stdio:["ignore","pipe","pipe"]});
  agent.stdout.on("data",chunk=>{tail+=chunk.toString();let i;while((i=tail.indexOf("\n"))>=0){const line=tail.slice(0,i);tail=tail.slice(i+1);try{const e=JSON.parse(line);events.push(e)}catch{}}});
  agent.stderr.on("data",b=>{agentLog=(agentLog+b).slice(-4000)});
  await until(()=>{check();return count("models_ready")>=1},120000,"Local model preload timed out");
  browser=await chromium.launch({executablePath:process.env.CHROME_PATH||"/usr/bin/google-chrome",args:[
   "--no-sandbox","--no-proxy-server","--host-resolver-rules=MAP "+host+" 127.0.0.1:"+port,
   "--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream",
   "--use-file-for-fake-audio-capture="+join(modelRoot,"microphone.wav"),
   "--autoplay-policy=no-user-gesture-required"
  ]});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1365,height:900}});
  await context.addCookies([{name:authCookie,value:cookie,url:origin,secure:true,httpOnly:true,sameSite:"Lax"}]);
  await context.route("**/*",route=>route.request().url().startsWith(origin+"/")?route.continue():route.abort());
  page=await context.newPage();
  page.on("pageerror",e=>errors.push(String(e)));
  await page.goto(origin+"/",{timeout:30000});
  await page.locator("#pair-open").waitFor({state:"visible"});
  await until(()=>page.locator("#pair-open").isEnabled(),30000,"Bridge not online");
  await page.locator("#pair-key").fill(Buffer.from(Array.from({length:32},(_,i)=>i)).toString("base64url"));
  await page.locator("#pair-open").click();
  await page.locator("#remote-workspace").waitFor({state:"visible",timeout:30000});
  await page.locator('[data-work-view="voice"]').click();
  await page.locator("#voice-consent").check();
  for(const [name,target] of [["desktop",3],["mobile-width-restart",2]]){
   if(name!=="desktop")await page.setViewportSize({width:390,height:844});
   const before=count("turn_completed"),recognitions=count("recognition"),started=Date.now();
   await page.locator("#voice-start").click();
   await until(async()=>{check();const s=await page.locator("#voice-orb").getAttribute("data-state");assert.notEqual(s,"error",await page.locator("#voice-state").textContent());return s==="listening"||s==="capturing"},45000,"Voice failed to reach listening");
   const readyMs=Date.now()-started;
   await until(async()=>{check();assert.notEqual(await page.locator("#voice-orb").getAttribute("data-state"),"error",await page.locator("#voice-state").textContent());return count("turn_completed")>=before+target},110000,"Consecutive real voice turns did not complete");
   const observed=events.filter(e=>e.event==="recognition").slice(recognitions);
   assert.ok(observed.filter(e=>e.matched===true).length>=target,"Generated speech recognition did not match target words");
   assert.ok(events.some(e=>e.event==="synthesis"&&e.samples>24000),"No actual synthesized audio");
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Voice layout overflow");
   runs.push({name,ready_ms:readyMs,completed_turns:count("turn_completed")-before,matched_recognitions:observed.filter(e=>e.matched).length});
   await page.screenshot({path:join(output,"real-voice-"+name+".png"),fullPage:true});
   await page.locator("#voice-stop").click();
   await until(()=>page.locator("#voice-start").isEnabled(),10000,"Voice did not stop");
   await pause(2500);
  }
  assert.deepEqual(errors,[]);
  assert.equal(count("voice_failure"),0);
  await context.close();
 }catch(e){
  if(page)await page.screenshot({path:join(output,"real-voice-failure.png"),fullPage:true}).catch(()=>{});
  console.error("Fixture failure:",e.message,"Worker:",workerLog,"Agent:",agentLog);
  throw e;
 }finally{
  await writeFile(join(output,"real-voice-results.json"),JSON.stringify({runs,events,page_errors:errors},null,2));
  await browser?.close();
  await terminate(agent);await terminate(worker);
  await rm(state,{recursive:true,force:true});
 }
});
