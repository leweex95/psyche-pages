// Public sign-in contains no private data. Private shell accepts only a fixed
// synthetic connectivity challenge until the later provider and data gates.
export const LOGIN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Psyche · private access</title><link rel="stylesheet" href="/styles.css"></head><body class="login"><main class="login-main"><section class="panel login-panel"><div class="brand">Psyche<span>.</span></div><p class="eyebrow">PRIVATE WORKSPACE</p><h1>Sign in to Psyche</h1><p>Access is restricted to the configured owner of this workspace. GitHub is used only to verify your account identity.</p><form action="/auth/login" method="post"><button class="primary" type="submit">Continue with GitHub</button></form><p class="note">No repository permissions are requested. No psychological data is accepted on this page.</p></section></main></body></html>`;

const LOGIN_ERRORS = Object.freeze({
  "authorization-declined":"GitHub did not authorize this sign-in. Start again and approve the app.",
  "browser-cookie":"The temporary sign-in cookie was missing. Use one browser tab, allow cookies for this site and retry.",
  "callback-invalid":"The sign-in response was incomplete. Start a new sign-in.",
  "state-invalid":"The sign-in attempt expired or was already used. Start again in a single tab.",
  "client-credentials":"GitHub rejected the OAuth client credentials. Verify the Cloudflare Client ID and Client Secret.",
  "redirect-uri":"The GitHub callback URL does not match the configured Worker URL.",
  "verification-code":"GitHub rejected the verification code. Start a fresh sign-in.",
  "unverified-email":"GitHub requires a verified primary email address.",
  "token-service":"The Worker could not send or complete its GitHub token request. Retry once.",
  "token-redirect":"GitHub returned an unexpected redirect. The Worker blocked it to protect credentials.",
  "token-response":"GitHub returned a response that was not valid JSON.",
  "identity-redirect":"GitHub identity verification returned an unexpected redirect. The Worker blocked it.",
  "token-exchange":"GitHub rejected the token exchange.",
  "token-format":"GitHub returned an unsupported token response.",
  "unexpected-scope":"GitHub granted unexpected permissions. Do not approve repository access.",
  "identity-service":"GitHub could not verify the account identity.",
  "account-mismatch":"The signed-in GitHub account is not authorized for this workspace.",
});
export function LOGIN_FAILED(reason) {
  const known=Object.hasOwn(LOGIN_ERRORS,reason);
  const text=known?LOGIN_ERRORS[reason]:"Sign-in did not complete. Start a new sign-in.";
  const code=known?reason:"unknown";
  return LOGIN.replace("<form action=", '<p role="alert" class="note">'+text+' (Code: '+code+')</p><form action=');
}

export const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Psyche · private workspace</title><link rel="stylesheet" href="/styles.css"><script defer src="/app.js"></script></head>
<body><aside><div class="brand">Psyche<span>.</span></div><p class="eyebrow">PRIVATE WORKSPACE</p>
<nav aria-label="Workspace"><a href="/" aria-current="page">Setup &amp; connection</a><span>Conversation</span><span>Voice</span><span>Initial memory</span><span>Memory review</span><span>Knowledge map</span><span>Session history</span></nav>
<div class="sidefoot"><p>Private POC · Synthetic connection test</p><form action="/auth/logout" method="post"><button class="logout" type="submit">Sign out</button></form><form action="/auth/logout-all" method="post"><button class="logout" type="submit">Sign out all devices</button></form></div></aside>
<main><header><span>PSYCHE / PERSONAL WORKSPACE</span><span class="verified">Authenticated</span></header>
<section class="intro"><p class="eyebrow">STEP 02 / PRIVATE CONNECTION</p><h1>Your private workspace</h1><p>Verify the connection to the computer running Psyche. No inbound port or purchased domain is needed. Conversation and credential entry remain disabled until later acceptance gates.</p></section>
<section class="panel"><h2>Connection status</h2><div class="line"><span>GitHub identity</span><strong class="ok">Passed</strong></div><div class="line"><span>Private Windows bridge</span><strong id="bridge-state">Checking…</strong></div><div class="line"><span>Round-trip test</span><strong id="ping-state">Not tested</strong></div><div class="line"><span>Model credentials</span><strong>Disabled</strong></div><div class="actions"><button id="refresh" type="button">Refresh status</button><button id="ping" class="primary" type="button" disabled>Run connection test</button></div><p id="status-note" class="note" role="status">Waiting for connection status.</p></section>
<section class="panel"><h2>Available providers</h2><div class="providers"><div>DeepSeek <small>API key</small></div><div>OpenAI / ChatGPT <small>API key</small></div><div>VIO <small>API key · Agent</small></div><div>TextGenHub.ChatGPT <small>Local browser session</small></div></div><button disabled>Provider setup not enabled yet</button></section>
<section class="boundary"><h2>Privacy boundary</h2><p>No personal data or model credentials are accepted by this deployment. Only authentication metadata, connection heartbeat timestamps and a random synthetic challenge are stored in Cloudflare. The public GitHub Pages demo is separate. This interface is not a clinical or emergency service.</p></section></main></body></html>`;

