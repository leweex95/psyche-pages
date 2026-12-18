// Real browser + actual workerd/SQLite relay + actual companion speech models.
import test from "node:test";
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import https from "node:https";
import {mkdtemp,mkdir,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {performance} from "node:perf_hooks";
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
 if(process.platform==="win32"){
  if(proc.pid)spawnSync("taskkill.exe",["/PID",String(proc.pid),"/T","/F"],{stdio:"ignore",timeout:10000});
 }else proc.kill("SIGTERM");
 await Promise.race([new Promise(r=>proc.once("exit",r)),pause(3000)]);
 if(proc.exitCode===null)proc.kill("SIGKILL");
}
const mode=process.env.PSYCHE_E2E_MODE||"full";
assert.ok(["full","workspace-only"].includes(mode),"Unknown acceptance mode");
const workspaceOnly=mode==="workspace-only";
test(workspaceOnly?"isolated real workspace without speech or live providers":"real speech through browser, Worker and backend: multiple turns and restart",{timeout:780000},async()=>{
 const state=await mkdtemp(join(tmpdir(),"psyche-real-voice-"));
 const output=resolve(process.env.PSYCHE_VOICE_ARTIFACTS||join(state,"artifacts"));
 const modelRoot=workspaceOnly?join(state,"workspace-data"):resolve(process.env.PSYCHE_VOICE_MODEL_ROOT);
 if(workspaceOnly)await mkdir(modelRoot);
 const port=8791,host=new URL(origin).hostname;
 await mkdir(output,{recursive:true});
 const events=[],runs=[],errors=[],socketEvents=[];
 const clock=performance.now();
 const now=()=>Math.round(performance.now()-clock);
 const limits={preload_ms:120000,warm_ready_ms:20000,recognition_to_completion_ms:30000};
 let preloadMs=null,passed=false;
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
  worker=spawn(process.execPath,[resolve("node_modules/wrangler/bin/wrangler.js"),...args],{env:{...process.env,WRANGLER_SEND_METRICS:"false"},stdio:["ignore","pipe","pipe"]});
  worker.on("error",e=>{workerLog+=String(e)});
  for(const stream of [worker.stdout,worker.stderr])stream.on("data",b=>{workerLog=(workerLog+b).slice(-6000)});
  await until(async()=>{try{return (await request("/")).status===200}catch{return false}},45000,"Local Worker failed to start");
  const login=await request("/auth/login",{method:"POST",headers:{Origin:origin}});
  assert.equal(login.status,303);
  const binding=login.headers["set-cookie"][0].split(";")[0];
  const callback=await request("/auth/callback?code=synthetic_code&state="+new URL(login.headers.location).searchParams.get("state"),{headers:{Cookie:binding}});
  assert.equal(callback.status,303);
  assert.equal(callback.headers.location,"/");
  const cookie=callback.headers["set-cookie"].find(x=>x.startsWith(authCookie+"=")).split(";")[0].split("=")[1];
  const preloadStarted=now();
  agent=spawn(process.env.PSYCHE_FIXTURE_PYTHON,["voice-e2e.py",String(port),modelRoot,...(workspaceOnly?["workspace-only"]:[])],{env:{...process.env,HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",HF_HUB_DISABLE_TELEMETRY:"1"},stdio:["ignore","pipe","pipe"]});
  agent.stdout.on("data",chunk=>{tail+=chunk.toString();let i;while((i=tail.indexOf("\n"))>=0){const line=tail.slice(0,i);tail=tail.slice(i+1);try{const e=JSON.parse(line);events.push({...e,at_ms:now()})}catch{}}});
  agent.on("error",e=>{agentLog+=String(e)});
  agent.stderr.on("data",b=>{agentLog=(agentLog+b).slice(-4000)});
  if(workspaceOnly){
   await until(()=>{check();return count("workspace_ready")===1},30000,"Isolated workspace bridge failed to initialize");
  }else{
   await until(()=>{check();return count("models_ready")>=1},120000,"Local model preload timed out");
   preloadMs=now()-preloadStarted;
   assert.ok(preloadMs<=limits.preload_ms,"Model preload exceeded limit");
  }
  const chrome=process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:process.platform==="win32"?{channel:"chrome"}:{executablePath:"/usr/bin/google-chrome"};
  browser=await chromium.launch({...chrome,args:[
   "--no-sandbox","--no-proxy-server","--host-resolver-rules=MAP "+host+" 127.0.0.1:"+port,
   ...(workspaceOnly?[]:["--use-fake-device-for-media-stream","--use-fake-ui-for-media-stream",
   "--use-file-for-fake-audio-capture="+join(modelRoot,"microphone.wav"),
   "--autoplay-policy=no-user-gesture-required"])
  ]});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1365,height:900}});
  await context.addCookies([{name:authCookie,value:cookie,url:origin,secure:true,httpOnly:true,sameSite:"Lax"}]);
  await context.route("**/*",route=>route.request().url().startsWith(origin+"/")?route.continue():route.abort());
  page=await context.newPage();
  page.on("pageerror",e=>errors.push(String(e)));
  // Observe every real native voice socket from the first session onward.
  // Never proxy traffic, record URLs, payloads, tokens or arbitrary reasons.
  // Close evidence is diagnostic only: unexpected closure still fails CI.
  if(!workspaceOnly){
   await page.exposeFunction("__recordVoiceTransport",value=>{
    if(socketEvents.length>=256)return;
    const {event,index,code,clean}=value;
    if(!["open","close","error"].includes(event)||!Number.isSafeInteger(index)||index<0)return;
    socketEvents.push({event:"browser_socket_"+event,index,at_ms:now(),
     ...(event==="close"?{code:Number.isInteger(code)&&code>=1000&&code<=4999?code:null,clean:clean===true}:{})});
   });
   await page.addInitScript(()=>{
    const NativeSocket=window.WebSocket;
    window.__voiceTestSockets=[];
    window.WebSocket=new Proxy(NativeSocket,{
     construct(target,args,newTarget){
      const socket=Reflect.construct(target,args,newTarget);
      if(new URL(socket.url).pathname.startsWith("/api/voice/")){
       const index=window.__voiceTestSockets.push(socket)-1;
       for(const event of ["open","error","close"])socket.addEventListener(event,e=>{
        void window.__recordVoiceTransport({event,index,code:event==="close"?e.code:null,clean:event==="close"?e.wasClean:null}).catch(()=>{});
       });
      }
      return socket;
     }
    });
   });
  }
  await page.goto(origin+"/",{timeout:30000});
  await page.locator("#pair-open").waitFor({state:"visible"});
  await until(()=>page.locator("#pair-open").isEnabled(),30000,"Bridge not online");
  await page.locator("#pair-key").fill(Buffer.from(Array.from({length:32},(_,i)=>i)).toString("base64url"));
  await page.locator("#pair-open").click();
  await page.locator("#remote-workspace").waitFor({state:"visible",timeout:30000});
  assert.ok(await page.locator("#view-voice").isVisible(),"Workspace should open directly in voice");
  assert.equal(await page.locator("#voice-mode").inputValue(),"test");
  await page.locator("#models-prepare").click();
  await page.waitForFunction(()=>document.querySelector("#models-status").textContent.includes("loaded and verified"));
  const configureFixtureProvider=async()=>{
  await page.locator("#voice-setup").click();
  assert.ok(await page.locator("#view-settings").isVisible());
  page.once("dialog",dialog=>dialog.accept());
  assert.ok(await page.locator("#probe").isDisabled(),"Paid validation must require budget");
  await page.locator("#pilot-limit").fill("0.005");
  await page.locator("#pilot-save").click();
  await page.waitForFunction(()=>document.querySelector("#pilot-status").textContent.includes("Limit $0.005000"));
  assert.ok(await page.locator("#probe").isDisabled(),"Insufficient validation quote must block paid probe");
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#pilot-limit").fill("0.05");
  await page.locator("#pilot-save").click();
  await page.waitForFunction(()=>document.querySelector("#pilot-status").textContent.includes("Limit $0.050000"));
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#probe").click();
  await page.waitForFunction(()=>document.querySelector("#probe-status").textContent.startsWith("Validated"),{},{timeout:20000});
  await page.screenshot({path:join(output,"real-workspace-settings.png"),fullPage:true});
  };
  if(!workspaceOnly){
  await page.locator("#voice-consent").check();
  for(const [name,target] of [["desktop",3],["mobile-width-restart",2]]){
   if(name!=="desktop")await page.setViewportSize({width:390,height:844});
   const before=count("turn_completed"),eventStart=events.length,started=now();
   await page.locator("#voice-start").click();
   await until(async()=>{check();const s=await page.locator("#voice-orb").getAttribute("data-state");assert.notEqual(s,"error",await page.locator("#voice-state").textContent());return s==="listening"||s==="capturing"},45000,"Voice failed to reach listening");
   const readyMs=now()-started;
   assert.ok(readyMs<=limits.warm_ready_ms,`Warm voice start took ${readyMs} ms`);
   await until(async()=>{check();assert.notEqual(await page.locator("#voice-orb").getAttribute("data-state"),"error",await page.locator("#voice-state").textContent());return count("turn_completed")>=before+target},110000,"Consecutive real voice turns did not complete");
   const observed=events.slice(eventStart);
   const turns=[];
   let recognition=null,synthesis=null;
   for(const e of observed){
    if(e.event==="recognition")recognition=e;
    if(e.event==="synthesis")synthesis=e;
    if(e.event==="turn_completed"){
     assert.ok(recognition?.matched,"Completed turn has no matching recognition");
     assert.ok(synthesis?.samples>24000,"Completed turn has no substantial synthesized audio");
     const responseMs=e.at_ms-recognition.at_ms;
     assert.ok(responseMs>=0&&responseMs<=limits.recognition_to_completion_ms,`Recognition to completion took ${responseMs} ms`);
     turns.push({recognition_ms:recognition.elapsed_ms,recognition_to_completion_ms:responseMs,synthesis_samples:synthesis.samples});
     recognition=null;synthesis=null;
    }
   }
   assert.ok(turns.length>=target,"Insufficient independently verified turns");
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Voice layout overflow");
   runs.push({name,ready_ms:readyMs,completed_turns:count("turn_completed")-before,matched_recognitions:observed.filter(e=>e.event==="recognition"&&e.matched).length,turns});
   await page.screenshot({path:join(output,"real-voice-"+name+".png"),fullPage:true});
   await page.locator("#voice-stop").click();
   await until(()=>page.locator("#voice-start").isEnabled(),10000,"Voice did not stop");
   await pause(2500);
  }
  assert.equal(count("voice_failure"),0);
  // The native sockets are already tracked from page initialization.
  // Close the socket directly to exercise the real application's onclose path.
  const socketCount=()=>page.evaluate(()=>window.__voiceTestSockets.length);
  const startListening=async()=>{
   const before=await socketCount(),started=now();
   await page.locator("#voice-start").click();
   await until(async()=>{
    assert.equal(agent?.exitCode,null,"Companion exited");
    const s=await page.locator("#voice-orb").getAttribute("data-state");
    assert.notEqual(s,"error",await page.locator("#voice-state").textContent());
    return (await socketCount())>before&&(s==="listening"||s==="capturing");
   },45000,"Voice failed to reach listening with fresh native socket");
   return now()-started;
  };
  await startListening();
  const firstSocket=await page.evaluate(()=>window.__voiceTestSockets.at(-1).url);
  const faultAt=now();
  await page.evaluate(()=>window.__voiceTestSockets.at(-1).close(4001,"CI transport fault"));
  await until(async()=>await page.locator("#voice-orb").getAttribute("data-state")==="error"
   &&await page.locator("#voice-start").isEnabled(),10000,"Disconnect did not release browser voice");
  const faultMs=now()-faultAt;
  const failureMessage=await page.locator("#voice-state").textContent();
  assert.match(failureMessage,/socket_closed|socket_error|browser_send_backlog/);
  await page.screenshot({path:join(output,"real-voice-disconnect.png"),fullPage:true});
  await pause(2500);
  const failuresBeforeRecovery=count("voice_failure"),recoveryStart=events.length,beforeRecovery=count("turn_completed");
  const recoveryMs=await startListening();
  assert.notEqual(await page.evaluate(()=>window.__voiceTestSockets.at(-1).url),firstSocket,"Recovery did not create a fresh voice connection");
  assert.ok(recoveryMs<=limits.warm_ready_ms,"Recovery exceeded warm start limit");
  await until(async()=>{
   assert.equal(count("voice_failure"),failuresBeforeRecovery,"Unexpected failure after recovery");
   assert.notEqual(await page.locator("#voice-orb").getAttribute("data-state"),"error");
   return count("turn_completed")>beforeRecovery;
  },60000,"No completed voice turn after disconnect");
  const recovered=events.slice(recoveryStart);
  assert.ok(recovered.some(e=>e.event==="recognition"&&e.matched===true),"No matched recognition after recovery");
  assert.ok(recovered.some(e=>e.event==="synthesis"&&e.samples>24000),"No synthesized audio after recovery");
  runs.push({name:"disconnect-recovery",fault_detection_ms:faultMs,ready_ms:recoveryMs,completed_turns:count("turn_completed")-beforeRecovery});
  await page.screenshot({path:join(output,"real-voice-recovered.png"),fullPage:true});
  await page.locator("#voice-stop").click();
  await until(()=>page.locator("#voice-start").isEnabled(),10000,"Recovered voice did not stop");
  await pause(2500);
  // Controlled MediaStream for the interruption scenario only. Keep the
  // production worklet, encrypted transport, native VAD/STT/TTS and player.
  // Trigger speech while the actual reply is playing, not on a fixed timer.
  const phrase=(await readFile(join(modelRoot,"phrase.wav"))).toString("base64");
  await page.evaluate(encoded=>{
   const media=navigator.mediaDevices,original=media.getUserMedia;
   let context=null,buffer=null,destination=null;
   media.getUserMedia=async()=>{
    context=new AudioContext();
    await context.resume();
    const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0));
    buffer=await context.decodeAudioData(bytes.buffer);
    destination=context.createMediaStreamDestination();
    return destination.stream;
   };
   window.__voiceTestInput={
    play(){
     if(!context||!buffer||!destination)throw Error("Controlled microphone not ready");
     const source=context.createBufferSource();
     source.buffer=buffer;source.connect(destination);source.start();
    },
    async dispose(){
     media.getUserMedia=original;
     destination?.stream.getTracks().forEach(track=>track.stop());
     await context?.close();
    }
   };
  },phrase);
  const bargeStart=events.length,interruptions=count("playback_interrupted"),completedBeforeBarge=count("turn_completed"),failuresBeforeBarge=count("voice_failure");
  try{
   await startListening();
   await pause(500);
   await page.evaluate(()=>window.__voiceTestInput.play());
   const assertHealthy=async()=>{
    assert.equal(count("voice_failure"),failuresBeforeBarge,"Unexpected failure in interruption scenario");
    assert.notEqual(await page.locator("#voice-orb").getAttribute("data-state"),"error");
   };
   await until(async()=>{
    await assertHealthy();
    return await page.locator("#voice-orb").getAttribute("data-state")==="speaking";
   },35000,"Initial spoken response never started");
   assert.equal(count("turn_completed"),completedBeforeBarge,"Reply completed before interruption");
   const interruptedAt=now();
   await page.evaluate(()=>window.__voiceTestInput.play());
   await until(async()=>{
    await assertHealthy();
    return count("playback_interrupted")>interruptions;
   },5000,"Speech during playback did not interrupt the reply");
   const interruptMs=now()-interruptedAt;
   await until(async()=>{
    await assertHealthy();
    return count("turn_completed")>completedBeforeBarge;
   },45000,"Follow-up turn after interruption did not complete");
   const bargeEvents=events.slice(bargeStart);
   assert.ok(bargeEvents.filter(e=>e.event==="recognition"&&e.matched===true).length>=2,"Both utterances must be recognized");
   assert.ok(bargeEvents.some(e=>e.event==="synthesis"&&e.samples>24000),"No synthesized response after interruption");
   runs.push({name:"speech-interruption",interruption_ms:interruptMs,completed_turns:count("turn_completed")-completedBeforeBarge});
   await page.screenshot({path:join(output,"real-voice-interruption.png"),fullPage:true});
   await page.locator("#voice-stop").click();
   await until(()=>page.locator("#voice-start").isEnabled(),10000,"Interrupted session did not stop");
  }finally{
   await page.evaluate(()=>window.__voiceTestInput.dispose()).catch(()=>{});
  }
  assert.equal(count("fixture_generation"),0,"Diagnostic invoked conversation provider");
  assert.equal(count("fixture_persistence"),0,"Diagnostic accessed conversation storage");
  await pause(2500);
  await configureFixtureProvider();
  await page.locator('[data-work-view="voice"]').click();
  await page.locator("#voice-mode").selectOption("conversation");
  await page.locator("#voice-method").selectOption("supportive");
  assert.ok(await page.locator("#voice-start").isDisabled());
  await page.locator("#voice-consent").check();
  assert.ok(await page.locator("#voice-start").isEnabled());
  const conversationStart=events.length,conversationTurns=count("turn_completed"),conversationFailures=count("voice_failure");
  const conversationReady=await startListening();
  await until(async()=>{
   assert.equal(count("voice_failure"),conversationFailures,"Conversation failed");
   assert.notEqual(await page.locator("#voice-orb").getAttribute("data-state"),"error");
   return count("turn_completed")>=conversationTurns+3;
  },100000,"Three full chatbot turns did not complete");
  const conversationEvents=events.slice(conversationStart);
  assert.ok(conversationEvents.filter(e=>e.event==="fixture_generation").length>=3,"Conversation did not invoke the configured fixture provider");
  assert.ok(conversationEvents.filter(e=>e.event==="fixture_safety").length>=3,"Conversation did not invoke safety assessment");
  assert.ok(conversationEvents.filter(e=>e.event==="recognition"&&e.matched===true).length>=3,"Conversation did not recognize three utterances");
  assert.ok(await page.locator("#voice-transcript").getByText(/red kite/i).count()>=3,"Real transcript/response not rendered");
  await page.screenshot({path:join(output,"real-voice-conversation.png"),fullPage:true});
  await page.locator("#voice-stop").click();
  await until(()=>count("fixture_persistence")>=1,15000,"Conversation did not close its persistent session");
  const persistence=events.filter(e=>e.event==="fixture_persistence").at(-1);
  assert.ok(persistence.delivered_users>=3&&persistence.delivered_assistants>=3,"Delivered conversation not persisted");
  runs.push({name:"full-conversation-offline-provider",ready_ms:conversationReady,completed_turns:count("turn_completed")-conversationTurns,persistence});
  }else{
   await configureFixtureProvider();
  }
  // Continue in the actual workerd/SQLite/Python stack, never FakeDB.
  // Synthetic provider outputs exercise real dispatch, orchestration, source
  // validation, durable extraction, proposals, review and persistence.
  await page.setViewportSize({width:1365,height:900});
  const nav=async name=>{await page.locator('[data-work-view="'+name+'"]').click();await page.locator("#view-"+name).waitFor({state:"visible"});};
  const idle=()=>page.waitForFunction(()=>document.querySelector("#remote-workspace").dataset.busy!=="true",{},{timeout:30000});
  const action=async id=>{await page.locator(id).click();await idle();assert.ok(!(await page.locator("#work-message").getAttribute("class")||"").split(" ").includes("error"),await page.locator("#work-message").textContent());};
  const beforeText=count("fixture_generation");
  await pause(2500); // allow backend voice teardown before the first text mutation
  await nav("conversation");
  await page.locator("#method").selectOption("supportive");
  await page.locator("#message").fill("Synthetic first text turn about a drawing.");
  assert.ok(await page.locator("#send").isDisabled(),"Text requires provider consent");
  await page.locator("#conversation-consent").check();
  await action("#send");
  await page.locator("#conversation-transcript").getByText("Synthetic first text turn about a drawing.",{exact:true}).waitFor();
  await page.locator("#conversation-transcript").getByText(/red kite/i).first().waitFor();
  await nav("history");
  await idle();
  await page.locator("#session-list .memory-card").filter({has:page.locator("h3",{hasText:/ · text$/})}).filter({has:page.locator("p",{hasText:/ · active$/})}).getByRole("button",{name:"Inspect"}).first().click();
  await idle();
  await page.locator("#history-transcript").getByText("Synthetic first text turn about a drawing.",{exact:true}).waitFor();
  await action("#history-resume");
  await page.locator("#conversation-consent").check();
  await page.locator("#message").fill("Synthetic second text turn after resuming.");
  await action("#send");
  await page.locator("#conversation-transcript").getByText("Synthetic second text turn after resuming.",{exact:true}).waitFor();
  assert.ok(await page.locator("#conversation-transcript").getByText("Synthetic first text turn about a drawing.",{exact:true}).isVisible());
  assert.equal(count("fixture_generation")-beforeText,2,"Exactly two text generation requests expected");
  await page.screenshot({path:join(output,"real-workspace-text.png"),fullPage:true});
  await action("#end-session");
  await page.setViewportSize({width:390,height:844});
  await nav("essay");
  const quotes=["I enjoy sketching landscapes after work.","Drawing landscapes helps me relax after work."];
  await page.locator("#essay-file").setInputFiles({name:"synthetic.txt",mimeType:"text/plain",buffer:Buffer.from(quotes.join(" "))});
  await page.waitForFunction(expected=>document.querySelector("#essay-text").value===expected,quotes.join(" "));
  await action("#essay-import");
  assert.match(await page.locator("#essay-result").textContent(),/pending review/);
  const documentId=await page.locator("#document-select").inputValue();
  assert.ok(documentId,"Imported source not selected");
  await action("#document-view");
  assert.equal(await page.locator("#document-content").textContent(),quotes.join(" "));
  assert.ok(await page.locator("#extract").isDisabled(),"Semantic extraction requires consent");
  await page.locator("#extract-consent").check();
  await action("#extract");
  assert.match(await page.locator("#extraction-result").textContent(),/completed/);
  assert.ok(count("fixture_extraction")>=1,"Production durable extractor did not call fixture model");
  await action("#extraction-status");
  assert.match(await page.locator("#extraction-result").textContent(),/completed/);
  await page.screenshot({path:join(output,"real-workspace-extraction.png"),fullPage:true});
  await nav("memory");await idle();
  const cards=page.locator("#memory-list .memory-card");
  const findMemory=q=>cards.filter({has:page.getByText(q,{exact:true})}).first();
  for(const q of quotes){
   const card=findMemory(q);
   await card.waitFor();
   await card.locator("summary").click();
   await card.getByText(/imported_document:/).first().waitFor();
   await card.getByRole("button",{name:"View evidence",exact:true}).first().click();
   await idle();
   await card.locator(".source-excerpt").first().waitFor({state:"visible"});
   assert.ok((await card.locator(".source-excerpt").first().textContent()).includes(q),"Inspected evidence does not contain the exact source quote");
   assert.ok((await card.locator("details").textContent()).includes(q),"Evidence does not contain the source quote");
   if(await card.getByRole("button",{name:"Approve",exact:true}).count()){
    await card.getByRole("button",{name:"Approve",exact:true}).click();
    await idle();
   }
   assert.match(await findMemory(q).locator(".tag").textContent(),/approved/);
  }
  await page.locator("#memory-filter").selectOption("approved");
  await page.locator("#memory-search").fill("sketching");
  assert.ok(await findMemory(quotes[0]).isVisible());
  await page.locator("#memory-search").fill("");
  await page.locator("#memory-filter").selectOption("");
  await page.screenshot({path:join(output,"real-workspace-memory.png"),fullPage:true});
  // Real isolated database + production context assembler + observed offline
  // provider input. Only boolean evidence is emitted; no prompt contents.
  await nav("conversation");await idle();
  await action("#new-session");
  await page.locator("#conversation-consent").check();
  assert.ok(!await page.locator("#conversation-stored-context").isChecked());
  const consentStart=events.length;
  await page.locator("#message").fill("What about sketching landscapes?");
  await action("#send");
  let generation=events.slice(consentStart).filter(e=>e.event==="fixture_generation");
  assert.equal(generation.length,1);
  assert.equal(generation[0].stored_context,false,"Opted-out turn included stored context");
  await page.locator("#conversation-stored-context").check();
  await page.locator("#message").fill("Tell me about sketching landscapes.");
  await action("#send");
  generation=events.slice(consentStart).filter(e=>e.event==="fixture_generation");
  assert.equal(generation.length,2);
  assert.equal(generation[1].approved_quote,true,"Opted-in turn did not include retrieved approved evidence");
  assert.equal(generation[1].source_quote_present,true,"Positive control: fixture source must reach provider input before deletion");
  await page.screenshot({path:join(output,"real-workspace-stored-context.png"),fullPage:true});
  await action("#end-session");
  runs.push({name:"stored-context-consent",opt_out_no_stored_context:true,opt_in_approved_evidence:true});
  await nav("essay");await idle();
  await page.locator("#document-select").selectOption(documentId);
  await page.locator("#extract-consent").check();
  await action("#connections");
  assert.match(await page.locator("#extraction-result").textContent(),/completed/);
  assert.ok(count("fixture_consolidation")>=1,"Production consolidator did not call fixture model");
  await nav("graph");await idle();
  await page.locator("#knowledge-graph circle").first().waitFor();
  const proposal=page.locator("#proposals .memory-card").filter({hasText:"Synthetic shared drawing theme."}).first();
  await proposal.getByRole("button",{name:"Accept connection"}).waitFor();
  page.once("dialog",d=>d.accept());
  await proposal.getByRole("button",{name:"Accept connection"}).click();
  await idle();
  await page.locator("#relationships .memory-card").filter({hasText:"accepted"}).first().waitFor();
  assert.ok(await page.locator("#knowledge-graph line").count()>0,"Accepted relationship has no graph edge");
  await page.screenshot({path:join(output,"real-workspace-graph.png"),fullPage:true});
  await nav("memory");await idle();
  const corrected="I enjoy sketching landscapes on weekends.";
  page.once("dialog",d=>d.accept(corrected));
  await findMemory(quotes[0]).getByRole("button",{name:"Correct",exact:true}).click();
  await idle();
  await findMemory(corrected).waitFor();
  const matching=cards.filter({has:page.getByText(quotes[1],{exact:true})});
  const matchingIds=await matching.evaluateAll(nodes=>nodes.map(n=>n.dataset.memoryId));
  assert.ok(matchingIds.length>=1&&matchingIds.every(Boolean),"Expected identifiable memory records");
  assert.equal(new Set(matchingIds).size,matchingIds.length,"Rendered memory record IDs must be unique");
  for(const id of matchingIds){
   const record=cards.filter({has:page.locator("p")}).and(page.locator("[data-memory-id="+JSON.stringify(id)+"]"));
   await record.waitFor();
   page.once("dialog",d=>d.accept());
   await record.getByRole("button",{name:"Forget",exact:true}).click();
   await idle();
   assert.ok(!(await page.locator("#work-message").getAttribute("class")||"").split(" ").includes("error"),await page.locator("#work-message").textContent());
   assert.equal(await record.count(),0,"Forgotten record ID still appears as active");
  }
  assert.equal(await matching.count(),0,"Explicitly forgotten records still appear as active");
  await nav("essay");await idle();
  await page.locator("#document-select").selectOption(documentId);
  page.once("dialog",d=>d.accept());
  await action("#document-delete");
  assert.equal(await page.locator("#document-select option").count(),1,"Deleted source remains selectable");
  await nav("memory");await idle();
  assert.equal(await findMemory(quotes[0]).count(),0,"Deleted source memory remains active");
  // User corrections may retain independent provenance; do not assume source deletion removes them.
  // Verify original deleted source quotes are absent from actual provider input
  // in a fresh opted-in session, not merely absent from the memory list.
  await nav("conversation");await idle();
  await action("#new-session");
  await page.locator("#conversation-consent").check();
  await page.locator("#conversation-stored-context").check();
  const afterDeletion=events.length;
  await page.locator("#message").fill("Tell me about sketching landscapes and relaxing after work.");
  await action("#send");
  const deletionGeneration=events.slice(afterDeletion).filter(e=>e.event==="fixture_generation");
  assert.equal(deletionGeneration.length,1,"Expected one generation after deletion");
  assert.equal(deletionGeneration[0].source_quote_present,false,"Deleted source quote reached the provider in a new session");
  await page.screenshot({path:join(output,"real-workspace-deletion-context.png"),fullPage:true});
  await action("#end-session");
  runs.push({name:"deleted-source-context",positive_control:true,deleted_source_absent:true});
  await page.setViewportSize({width:390,height:844});
  await pause(2500);
  await page.locator('[data-work-view="timeline"]').click();
  await page.locator("#timeline-items").getByText("I enjoy drawing landscapes.",{exact:true}).waitFor({timeout:30000});
  assert.equal(await page.locator("#timeline-items .memory-card").count(),2);
  assert.match(await page.locator("#timeline-themes").textContent(),/2 distinct session\(s\) · 2 recorded item\(s\)/);
  assert.ok(await page.locator("#timeline-prev").isDisabled());
  assert.ok(await page.locator("#timeline-next").isDisabled());
  const card=page.locator("#timeline-items .memory-card").filter({hasText:"I enjoy drawing landscapes."});
  await card.locator("summary").click();
  await action('#timeline-items .memory-card:has-text("I enjoy drawing landscapes.") button:has-text("Inspect source")');
  await card.locator(".timeline-source").waitFor({state:"visible"});
  assert.equal(await card.locator(".timeline-source").textContent(),"I enjoy drawing landscapes.");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"Timeline overflows mobile layout");
  await page.screenshot({path:join(output,"real-timeline-mobile.png"),fullPage:true});
  await page.setViewportSize({width:1365,height:900});
  await page.screenshot({path:join(output,"real-timeline-desktop.png"),fullPage:true});
  await action("#work-lock");
  assert.equal(await page.locator("#timeline-items").textContent(),"");
  assert.equal(await page.locator("#timeline-themes").textContent(),"");
  runs.push({name:"recorded-timeline",items:2,distinct_sessions:2,source_inspected:true});
  assert.ok(await page.locator("#remote-workspace").isHidden());
  assert.equal(await page.locator("#conversation-transcript").textContent(),"");
  assert.equal(await page.locator("#pair-key").inputValue(),"");
  assert.ok(await page.evaluate(()=>localStorage.length===0&&sessionStorage.length===0));
  runs.push({name:"full-workspace-offline-provider",text_turns:2,extraction_calls:count("fixture_extraction"),consolidation_calls:count("fixture_consolidation")});
  if(workspaceOnly){
   assert.equal(count("models_ready"),0,"Workspace-only mode unexpectedly loaded speech models");
   for(const kind of ["recognition","synthesis","turn_completed","fixture_persistence"])assert.equal(count(kind),0,"Unexpected voice event: "+kind);
  }
  assert.deepEqual(errors,[]);
  let transport=null;
  if(!workspaceOnly){
   // The full suite creates exactly six sockets: desktop, narrow restart,
   // deliberate disconnect, fresh recovery, interruption and conversation.
   // Require complete evidence, never turn a reconnect/retry into a pass.
   await until(()=>socketEvents.filter(e=>e.event==="browser_socket_close").length>=6,5000,"Missing native socket close evidence");
   const opens=socketEvents.filter(e=>e.event==="browser_socket_open");
   const closes=socketEvents.filter(e=>e.event==="browser_socket_close");
   const faults=socketEvents.filter(e=>e.event==="browser_socket_error");
   assert.deepEqual(opens.map(e=>e.index).sort((a,b)=>a-b),[0,1,2,3,4,5],"Unexpected native socket openings");
   assert.deepEqual(closes.map(e=>e.index).sort((a,b)=>a-b),[0,1,2,3,4,5],"Missing or unexpected native socket closures");
   assert.equal(faults.length,0,"Unexpected browser transport error event");
   transport={opened:opens.length,closed:closes.length,browser_error_events:faults.length,
    clean_closes:closes.filter(e=>e.clean).length,close_codes:closes.map(e=>e.code),
    backend_close_events:events.filter(e=>e.event==="backend_socket_closed").length};
  }
  console.log("Isolated acceptance metrics:",JSON.stringify({mode,platform:process.platform,preload_ms:preloadMs,runs,transport}));
  await context.close();
  passed=true;
 }catch(e){
  if(page)await page.screenshot({path:join(output,workspaceOnly?"real-workspace-failure.png":"real-voice-failure.png"),fullPage:true}).catch(()=>{});
  console.error("Fixture failure:",e.message,"Voice transport:",JSON.stringify({browser:socketEvents,backend:events.filter(e=>e.event==="backend_socket_closed")}),"Worker:",workerLog,"Agent:",agentLog);
  throw e;
 }finally{
  await writeFile(join(output,workspaceOnly?"real-workspace-results.json":"real-voice-results.json"),JSON.stringify({mode,passed,provider:"synthetic-offline",platform:process.platform,limits,preload_ms:preloadMs,runs,events,browser_socket_events:socketEvents,page_errors:errors},null,2));
  await browser?.close();
  await terminate(agent);await terminate(worker);
  await rm(state,{recursive:true,force:true});
 }
});
