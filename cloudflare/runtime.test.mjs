// Real local workerd/SQLite test via the supported Wrangler dev command.
// All bindings are synthetic. TLS verification is bypassed ONLY for this
// ephemeral loopback test server's self-signed certificate.
import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import https from "node:https";
import WebSocket from "ws";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fixtureEnv,origin} from "./fixture.mjs";

test("real Worker runtime and SQLite binding: fail closed, login state, bridge polling",{timeout:90000},async()=>{
 const state=await mkdtemp(join(tmpdir(),"psyche-workerd-"));
 const port=8789;
 const args=["dev","runtime-fixture.mjs","--local","--ip","127.0.0.1","--port",String(port),"--local-protocol","https",
  "--local-upstream",new URL(origin).hostname,"--persist-to",state];
 for(const [key,value] of Object.entries(fixtureEnv))args.push("--var",key+":"+value);
 const proc=spawn("./node_modules/.bin/wrangler",args,{env:{...process.env,WRANGLER_SEND_METRICS:"false"},stdio:["ignore","pipe","pipe"]});
 let logs="";
 proc.stdout.on("data",b=>{logs=(logs+b).slice(-6000)});
 proc.stderr.on("data",b=>{logs=(logs+b).slice(-6000)});
 const request=(path,{method="GET",headers={},body}={})=>new Promise((resolve,reject)=>{
  const req=https.request({hostname:"127.0.0.1",port,path,method,
    headers:{Host:new URL(origin).hostname,...headers},rejectUnauthorized:false,timeout:3000},res=>{
    const chunks=[];res.on("data",b=>chunks.push(b));res.on("end",()=>resolve({
      status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString("utf8"),
    }));
  });req.on("error",reject);req.on("timeout",()=>req.destroy(Error("timeout")));req.end(body);
 });
 try{
  let response;
  for(let i=0;i<60;i++){
   if(proc.exitCode!==null)break;
   try{response=await request("/");break;}catch{await new Promise(r=>setTimeout(r,500));}
  }
  assert.ok(response,"Wrangler dev did not start: "+logs);
  assert.equal(response.status,200,"Unexpected local response: "+response.text+"\n"+logs);
  assert.match(response.text,/Continue with GitHub/);
  assert.equal((await request("/api/status")).status,403);
  const login=await request("/auth/login",{method:"POST",headers:{Origin:origin}});
  assert.equal(login.status,303);
  assert.match(login.headers.location,/github\.com\/login\/oauth\/authorize/);
  assert.match(login.headers["set-cookie"][0],/HttpOnly/);
  const failed=await request("/auth/callback?code=fixture&state="+"A".repeat(43),{headers:{Cookie:"__Host-psyche_oauth="+"B".repeat(43)}});
  assert.equal(failed.headers.location,"/?login=failed&reason=state-invalid");
  const stateParam=new URL(login.headers.location).searchParams.get("state");
  const binding=login.headers["set-cookie"][0].split(";")[0];
  const callback=await request("/auth/callback?code=synthetic_code&state="+stateParam,{headers:{Cookie:binding}});
  assert.equal(callback.status,303);
  assert.equal(callback.headers.location,"/","Native workerd OAuth callback failed: "+callback.headers.location);
  const session=callback.headers["set-cookie"].find(x=>x.startsWith("__Host-psyche_session=")).split(";")[0];
  const privateStatus=await request("/api/status",{headers:{Cookie:session}});
  assert.equal(privateStatus.status,200);
  assert.equal(JSON.parse(privateStatus.text).authenticated,true);
  // Actual Durable Object SQL + alarm scheduling, not merely Node SQLite.
  const agentHeaders={Authorization:"Bearer "+fixtureEnv.PSYCHE_BRIDGE_TOKEN,"Content-Type":"application/json"};
  const workspacePoll=await request("/bridge/workspace/poll",{method:"POST",headers:agentHeaders,body:'{"protocol":2,"busy":false}'});
  assert.equal(workspacePoll.status,200);
  const id="Q".repeat(43),expires=Date.now()+60000,packet={nonce:"A".repeat(16),cipher:"B".repeat(43)};
  const browserHeaders={Origin:origin,Cookie:session,"Content-Type":"application/json"};
  const submit=await request("/api/workspace/submit",{method:"POST",headers:browserHeaders,body:JSON.stringify({id,expires,packet})});
  assert.equal(submit.status,202,"Native relay submit failed: "+submit.text);
  const claim=await request("/bridge/workspace/poll",{method:"POST",headers:agentHeaders,body:'{"protocol":2,"busy":false}'});
  assert.equal(JSON.parse(claim.text).job.id,id);
  // Real hibernatable WebSocket route: claimed job is bound to the
  // owner session, then opaque frames flow in both directions.
  const sockets=[];
  const open=(path,headers)=>new Promise((resolve,reject)=>{
   const ws=new WebSocket("wss://127.0.0.1:"+port+path,{rejectUnauthorized:false,headers:{Host:new URL(origin).hostname,...headers},handshakeTimeout:5000});
   sockets.push(ws);const messages=[];ws.on("message",(data,binary)=>messages.push(binary?Buffer.from(data):data.toString()));
   ws.on("error",reject);ws.once("open",()=>resolve({ws,messages}));
  });
  const until=async(fn)=>{for(let i=0;i<100;i++){if(fn())return;await new Promise(r=>setTimeout(r,50));}assert.fail("Voice relay event timeout");};
  try{
   const backend=await open("/bridge/voice/"+id,{Authorization:agentHeaders.Authorization});
   const browser=await open("/api/voice/"+id,{Cookie:session,Origin:origin});
   await until(()=>backend.messages.length&&browser.messages.length);
   assert.equal(backend.messages.shift(),"ready");assert.equal(browser.messages.shift(),"ready");
   const opaque=Buffer.alloc(64,7);
   browser.ws.send(opaque);await until(()=>backend.messages.length>0);assert.deepEqual(backend.messages.shift(),opaque);
   backend.ws.send(opaque);await until(()=>browser.messages.length>0);assert.deepEqual(browser.messages.shift(),opaque);
   browser.ws.close();await until(()=>backend.ws.readyState===WebSocket.CLOSED);
  }finally{for(const socket of sockets)socket.terminate();}
  const complete=await request("/bridge/workspace/result",{method:"POST",headers:agentHeaders,body:JSON.stringify({protocol:2,id,expires,packet})});
  assert.equal(complete.status,200);
  const result=await request("/api/workspace/result",{method:"POST",headers:browserHeaders,body:JSON.stringify({id})});
  assert.equal(JSON.parse(result.text).state,"done");
  const consume=await request("/api/workspace/consume",{method:"POST",headers:browserHeaders,body:JSON.stringify({id})});
  assert.equal(consume.status,200);
  // Cancellation is authenticated, same-origin and limited to the owning session.
  const cancelId="R".repeat(43),cancelExpiry=Date.now()+60000;
  assert.equal((await request("/api/workspace/submit",{method:"POST",headers:browserHeaders,body:JSON.stringify({id:cancelId,expires:cancelExpiry,packet})})).status,202);
  assert.equal((await request("/api/voice-cancel",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify({id:cancelId})})).status,403);
  assert.equal((await request("/api/voice-cancel",{method:"POST",headers:{...browserHeaders,Origin:"https://other.invalid"},body:JSON.stringify({id:cancelId})})).status,403);
  const cancelClaim=await request("/bridge/workspace/poll",{method:"POST",headers:agentHeaders,body:'{"protocol":2,"busy":false}'});
  assert.equal(JSON.parse(cancelClaim.text).job.id,cancelId);
  try{
   const backend=await open("/bridge/voice/"+cancelId,{Authorization:agentHeaders.Authorization});
   const cancelled=await request("/api/voice-cancel",{method:"POST",headers:browserHeaders,body:JSON.stringify({id:cancelId})});
   assert.equal(cancelled.status,200);
   // A server-initiated close frame can leave the ws client in CLOSING
   // while the transport completes its handshake; a revoked peer cannot rejoin.
   await until(()=>backend.ws.readyState===WebSocket.CLOSING||backend.ws.readyState===WebSocket.CLOSED);
   await assert.rejects(open("/api/voice/"+cancelId,{Cookie:session,Origin:origin}),/409|403/);
   assert.equal((await request("/api/workspace/result",{method:"POST",headers:browserHeaders,body:JSON.stringify({id:cancelId})})).status,404);
   assert.equal((await request("/bridge/workspace/result",{method:"POST",headers:agentHeaders,body:JSON.stringify({protocol:2,id:cancelId,expires:cancelExpiry,packet})})).status,409);
  }finally{for(const socket of sockets)socket.terminate();}
  const poll=await request("/bridge/poll",{method:"POST",headers:{Authorization:"Bearer "+fixtureEnv.PSYCHE_BRIDGE_TOKEN,"Content-Type":"application/json"},body:'{"protocol":1}'});
  assert.equal(poll.status,200);
  assert.deepEqual(JSON.parse(poll.text),{protocol:1,command:null});
 }finally{
  if(proc.exitCode===null){proc.kill("SIGTERM");await Promise.race([new Promise(r=>proc.once("exit",r)),new Promise(r=>setTimeout(r,3000))]);}
  if(proc.exitCode===null)proc.kill("SIGKILL");
  await rm(state,{recursive:true,force:true});
 }
});