export const JS = `'use strict';
const $=id=>document.getElementById(id);
let busy=false, timer=null, stopped=false;
function report(text){$('status-note').textContent=text;}
async function call(path,options={}){
 const response=await fetch(path,{cache:'no-store',credentials:'same-origin',...options});
 if(response.status===403){stopped=true;clearTimeout(timer);location.replace('/');throw Error('Session expired.');}
 if(!response.ok)throw Error('Connection service unavailable. Refresh to retry.');
 return response.json();
}
async function refresh(){
 if(busy||stopped)return;
 busy=true;clearTimeout(timer);$('ping').disabled=true;
 try{
  const result=await call('/api/status');
  const bridge=result.backend;
  $('bridge-state').textContent=bridge.online?'Connected':'Offline';
  $('bridge-state').className=bridge.online?'ok':'';
  $('ping-state').textContent=({idle:'Not tested',pending:'Waiting for Windows',passed:'Passed',expired:'Expired'})[bridge.ping]||'Unknown';
  $('ping-state').className=bridge.ping==='passed'?'ok':'';
  $('ping').disabled=!bridge.online||bridge.ping==='pending';
  report(bridge.online?(bridge.ping==='passed'?'Synthetic round trip confirmed. Personal data remains disabled.':'Windows bridge is reachable. Run a synthetic round-trip test.'):'Start the Windows bridge. It reconnects automatically.');
 }catch(e){if(!stopped){$('bridge-state').textContent='Unavailable';$('bridge-state').className='';report(e.message);}}
 finally{busy=false;if(!stopped&&!document.hidden)timer=setTimeout(refresh,10000);}
}
$('refresh').addEventListener('click',refresh);
$('ping').addEventListener('click',async()=>{
 if(busy||stopped)return;
 busy=true;clearTimeout(timer);$('ping').disabled=true;
 try{await call('/api/bridge/ping',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});report('Waiting for Windows to acknowledge the synthetic challenge.');}
 catch(e){if(!stopped)report(e.message);}
 finally{busy=false;await refresh();}
});
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden)refresh();});
window.addEventListener('pagehide',()=>{stopped=true;clearTimeout(timer);});
refresh();`;

export const CSS = `*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;grid-template-columns:235px minmax(0,1fr);background:#101318;color:#e9edf1;font:15px/1.55 system-ui,sans-serif}
aside{background:#171c23;padding:28px 20px;border-right:1px solid #303b48;display:flex;flex-direction:column;gap:12px}.brand{font-weight:750;font-size:30px;letter-spacing:-1px}.brand span{color:#8ce2d2}
.eyebrow{font-size:11px;letter-spacing:1.6px;color:#8da0af;margin:0 0 20px}nav{display:grid;gap:6px}nav a,nav span{padding:9px 10px;border-radius:10px}nav span{color:#8492a1}nav a{color:#b9f1e4;background:#293c3d;text-decoration:none}.sidefoot{margin-top:auto;color:#a5b3c0;font-size:13px}.logout{color:#a7e4d8;background:none;border:0;padding:4px 0;margin:0}
main{width:100%;max-width:950px;padding:34px 42px;margin:auto;align-self:start}header{display:flex;justify-content:space-between;align-items:center;gap:12px;font-size:12px;letter-spacing:.5px;color:#a7e4d8;margin-bottom:42px}.verified{border:1px solid #44645f;padding:5px 12px;border-radius:20px}.intro h1,h1{font-size:38px;line-height:1.12;letter-spacing:-1.6px;margin:0 0 10px}.intro p,.login-panel p{max-width:650px;color:#b4c1ce}.intro .eyebrow{color:#8da0af}.panel{padding:22px;border:1px solid #303b48;background:#191f27;border-radius:18px;margin:18px 0}h2{font-size:19px;margin:0 0 14px}.line{display:flex;justify-content:space-between;align-items:center;gap:14px;padding:12px 0;border-bottom:1px solid #303b48;color:#b4c1ce}.line strong{font-size:13px;color:#d4dbe2;text-align:right}.line .ok{color:#a7e4d8}.note,.boundary p{font-size:13px;color:#a5b3c0}.providers{display:grid;grid-template-columns:1fr 1fr;gap:10px}.providers div{border:1px solid #3e4c59;background:#202832;border-radius:10px;padding:12px}.providers small{display:block;color:#a5b3c0;font-size:12px}button{background:#29343e;color:#e9edf1;border:1px solid #3e4c59;border-radius:10px;padding:10px 16px;font:inherit;margin-top:12px;cursor:pointer}button:disabled{opacity:.5;cursor:default}button:focus-visible,a:focus-visible{outline:2px solid #8ce2d2;outline-offset:3px}.primary{background:#a7e4d8;color:#14251f;font-weight:650}.actions{display:flex;flex-wrap:wrap;gap:10px}.boundary{padding:10px 2px}.boundary h2{font-size:16px}.login{display:flex;align-items:center;justify-content:center}.login-main{max-width:550px;margin:auto}.login-panel{padding:34px}.login-panel button{width:100%}.login-panel .brand{margin-bottom:3px}
@media(max-width:720px){body{display:block}body.login{display:flex}aside{padding:12px 18px;border-right:0;border-bottom:1px solid #303b48;gap:3px}.brand{font-size:24px}aside .eyebrow{margin-bottom:4px}nav{display:none}.sidefoot{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px}.sidefoot p{margin:4px 0;width:100%}main{padding:24px 18px}header{margin-bottom:30px}.intro h1,h1{font-size:30px}.providers{grid-template-columns:1fr}.panel{padding:16px}.login-panel{padding:24px}}`;
