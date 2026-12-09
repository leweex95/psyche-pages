import { HTML, CSS, LOGIN, LOGIN_FAILED, JS } from "./shell.mjs";
import { RemoteRelay } from "./relay.mjs";
import { VoiceRelay } from "./voice-relay.mjs";
import { VOICE_JS, VOICE_CAPTURE } from "./voice-assets.mjs";
import { WORKSPACE_JS, WORKSPACE_HTML, WORKSPACE_CSS, WORKSPACE_CRYPTO } from "./workspace.mjs";

const SESSION_SECONDS = 3600;
const OAUTH_SECONDS = 300;
const BRIDGE_LEASE_MS = 35000;
const PING_TTL_MS = 60000;
const SECURITY = Object.freeze({
  "Cache-Control": "no-store, private, max-age=0",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
});
const SESSION_COOKIE = "__Host-psyche_session";
const OAUTH_COOKIE = "__Host-psyche_oauth";
const encoder = new TextEncoder();
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[1-9][0-9]{0,15}$/;

export function respond(request, status, content, type = "text/plain; charset=utf-8", extra = {}) {
  const headers = new Headers(SECURITY);
  headers.set("Content-Type", type);
  for (const [k,v] of Object.entries(extra)) {
    if (k === "cookies") for (const value of v) headers.append("Set-Cookie", value);
    else headers.set(k,v);
  }
  return new Response(request.method === "HEAD" ? null : content, { status, headers });
}
const json = (r,s,b) => respond(r,s,JSON.stringify(b),"application/json; charset=utf-8");
// Preserve Origin on same-origin HTML form submissions; suppress referrers
// entirely on OAuth callbacks, redirects, API responses and external navigation.
const html = (r,s,b) => respond(r,s,b,"text/html; charset=utf-8",{"Referrer-Policy":"same-origin"});
const redirect = (r,location,cookies=[]) => respond(r,303,"",undefined,{Location:location,cookies});
const deny = r => json(r,403,{error:"Access denied."});
const unavailable = r => json(r,503,{error:"Workspace not configured or temporarily unavailable."});
const method = r => respond(r,405,"Method not allowed.",undefined,{Allow:"GET, HEAD, POST"});

