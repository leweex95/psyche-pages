import test from "node:test";
import assert from "node:assert/strict";
import worker,{digest} from "./worker.mjs";
import {fixture,fixtureEnv,origin,req,cookieValue,authCookie,oauthCookie} from "./fixture.mjs";

test("missing configuration and alternate hosts fail closed",async()=>{
 const f=fixture();
 for(const key of ["GITHUB_CLIENT_ID","GITHUB_CLIENT_SECRET","PSYCHE_GITHUB_USER_ID","PSYCHE_ORIGIN","CONTROL"]){
  const res=await worker.fetch(req("/"),{...f.env,[key]:undefined});
  assert.equal(res.status,503);
 }
 assert.equal((await worker.fetch(new Request("https://alternate.fixture.workers.dev/"),f.env)).status,503);
});
test("public login is content-free; private routes deny forged Access headers and fake sessions",async()=>{
 const f=fixture();
 const root=await f.request("/");
 assert.equal(root.status,200);assert.match(await root.text(),/Continue with GitHub/);
 assert.match(root.headers.get("cache-control"),/no-store/);
 assert.equal(root.headers.get("referrer-policy"),"same-origin");
 assert.match(root.headers.get("content-security-policy"),/frame-ancestors 'none'/);
 assert.equal(root.headers.get("access-control-allow-origin"),null);
 for(const path of ["/api/status","/app.js","/api/bridge/ping","/api/turn","/worker.mjs","/.env"]){
  const res=await f.request(path,{headers:{"CF-Access-Authenticated-User-Email":"fake@example.invalid",Cookie:authCookie+"="+"X".repeat(43)}});
  assert.equal(res.status,403);
 }
 assert.equal(f.calls.length,0);
});
test("login CSRF, PKCE S256, no repository scope, fixed callback and single-use state",async()=>{
 const f=fixture();
 assert.equal((await f.request("/auth/login")).status,405);
 assert.equal((await f.request("/auth/login",{method:"POST",headers:{Origin:"https://evil.invalid"}})).status,403);
 const tx=await f.begin();
 assert.equal(tx.response.status,303);
 assert.equal(tx.url.origin,"https://github.com");
 assert.equal(tx.url.pathname,"/login/oauth/authorize");
 assert.equal(tx.url.searchParams.get("redirect_uri"),origin+"/auth/callback");
 assert.equal(tx.url.searchParams.get("code_challenge_method"),"S256");
 assert.equal(tx.url.searchParams.get("scope"),"");
 assert.match(tx.response.headers.get("set-cookie"),/Secure; HttpOnly; SameSite=Lax/);
 const row=f.db.prepare("SELECT * FROM oauth").get();
 assert.notEqual(row.state,tx.state);
 assert.equal(await digest(row.verifier),tx.url.searchParams.get("code_challenge"));
 const wrong=await f.finish(tx,{Cookie:oauthCookie+"="+"A".repeat(43)});
 assert.equal(wrong.headers.get("location"),"/?login=failed&reason=state-invalid");assert.equal(f.calls.length,0);
 const done=await f.finish(tx);
 assert.equal(done.headers.get("location"),"/");
 assert.equal(done.headers.get("referrer-policy"),"no-referrer");
 const session=cookieValue(done,authCookie);
 assert.ok(session);
 assert.match(done.headers.getSetCookie().find(x=>x.startsWith(authCookie)),/Max-Age=3600; Secure; HttpOnly; SameSite=Lax/);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].options.body.get("code_verifier"),row.verifier);
 assert.equal(f.calls[0].options.redirect,"manual");
 assert.equal(f.calls[1].options.redirect,"manual");
 assert.equal(f.calls[1].options.headers.Authorization,"Bearer gho_fixtureToken");
 assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM oauth").get().n,0);
 assert.notEqual(f.db.prepare("SELECT token FROM sessions").get().token,session.split("=")[1]);
 assert.equal((await f.finish(tx)).headers.get("location"),"/?login=failed&reason=state-invalid");
 assert.equal(f.calls.length,2);
});
test("duplicate query, expired state, concurrent replay and wrong owner fail closed",async()=>{
 const f=fixture();
 let tx=await f.begin();
 assert.equal((await f.finish(tx,{},"&state="+tx.state)).headers.get("location"),"/?login=failed&reason=callback-invalid");
 assert.equal(f.calls.length,0);
 f.db.prepare("UPDATE oauth SET expires=0").run();
 assert.equal((await f.finish(tx)).headers.get("location"),"/?login=failed&reason=state-invalid");
 assert.equal(f.calls.length,0);
 tx=await f.begin();
 const res=await Promise.all([f.finish(tx),f.finish(tx)]);
 assert.equal(res.filter(r=>r.headers.get("location")==="/").length,1);
 assert.equal(f.calls.length,2);
 tx=await f.begin();f.data.id=999;
 assert.equal((await f.finish(tx)).headers.get("location"),"/?login=failed&reason=account-mismatch");
 assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,1);
});
test("unexpected GitHub scope and upstream failure do not create sessions",async()=>{
 const f=fixture();f.data.scope="repo";
 assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=unexpected-scope");
 f.data.scope="";f.data.failure="sensitive upstream message";
 const res=await f.finish(await f.begin());
 assert.equal(res.headers.get("location"),"/?login=failed&reason=token-service");
 assert.doesNotMatch(await res.text(),/sensitive/);
 assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,0);
});
test("session revocation, expiry, account change and CSRF",async()=>{
 const f=fixture();
 const c1=await f.login(),c2=await f.login();
 const status=async cookie=>f.request("/api/status",{headers:{Cookie:cookie}});
 assert.equal((await status(c1)).status,200);
 assert.equal((await f.request("/auth/logout",{method:"POST",headers:{Origin:"https://evil.invalid",Cookie:c1}})).status,403);
 assert.equal((await status(c1)).status,200);
 const out=await f.request("/auth/logout",{method:"POST",headers:{Origin:origin,Cookie:c1}});
 assert.match(out.headers.getSetCookie()[0],/Max-Age=0/);
 assert.equal((await status(c1)).status,403);
 assert.equal((await status(c2)).status,200);
 const c3=await f.login();
 await f.request("/auth/logout-all",{method:"POST",headers:{Origin:origin,Cookie:c2}});
 assert.equal((await status(c3)).status,403);
 const c4=await f.login();
 f.env.PSYCHE_GITHUB_USER_ID="999";assert.equal((await status(c4)).status,403);
 f.env.PSYCHE_GITHUB_USER_ID="123456";
 f.db.prepare("UPDATE sessions SET expires=0").run();assert.equal((await status(c4)).status,403);
});
test("OAuth pending transaction cap and session cap",async()=>{
 const f=fixture();
 for(let i=0;i<32;i++)await f.begin();
 const res=await f.request("/auth/login",{method:"POST",headers:{Origin:origin}});
 assert.equal(res.status,429);
 f.db.prepare("UPDATE oauth SET expires=0").run();
 for(let i=0;i<7;i++)assert.ok(await f.login());
 assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,5);
});
test("bridge auth, browser CSRF, liveness lease, synthetic command and exact ack",async()=>{
 const f=fixture(),session=await f.login(),headers={Cookie:session};
 const status=async()=>await (await f.request("/api/status",{headers})).json();
 assert.equal((await status()).backend.online,false);
 assert.equal((await f.agent("/bridge/poll",{protocol:1},{Authorization:"Bearer "+"X".repeat(43)})).status,403);
 assert.equal((await f.agent("/bridge/poll",{protocol:1},{Origin:origin})).status,403);
 assert.equal((await f.agent("/bridge/poll",{protocol:1},{Cookie:session})).status,403);
 assert.equal((await f.agent("/bridge/poll",{protocol:1,content:"private marker"})).status,400);
 assert.equal((await f.post("/api/bridge/ping",{},headers)).status,503);
 assert.deepEqual(await (await f.agent("/bridge/poll",{protocol:1})).json(),{protocol:1,command:null});
 assert.equal((await status()).backend.online,true);
 assert.equal((await f.post("/api/bridge/ping",{},{})).status,403);
 assert.equal((await f.post("/api/bridge/ping",{}, {...headers,Origin:"https://evil.invalid"})).status,403);
 assert.equal((await f.post("/api/bridge/ping",{text:"private marker"},headers)).status,400);
 assert.equal((await f.post("/api/bridge/ping",{},headers)).status,202);
 assert.equal((await f.post("/api/bridge/ping",{},headers)).status,409);
 const {command}=await (await f.agent("/bridge/poll",{protocol:1})).json();
 assert.equal(command.op,"ping");assert.match(command.id,/^[A-Za-z0-9_-]{43}$/);
 assert.equal((await f.agent("/bridge/ack",{protocol:1,id:"C".repeat(43)})).status,409);
 assert.equal((await f.agent("/bridge/ack",{protocol:1,id:command.id})).status,200);
 assert.equal((await status()).backend.ping,"passed");
 assert.equal((await (await f.agent("/bridge/poll",{protocol:1})).json()).command,null);
 f.db.prepare("UPDATE bridge SET seen=0").run();
 assert.equal((await status()).backend.online,false);
 assert.equal((await f.post("/api/bridge/ping",{},headers)).status,503);
 assert.equal((await f.agent("/bridge/poll",{protocol:1})).status,200);
 assert.equal((await status()).backend.online,true);
 assert.equal((await f.post("/api/bridge/ping",{},headers)).status,202);
 const next=(await (await f.agent("/bridge/poll",{protocol:1})).json()).command;
 f.db.prepare("UPDATE bridge SET expires=0").run();
 assert.equal((await f.agent("/bridge/ack",{protocol:1,id:next.id})).status,409);
 assert.equal((await status()).backend.ping,"expired");
});
test("no arbitrary proxy, provider or content routes even after login",async()=>{
 const f=fixture(),session=await f.login(),headers={Cookie:session};
 for(const path of ["/api/turn","/api/credentials","/api/memory","/api/history","/api/provider-probe","/bridge/anything","/.env","/worker.mjs"]){
  assert.equal((await f.request(path,{headers})).status,404);
  assert.equal((await f.post(path,{message:"private marker"},headers)).status,404);
 }
 const shell=await f.request("/",{headers});
 assert.match(await shell.text(),/Your private workspace/);
 assert.equal((await f.post("/api/bridge/ping",{a:"x".repeat(2048)},headers)).status,400);
});

