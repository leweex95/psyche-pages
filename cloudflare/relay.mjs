// Opaque bounded relay. Never decode or log encrypted workspace payloads.
const MAX_PACKET=950000;
const ID=/^[A-Za-z0-9_-]{43}$/;
const NONCE=/^[A-Za-z0-9_-]{16}$/;
const CIPHER=/^[A-Za-z0-9_-]+$/;
const AGE=300000;
export const REMOTE_LEASE=35000;
const keys=(v,k)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join(",")===k.slice().sort().join(",");
export function validPacket(p) {
  return keys(p,["nonce","cipher"])&&typeof p.nonce==="string"&&NONCE.test(p.nonce)&&
    typeof p.cipher==="string"&&p.cipher.length>=22&&p.cipher.length<=MAX_PACKET&&CIPHER.test(p.cipher);
}
export function validId(id){return typeof id==="string"&&ID.test(id);}
export function validExpiry(value,now){return Number.isSafeInteger(value)&&value>now+1000&&value<=now+AGE+5000;}

export class RemoteRelay {
  constructor(storage,sql,owner) {
    this.storage=storage;
    this.sql=sql;
    this.owner=owner;
    sql.exec("CREATE TABLE IF NOT EXISTS remote_lease (singleton INTEGER PRIMARY KEY CHECK(singleton=1), seen INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS remote_jobs (id TEXT PRIMARY KEY, session TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL, nonce TEXT, cipher TEXT, response_nonce TEXT, response_cipher TEXT)");
  }
  row(q,...args){return this.sql.exec(q,...args).toArray()[0]||null;}
  prune(now){
    this.sql.exec("DELETE FROM remote_jobs WHERE expires<=? OR session NOT IN (SELECT token FROM sessions WHERE owner=? AND expires>?)",now,this.owner,now);
  }
  async alarm(){
    this.prune(Date.now());
    const next=this.row("SELECT MIN(expires) AS expiry FROM remote_jobs")?.expiry;
    if(next!==null&&next!==undefined)await this.storage.setAlarm(next+100);
  }
  online(now){
    const row=this.row("SELECT seen FROM remote_lease WHERE singleton=1");
    return !!row&&now-row.seen>=0&&now-row.seen<REMOTE_LEASE;
  }
  async submit(session,body,now){
    if(!keys(body,["id","expires","packet"])||!validId(body.id)||!validExpiry(body.expires,now)||!validPacket(body.packet))return [400,{error:"Invalid encrypted request."}];
    this.prune(now);
    if(!this.row("SELECT token FROM sessions WHERE token=? AND owner=? AND expires>?",session,this.owner,now))return [403,{error:"Session expired."}];
    if(!this.online(now))return [503,{error:"Paired Windows workspace is offline."}];
    if(this.row("SELECT COUNT(*) AS n FROM remote_jobs WHERE state IN ('queued','claimed')").n>0)return [409,{error:"Another workspace operation is pending. Refresh before retrying."}];
    if(this.row("SELECT COUNT(*) AS n FROM remote_jobs").n>=12)return [429,{error:"Too many pending results. Retry after expiry."}];
    if(this.row("SELECT id FROM remote_jobs WHERE id=?",body.id))return [409,{error:"Duplicate request."}];
    // Schedule cleanup before accepting ciphertext. A failed alarm write must
    // not leave newly accepted data with no expiry cleanup.
    if(typeof this.storage.setAlarm==="function"){
      const existing=await this.storage.getAlarm();
      if(existing===null||existing>body.expires+100)await this.storage.setAlarm(body.expires+100);
    }
    const current=Date.now();this.prune(current);
    if(!validExpiry(body.expires,current)||!this.row("SELECT token FROM sessions WHERE token=? AND owner=? AND expires>?",session,this.owner,current))return [403,{error:"Session or request expired."}];
    if(!this.online(current))return [503,{error:"Paired Windows workspace is offline."}];
    if(this.row("SELECT COUNT(*) AS n FROM remote_jobs WHERE state IN ('queued','claimed')").n>0||this.row("SELECT id FROM remote_jobs WHERE id=?",body.id))return [409,{error:"Another operation is pending."}];
    if(this.row("SELECT COUNT(*) AS n FROM remote_jobs").n>=12)return [429,{error:"Too many pending results."}];
    this.sql.exec("INSERT INTO remote_jobs(id,session,expires,state,nonce,cipher) VALUES(?,?,?,'queued',?,?)",body.id,session,body.expires,body.packet.nonce,body.packet.cipher);
    return [202,{accepted:true}];
  }
  result(session,body,now){
    if(!keys(body,["id"])||!validId(body.id))return [400,{error:"Invalid result request."}];
    this.prune(now);
    const row=this.row("SELECT state,expires,response_nonce,response_cipher FROM remote_jobs WHERE id=? AND session=?",body.id,session);
    if(!row)return [404,{error:"Request expired or unavailable. Refresh local state before retrying."}];
    if(row.state!=="done")return [200,{state:row.state}];
    return [200,{state:"done",expires:row.expires,packet:{nonce:row.response_nonce,cipher:row.response_cipher}}];
  }
  consume(session,body,now){
    if(!keys(body,["id"])||!validId(body.id))return [400,{error:"Invalid result request."}];
    this.prune(now);
    this.sql.exec("DELETE FROM remote_jobs WHERE id=? AND session=? AND state='done'",body.id,session);
    return [200,{accepted:true}];
  }
  poll(body,now){
    if(!keys(body,["protocol","busy"])||body.protocol!==2||typeof body.busy!=="boolean")return [400,{error:"Invalid workspace poll."}];
    this.prune(now);
    this.sql.exec("INSERT INTO remote_lease(singleton,seen) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET seen=excluded.seen",now);
    this.sql.exec("INSERT INTO bridge(singleton,seen) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET seen=excluded.seen",now);
    const ping=this.row("SELECT ping,expires,acknowledged FROM bridge WHERE singleton=1");
    const command=ping?.ping&&ping.expires>now&&!ping.acknowledged?{op:"ping",id:ping.ping}:null;
    let job=null;
    if(!body.busy){
      // Atomic claim; do not redeliver a claimed operation after a disconnect.
      // Windows persists the request ID before performing any mutation.
      const row=this.row("UPDATE remote_jobs SET state='claimed' WHERE id=(SELECT id FROM remote_jobs WHERE state='queued' ORDER BY expires LIMIT 1) RETURNING id,expires,nonce,cipher");
      if(row){
        job={id:row.id,expires:row.expires,packet:{nonce:row.nonce,cipher:row.cipher}};
        this.sql.exec("UPDATE remote_jobs SET nonce=NULL,cipher=NULL WHERE id=?",row.id);
      }
    }
    return [200,{protocol:2,command,job}];
  }
  complete(body,now){
    if(!keys(body,["protocol","id","expires","packet"])||body.protocol!==2||!validId(body.id)||!Number.isSafeInteger(body.expires)||!validPacket(body.packet))return [400,{error:"Invalid encrypted response."}];
    this.prune(now);
    const row=this.row("SELECT state,expires,response_nonce,response_cipher FROM remote_jobs WHERE id=?",body.id);
    if(!row||row.expires!==body.expires||!["claimed","done"].includes(row.state))return [409,{error:"Request expired or revoked."}];
    if(row.state==="done"){
      if(row.response_nonce!==body.packet.nonce||row.response_cipher!==body.packet.cipher)return [409,{error:"Response already recorded."}];
      return [200,{protocol:2,accepted:true}];
    }
    this.sql.exec("UPDATE remote_jobs SET state='done',response_nonce=?,response_cipher=? WHERE id=?",body.packet.nonce,body.packet.cipher,body.id);
    return [200,{protocol:2,accepted:true}];
  }
}
