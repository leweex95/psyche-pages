// Real local workerd/SQLite Durable Object test: no account credentials.
import test from "node:test";
import assert from "node:assert/strict";
import {Miniflare} from "miniflare";
import {fixtureEnv,origin} from "./fixture.mjs";

test("real Worker runtime and SQLite binding: fail closed, login state, bridge polling",async()=>{
 const mf=new Miniflare({workers:[{name:"psyche-private",modules:true,scriptPath:"worker.mjs",compatibilityDate:"2026-12-01",
  bindings:fixtureEnv,durableObjects:{CONTROL:{className:"Control",useSQLite:true}}}]});
 try{
  const request=(path,options={})=>mf.dispatchFetch(origin+path,options);
  const response=await request("/");
  assert.equal(response.status,200);
  assert.match(await response.text(),/Continue with GitHub/);
  assert.equal((await request("/api/status")).status,403);
  const login=await request("/auth/login",{method:"POST",redirect:"manual",headers:{Origin:origin}});
  assert.equal(login.status,303);
  assert.match(login.headers.get("location"),/github\.com\/login\/oauth\/authorize/);
  assert.match(login.headers.get("set-cookie"),/HttpOnly/);
  const failed=await request("/auth/callback?code=fixture&state="+"A".repeat(43),{redirect:"manual",headers:{Cookie:"__Host-psyche_oauth="+"B".repeat(43)}});
  assert.equal(failed.headers.get("location"),"/?login=failed");
  const poll=await request("/bridge/poll",{method:"POST",headers:{Authorization:"Bearer "+fixtureEnv.PSYCHE_BRIDGE_TOKEN,"Content-Type":"application/json"},body:'{"protocol":1}'});
  assert.equal(poll.status,200);
  assert.deepEqual(await poll.json(),{protocol:1,command:null});
 }finally{await mf.dispose();}
});