test("callback diagnostics are fixed strings, never raw GitHub errors or tokens",async()=>{
 const f=fixture();
 for(const [upstream,expected] of [["incorrect_client_credentials","client-credentials"],["redirect_uri_mismatch","redirect-uri"],["bad_verification_code","verification-code"],["unverified_user_email","unverified-email"],["synthetic-private-marker","token-exchange"],["__proto__","token-exchange"]]){
  f.data.tokenError=upstream;f.data.tokenStatus=400;
  const res=await f.finish(await f.begin());
  assert.equal(res.headers.get("location"),"/?login=failed&reason="+expected);
  const page=await f.request(res.headers.get("location"));
  assert.match(await page.text(),new RegExp("Code: "+expected));
  assert.equal(cookieValue(res,authCookie),"");
 }
 f.data.tokenError=null;f.data.tokenStatus=200;f.data.id=999;
 assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=account-mismatch");
 f.data.id=123456;f.data.identityStatus=401;
 assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=identity-service");
 const tx=await f.begin();
 assert.equal((await f.finish(tx,{Cookie:""})).headers.get("location"),"/?login=failed&reason=browser-cookie");
 const unknown=await f.request("/?login=failed&reason=%3Cscript%3Esynthetic-private-marker");
 assert.doesNotMatch(await unknown.text(),/synthetic-private-marker/);
});
test("expiring GitHub tokens are accepted without persisting refresh or access token",async()=>{
 const f=fixture();f.data.expiring=true;
 const session=await f.login();assert.ok(session);
 const rows=f.db.prepare("SELECT * FROM sessions").all();
 assert.equal(rows.length,1);
 assert.doesNotMatch(JSON.stringify(rows),/ghr_fixtureNeverStore|gho_fixtureToken/);
});

test("redirects are blocked on both GitHub endpoints without following or creating a session",async()=>{
 const f=fixture();
 for(const status of [301,302,303,307,308]){
  f.data.tokenStatus=status;f.data.tokenRaw="redirect";
  const before=f.calls.length;
  assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=token-redirect");
  assert.equal(f.calls.length,before+1);
 }
 f.data.tokenStatus=200;f.data.tokenRaw="<html>synthetic</html>";
 assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=token-response");
 f.data.tokenRaw=null;f.data.identityStatus=302;
 const before=f.calls.length;
 assert.equal((await f.finish(await f.begin())).headers.get("location"),"/?login=failed&reason=identity-redirect");
 assert.equal(f.calls.length,before+2);
 assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sessions").get().n,0);
});