function validOrigin(env) {
  const value = env.PSYCHE_ORIGIN;
  return typeof value === "string" && /^https:\/\/psyche-private\.[a-z0-9][a-z0-9-]*\.workers\.dev$/.test(value) ? value : null;
}
function configured(env) {
  return validOrigin(env) && ID.test(env.PSYCHE_GITHUB_USER_ID || "")
    && typeof env.GITHUB_CLIENT_ID === "string" && /^[A-Za-z0-9_]{8,100}$/.test(env.GITHUB_CLIENT_ID)
    && typeof env.GITHUB_CLIENT_SECRET === "string" && /^[A-Za-z0-9_-]{20,200}$/.test(env.GITHUB_CLIENT_SECRET);
}
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
export async function digest(value) { return b64url(await crypto.subtle.digest("SHA-256", encoder.encode(value))); }
async function secretMatch(a,b) {
  if (!TOKEN.test(a || "") || !TOKEN.test(b || "")) return false;
  const left = new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(a)));
  const right = new Uint8Array(await crypto.subtle.digest("SHA-256",encoder.encode(b)));
  let diff = 0;
  for (let i=0;i<left.length;i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
function cookie(name,value,age) {
  return name+"="+value+"; Path=/; Max-Age="+age+"; Secure; HttpOnly; SameSite=Lax";
}
function getCookie(request,name) {
  const header = request.headers.get("Cookie") || "";
  if (header.length > 4096) return null;
  const values = header.split(";").map(x=>x.trim()).filter(x=>x.startsWith(name+"=")).map(x=>x.slice(name.length+1));
  return values.length === 1 && TOKEN.test(values[0]) ? values[0] : null;
}
function sameOrigin(request,env) {
  const site = request.headers.get("Sec-Fetch-Site");
  return request.headers.get("Origin") === validOrigin(env) && (!site || site === "same-origin");
}
function emptyForm(request) {
  const size = request.headers.get("Content-Length");
  return !size || size === "0";
}
async function smallJSON(request,maxBytes=1024) {
  if ((request.headers.get("Content-Type")||"").split(";")[0].trim() !== "application/json") throw Error("type");
  const reader = request.body?.getReader();
  if (!reader) throw Error("body");
  const data = [];
  let length = 0;
  try {
    while (true) {
      const {done,value}=await reader.read();
      if(done) break;
      length+=value.byteLength;
      if(length>maxBytes) { await reader.cancel(); throw Error("size"); }
      data.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset=0;
  for(const chunk of data){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const value = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
  if(!value || typeof value!=="object" || Array.isArray(value)) throw Error("shape");
  return value;
}
const keys = (value,expected) => Object.keys(value).sort().join(",") === expected.slice().sort().join(",");

// Only the two hard-coded GitHub endpoints are reachable. OAuth access tokens
// are used once to identify the user and are never stored, forwarded or logged.
const TOKEN_ERRORS = Object.freeze({
  incorrect_client_credentials:"client-credentials",
  redirect_uri_mismatch:"redirect-uri",
  bad_verification_code:"verification-code",
  unverified_user_email:"unverified-email",
  invalid_grant:"verification-code",
});
function tokenError(value) {
  return typeof value==="string" && Object.hasOwn(TOKEN_ERRORS,value) ? TOKEN_ERRORS[value] : "token-exchange";
}
// Workers with compatibility dates before 2026-12-22 reject redirect:"error".
// Manual mode is supported; explicitly reject every redirect without forwarding
// the OAuth client secret, authorization code or access token to another URL.
const isRedirect = response => response.status >= 300 && response.status < 400;
async function githubIdentity(env, code, verifier, githubFetch = (url,options)=>fetch(url,options)) {
  let tokenRes,token;
  try {
    tokenRes=await githubFetch("https://github.com/login/oauth/access_token", {
      method:"POST",redirect:"manual",signal:AbortSignal.timeout(10000),
      headers:{Accept:"application/json","Content-Type":"application/x-www-form-urlencoded","User-Agent":"Psyche-Private-Workspace"},
      body:new URLSearchParams({client_id:env.GITHUB_CLIENT_ID,client_secret:env.GITHUB_CLIENT_SECRET,
        code,code_verifier:verifier,redirect_uri:validOrigin(env)+"/auth/callback"}),
    });
  } catch {return {failure:"token-service"};}
  if(isRedirect(tokenRes)) return {failure:"token-redirect"};
  try{token=await tokenRes.json();}catch{return {failure:"token-response"};}
  if(token?.error) return {failure:tokenError(token.error)};
  if(!tokenRes.ok) return {failure:"token-exchange"};
  if(!token || typeof token.access_token!=="string" || token.access_token.length>512 ||
     !/^[A-Za-z0-9_]+$/.test(token.access_token) || String(token.token_type).toLowerCase()!=="bearer") return {failure:"token-format"};
  // Expiring-token responses can contain refresh_token/expires_in. Never
  // store or use the refresh token. Reject all granted repository/user scopes.
  if(token.scope!=="") return {failure:"unexpected-scope"};
  let user;
  try {
    const userRes=await githubFetch("https://api.github.com/user",{
      redirect:"manual",signal:AbortSignal.timeout(10000),
      headers:{Accept:"application/vnd.github+json","Authorization":"Bearer "+token.access_token,
        "User-Agent":"Psyche-Private-Workspace","X-GitHub-Api-Version":"2022-11-28"},
    });
    if(isRedirect(userRes)) return {failure:"identity-redirect"};
    if(!userRes.ok) return {failure:"identity-service"};
    user=await userRes.json();
  } catch {return {failure:"identity-service"};}
  return Number.isSafeInteger(user?.id)&&user.id>0 ? {owner:String(user.id)} : {failure:"identity-service"};
}

export class Control {
  constructor(state,env,githubFetch) {
    this.storage=state.storage;
    this.sql=state.storage.sql;
    this.env=env;
    this.githubFetch=githubFetch;
    this.sql.exec("CREATE TABLE IF NOT EXISTS oauth (state TEXT PRIMARY KEY, binding TEXT NOT NULL, verifier TEXT NOT NULL, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS bridge (singleton INTEGER PRIMARY KEY CHECK(singleton=1), seen INTEGER NOT NULL, ping TEXT, expires INTEGER, acknowledged INTEGER)");
    this.relay=new RemoteRelay(this.storage,this.sql,env.PSYCHE_GITHUB_USER_ID);
    this.voice=new VoiceRelay(state,this.sql,env.PSYCHE_GITHUB_USER_ID);
  }
  async alarm(){await this.relay.alarm();this.voice.revoke();}
  webSocketMessage(socket,message){this.voice.message(socket,message);}
  webSocketClose(socket){this.voice.disconnect(socket);}
  webSocketError(socket){this.voice.disconnect(socket);}
  row(query,...args) {return this.sql.exec(query,...args).toArray()[0]||null;}
  prune(now) {
    this.sql.exec("DELETE FROM oauth WHERE expires <= ?",now);
    this.sql.exec("DELETE FROM sessions WHERE expires <= ?",now);
  }
  async session(request,now) {
    const value=getCookie(request,SESSION_COOKIE);
    if(!value) return null;
    const token=await digest(value);
    const row=this.row("SELECT owner,expires FROM sessions WHERE token = ?",token);
    return row && row.expires>now && row.owner===this.env.PSYCHE_GITHUB_USER_ID ? token : null;
  }
  bridgeStatus(now) {
    const row=this.row("SELECT seen,ping,expires,acknowledged FROM bridge WHERE singleton=1");
    return {online:!!row && now-row.seen>=0 && now-row.seen<BRIDGE_LEASE_MS,
      protocol:1,workspace:this.relay.online(now),ping:!row?.ping?"idle":row.acknowledged?"passed":row.expires>now?"pending":"expired"};
  }
  async bridge(request,path,now) {
    if(request.method!=="POST") return method(request);
    const auth=request.headers.get("Authorization")||"";
    if(!auth.startsWith("Bearer ") || !(await secretMatch(auth.slice(7),this.env.PSYCHE_BRIDGE_TOKEN))) return deny(request);
    // Browser requests cannot impersonate the Windows client. No cookie or
    // identity forwarded from an external client is used on these routes.
    if(request.headers.has("Origin")||request.headers.has("Cookie")) return deny(request);
    let body;
    const remote=path==="/bridge/workspace/poll"||path==="/bridge/workspace/result";
    try{body=await smallJSON(request,remote?960000:1024);}catch{return json(request,400,{error:"Invalid bridge message."});}
    if(remote){const [status,result]=path.endsWith("/poll")?this.relay.poll(body,Date.now()):this.relay.complete(body,Date.now());return json(request,status,result);}
    if(path==="/bridge/poll" && keys(body,["protocol"]) && body.protocol===1) {
      this.sql.exec("DELETE FROM remote_lease WHERE singleton=1");
      this.sql.exec("INSERT INTO bridge(singleton,seen) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET seen=excluded.seen",now);
      const row=this.row("SELECT ping,expires,acknowledged FROM bridge WHERE singleton=1");
      const command=row?.ping && row.expires>now && !row.acknowledged ? {op:"ping",id:row.ping} : null;
      return json(request,200,{protocol:1,command});
    }
    if(path==="/bridge/ack" && keys(body,["protocol","id"]) && body.protocol===1 && TOKEN.test(body.id||"")) {
      const row=this.row("SELECT ping,expires FROM bridge WHERE singleton=1");
      if(!row||row.ping!==body.id||row.expires<=now) return json(request,409,{error:"Challenge expired or unknown."});
      this.sql.exec("UPDATE bridge SET seen=?,acknowledged=? WHERE singleton=1",now,now);
      return json(request,200,{protocol:1,accepted:true});
    }
    return json(request,400,{error:"Unsupported bridge message."});
  }
  async fetch(request) {
    const env=this.env,url=new URL(request.url),path=url.pathname,now=Date.now();
    if(!configured(env)||url.origin!==validOrigin(env)) return unavailable(request);
    if(path.startsWith("/bridge/voice/")) {
      const auth=request.headers.get("Authorization")||"";
      if(request.method!=="GET"||!auth.startsWith("Bearer ")||!(await secretMatch(auth.slice(7),env.PSYCHE_BRIDGE_TOKEN))||request.headers.has("Origin")||request.headers.has("Cookie"))return deny(request);
      return this.voice.open(request,path.slice("/bridge/voice/".length),"backend",null,now);
    }
    if(["/bridge/poll","/bridge/ack","/bridge/workspace/poll","/bridge/workspace/result"].includes(path)) return this.bridge(request,path,now);
    if(path==="/auth/login") {
      if(request.method!=="POST") return method(request);
      if(!sameOrigin(request,env)||!emptyForm(request)) return deny(request);
      this.prune(now);
      if(this.row("SELECT COUNT(*) AS n FROM oauth").n>=32) return json(request,429,{error:"Too many pending logins. Retry after expiry."});
      const state=randomToken(),binding=randomToken(),verifier=randomToken();
      const stateHash=await digest(state),bindingHash=await digest(binding),challenge=await digest(verifier);
      // Recheck synchronously before insert after crypto awaits.
      if(this.row("SELECT COUNT(*) AS n FROM oauth").n>=32) return json(request,429,{error:"Too many pending logins."});
      this.sql.exec("INSERT INTO oauth(state,binding,verifier,expires) VALUES(?,?,?,?)",stateHash,bindingHash,verifier,now+OAUTH_SECONDS*1000);
      const auth=new URL("https://github.com/login/oauth/authorize");
      auth.search=new URLSearchParams({client_id:env.GITHUB_CLIENT_ID,redirect_uri:validOrigin(env)+"/auth/callback",
        state,code_challenge:challenge,code_challenge_method:"S256",scope:"",allow_signup:"false"}).toString();
      return redirect(request,auth.toString(),[cookie(OAUTH_COOKIE,binding,OAUTH_SECONDS)]);
    }
    if(path==="/auth/callback") {
      if(request.method!=="GET") return method(request);
      const clear=[cookie(OAUTH_COOKIE,"",0)];
      const fail=reason=>redirect(request,"/?login=failed&reason="+reason,clear);
      const binding=getCookie(request,OAUTH_COOKIE),state=url.searchParams.get("state"),code=url.searchParams.get("code");
      if(url.searchParams.has("error")) return fail("authorization-declined");
      if(!binding) return fail("browser-cookie");
      if(url.searchParams.getAll("state").length!==1||url.searchParams.getAll("code").length!==1||
         !TOKEN.test(state||"")||!code||!/^[A-Za-z0-9_-]{1,256}$/.test(code)) return fail("callback-invalid");
      const stateHash=await digest(state),bindingHash=await digest(binding);
      // DELETE ... RETURNING consumes matching state exactly once, before any
      // external request. Invalid cookie binding cannot consume another login.
      const txn=this.row("DELETE FROM oauth WHERE state=? AND binding=? AND expires>? RETURNING verifier",stateHash,bindingHash,now);
      if(!txn) return fail("state-invalid");
      let identity;
      try{identity=await githubIdentity(env,code,txn.verifier,this.githubFetch);}catch{return fail("token-service");}
      if(identity.failure) return fail(identity.failure);
      const owner=identity.owner;
      if(owner!==env.PSYCHE_GITHUB_USER_ID) return fail("account-mismatch");
      const session=randomToken(),sessionHash=await digest(session);
      const old=getCookie(request,SESSION_COOKIE);
      if(old){const oldHash=await digest(old);this.sql.exec("DELETE FROM sessions WHERE token=?",oldHash);}
      const created=Date.now();
      this.prune(created);
      // Bound state and allow the same owner to sign in on multiple devices.
      this.sql.exec("DELETE FROM sessions WHERE token IN (SELECT token FROM sessions ORDER BY expires DESC, token DESC LIMIT -1 OFFSET 4)");
      this.sql.exec("INSERT INTO sessions(token,owner,expires) VALUES(?,?,?)",sessionHash,owner,created+SESSION_SECONDS*1000);
      this.voice.revoke(created);
      return redirect(request,"/",[...clear,cookie(SESSION_COOKIE,session,SESSION_SECONDS)]);
    }
    const session=await this.session(request,now);
    if(path==="/auth/logout"||path==="/auth/logout-all") {
      if(request.method!=="POST") return method(request);
      if(!sameOrigin(request,env)||!emptyForm(request)) return deny(request);
      if(session) {
        if(path==="/auth/logout-all") this.sql.exec("DELETE FROM sessions WHERE owner=?",env.PSYCHE_GITHUB_USER_ID);
        else this.sql.exec("DELETE FROM sessions WHERE token=?",session);
        this.relay.prune(Date.now());this.voice.revoke();
      }
      return redirect(request,"/",[cookie(SESSION_COOKIE,"",0),cookie(OAUTH_COOKIE,"",0)]);
    }
    // Login and a content-free stylesheet are the only public UI routes.
    if(path==="/styles.css" && ["GET","HEAD"].includes(request.method)) return respond(request,200,CSS+WORKSPACE_CSS,"text/css; charset=utf-8");
    if(path==="/" && ["GET","HEAD"].includes(request.method)) {
      if(session)return respond(request,200,HTML.replace("</main>",WORKSPACE_HTML+"</main>").replace("</head>",'<script type="module" src="/workspace.js"></script></head>'),"text/html; charset=utf-8",{"Referrer-Policy":"same-origin","Permissions-Policy":"camera=(), microphone=(self), geolocation=()","Content-Security-Policy":SECURITY["Content-Security-Policy"].replace("connect-src 'self'","connect-src 'self' "+validOrigin(env).replace("https:","wss:"))});
      return html(request,200,url.searchParams.get("login")==="failed"?LOGIN_FAILED(url.searchParams.get("reason")):LOGIN);
    }
    if(!session) return deny(request);
    if(path==="/api/voice-cancel") {
      if(request.method!=="POST")return method(request);
      if(!sameOrigin(request,env))return deny(request);
      let body;try{body=await smallJSON(request,1024);}catch{return json(request,400,{error:"Invalid voice cancellation."});}
      const current=await this.session(request,Date.now());
      if(!current||current!==session)return deny(request);
      const [status,result]=this.voice.cancel(session,body,Date.now());
      return json(request,status,result);
    }
    if(path.startsWith("/api/voice/")) {
      if(request.method!=="GET"||!sameOrigin(request,env))return deny(request);
      return this.voice.open(request,path.slice("/api/voice/".length),"browser",session,now);
    }
    if(path==="/voice.js" && ["GET","HEAD"].includes(request.method))return respond(request,200,VOICE_JS,"text/javascript; charset=utf-8");
    if(path==="/voice-capture.js" && ["GET","HEAD"].includes(request.method))return respond(request,200,VOICE_CAPTURE,"text/javascript; charset=utf-8");
    if(path==="/workspace-crypto.js" && ["GET","HEAD"].includes(request.method)) return respond(request,200,WORKSPACE_CRYPTO,"text/javascript; charset=utf-8");
    if(path==="/workspace.js" && ["GET","HEAD"].includes(request.method)) return respond(request,200,WORKSPACE_JS,"text/javascript; charset=utf-8");
    if(path==="/app.js" && ["GET","HEAD"].includes(request.method)) return respond(request,200,JS,"text/javascript; charset=utf-8");
    if(path==="/api/status" && ["GET","HEAD"].includes(request.method)) return json(request,200,{
      authenticated:true,backend:this.bridgeStatus(now),credentials_enabled:this.relay.online(now),conversations_enabled:this.relay.online(now),
    });
    if(["/api/workspace/submit","/api/workspace/result","/api/workspace/consume"].includes(path)) {
      if(request.method!=="POST")return method(request);
      if(!sameOrigin(request,env))return deny(request);
      let body;try{body=await smallJSON(request,path.endsWith("/submit")?960000:1024);}catch{return json(request,400,{error:"Invalid encrypted request."});}
      if(!(await this.session(request,Date.now())))return deny(request);
      const at=Date.now();
      const [status,result]=path.endsWith("/submit")?await this.relay.submit(session,body,at):path.endsWith("/result")?this.relay.result(session,body,at):this.relay.consume(session,body,at);
      return json(request,status,result);
    }
    if(path==="/api/bridge/ping") {
      if(request.method!=="POST") return method(request);
      if(!sameOrigin(request,env)) return deny(request);
      let body;
      try{body=await smallJSON(request);}catch{return json(request,400,{error:"Invalid request."});}
      if(!keys(body,[])) return json(request,400,{error:"Only an empty synthetic ping is permitted."});
      if(!(await this.session(request,Date.now()))) return deny(request);
      const current=this.bridgeStatus(Date.now());
      if(!current.online) return json(request,503,{error:"Windows bridge offline."});
      if(current.ping==="pending") return json(request,409,{error:"A ping is already pending."});
      this.sql.exec("UPDATE bridge SET ping=?,expires=?,acknowledged=NULL WHERE singleton=1",randomToken(),now+PING_TTL_MS);
      return json(request,202,{accepted:true});
    }
    return respond(request,404,"Not found.");
  }
}

export default {
  async fetch(request,env) {
    try {
      if(!configured(env)||new URL(request.url).origin!==validOrigin(env)||!env.CONTROL) return unavailable(request);
      const stub=env.CONTROL.get(env.CONTROL.idFromName("psyche-owner-v1"));
      return await stub.fetch(request);
    } catch {return unavailable(request);}
  },
};
