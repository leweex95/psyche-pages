// One ephemeral voice connection. Only ciphertext is forwarded; no audio
// is written to Durable Object storage. Hibernation attachments contain
// connection metadata, not content or pairing keys.
import {validId} from "./relay.mjs";
const MAX_PACKET=65536, MAX_MS=15*60*1000, MAX_MESSAGES=24000;
const close=(socket,code=1000)=>{try{socket.close(code,"Voice connection closed");}catch{}};
export class VoiceRelay {
 constructor(state,sql,owner){this.state=state;this.sql=sql;this.owner=owner;}
 row(q,...args){return this.sql.exec(q,...args).toArray()[0]||null;}
 sockets(){return this.state.getWebSockets?.()||[];}
 metadata(socket){try{return socket.deserializeAttachment();}catch{return null;}}
 session(token,now){return this.row("SELECT expires FROM sessions WHERE token=? AND owner=? AND expires>?",token,this.owner,now);}
 closePair(id,code=1000){for(const s of this.sockets())if(this.metadata(s)?.id===id)close(s,code);}
 revoke(now=Date.now()){for(const s of this.sockets()){const a=this.metadata(s);if(!a||a.expires<=now||!this.session(a.session,now))close(s,1008);}}
 open(request,id,role,session,now){
  if(!validId(id)||request.headers.get("Upgrade")?.toLowerCase()!=="websocket"||typeof WebSocketPair==="undefined"||!this.state.acceptWebSocket)return new Response("Voice unavailable",{status:400});
  this.revoke(now);
  const existing=this.sockets().filter(s=>s.readyState===1);
  let attached;
  if(role==="backend"){
   if(existing.length)return new Response("Voice busy",{status:409});
   const job=this.row("SELECT session,expires,state FROM remote_jobs WHERE id=? AND state='claimed' AND expires>?",id,now);
   const owner=job&&this.session(job.session,now);
   if(!owner)return new Response("Voice authorization unavailable",{status:403});
   attached={id,role,session:job.session,expires:Math.min(owner.expires,now+MAX_MS),joinBy:now+45000,lastCheck:now,window:now,count:0,total:0};
  }else{
   const backend=existing.find(s=>{const a=this.metadata(s);return a?.id===id&&!a.cancelled&&a.role==="backend"&&a.session===session&&a.joinBy>now;});
   if(!backend||existing.length!==1||!this.session(session,now))return new Response("Voice peer unavailable",{status:409});
   const a=this.metadata(backend);
   attached={...a,role:"browser",lastCheck:now,window:now,count:0,total:0};
  }
  const pair=new WebSocketPair();const client=pair[0],server=pair[1];
  this.state.acceptWebSocket(server,["voice-"+role]);server.serializeAttachment(attached);
  if(role==="browser"){
   const backend=existing[0];backend.send("ready");server.send("ready");
  }
  return new Response(null,{status:101,webSocket:client});
 }
 message(socket,data){
  const a=this.metadata(socket),now=Date.now();
  if(!a||a.cancelled||a.expires<=now||!(data instanceof ArrayBuffer)||data.byteLength<36||data.byteLength>MAX_PACKET){if(a)this.closePair(a.id,1008);else close(socket,1008);return;}
  if(now-a.lastCheck>=5000){if(!this.session(a.session,now)){this.closePair(a.id,1008);return;}a.lastCheck=now;}
  if(now-a.window>=1000){a.window=now;a.count=0;}
  a.count++;a.total++;
  if(a.count>40||a.total>MAX_MESSAGES){this.closePair(a.id,1008);return;}
  socket.serializeAttachment(a);
  const peer=this.sockets().find(s=>{const b=this.metadata(s);return s.readyState===1&&b?.id===a.id&&b.role!==a.role&&b.session===a.session;});
  if(!peer){this.closePair(a.id,1008);return;}
  try{peer.send(data);}catch{this.closePair(a.id,1011);}
 }
 cancel(session,body,now){
  if(!body||typeof body!=="object"||Object.keys(body).length!==1||!validId(body.id))return [400,{error:"Invalid voice cancellation."}];
  if(!this.session(session,now))return [403,{error:"Session expired."}];
  // Only the owning browser session may abandon its preparation or socket.
  this.sql.exec("DELETE FROM remote_jobs WHERE id=? AND session=?",body.id,session);
  for(const s of this.sockets()){
   const a=this.metadata(s);
   if(a?.id===body.id&&a.session===session){
    // Reject rejoin and forwarding immediately, even while the transport
    // is still finishing its WebSocket close handshake.
    s.serializeAttachment({...a,cancelled:true});
    close(s,1008);
   }
  }
  return [200,{accepted:true}];
 }
 disconnect(socket){const a=this.metadata(socket);if(a)this.closePair(a.id);else close(socket);}
}
