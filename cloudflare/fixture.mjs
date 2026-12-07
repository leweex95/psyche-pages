// Test-only adapter. Not imported by the deployed Worker.
import { DatabaseSync } from "node:sqlite";
import worker, { Control } from "./worker.mjs";

export const origin = "https://psyche-private.fixture.workers.dev";
export const fixtureEnv = Object.freeze({
  PSYCHE_ORIGIN:origin,PSYCHE_GITHUB_USER_ID:"123456",
  GITHUB_CLIENT_ID:"fixtureClient",GITHUB_CLIENT_SECRET:"fixture-not-a-real-secret",
  PSYCHE_BRIDGE_TOKEN:"B".repeat(43),
});
export const authCookie = "__Host-psyche_session";
export const oauthCookie = "__Host-psyche_oauth";
export const cookieValue=(response,name)=>{
  const raw=response.headers.getSetCookie().find(x=>x.startsWith(name+"="));
  return raw?.split(";")[0]||"";
};
export const req=(path,options={})=>new Request(origin+path,options);

export function fixture(overrides={}) {
  const db=new DatabaseSync(":memory:");
  const sql={exec(query,...args){
    const stmt=db.prepare(query);
    const rows=stmt.columns().length?stmt.all(...args):(stmt.run(...args),[]);
    return {toArray:()=>rows};
  }};
  const calls=[];
  const data={id:123456,scope:"",failure:null,tokenError:null,tokenStatus:200,identityStatus:200,expiring:false,tokenRaw:null};
  const githubFetch=async(url,options)=>{
    calls.push({url,options});
    if(data.failure)throw Error(data.failure);
    if(options.redirect!=="manual")throw Error("Unsupported redirect mode");
    if(url==="https://github.com/login/oauth/access_token" && data.tokenRaw!==null)return new Response(data.tokenRaw,{status:data.tokenStatus});
    if(url==="https://github.com/login/oauth/access_token")return Response.json({
      ...(data.tokenError?{error:data.tokenError,error_description:"synthetic-private-marker"}:{access_token:"gho_fixtureToken",scope:data.scope,token_type:"bearer",...(data.expiring?{expires_in:28800,refresh_token:"ghr_fixtureNeverStore",refresh_token_expires_in:15897600}:{})}),
    },{status:data.tokenStatus});
    if(url==="https://api.github.com/user")return Response.json({id:data.id,login:"fixture"},{status:data.identityStatus});
    throw Error("Unexpected upstream");
  };
  const env={...fixtureEnv,...overrides};
  const control=new Control({storage:{sql}},env,githubFetch);
  env.CONTROL={idFromName:()=>1,get:()=>({fetch:r=>control.fetch(r)})};
  const request=(path,options={})=>worker.fetch(req(path,options),env);
  const post=(path,body,headers={})=>request(path,{method:"POST",headers:{Origin:origin,"Content-Type":"application/json",...headers},body:JSON.stringify(body)});
  const agent=(path,body,headers={})=>request(path,{method:"POST",headers:{Authorization:"Bearer "+env.PSYCHE_BRIDGE_TOKEN,"Content-Type":"application/json",...headers},body:JSON.stringify(body)});
  async function begin(){
    const response=await request("/auth/login",{method:"POST",headers:{Origin:origin}});
    const url=new URL(response.headers.get("Location"));
    return {response,url,binding:cookieValue(response,oauthCookie),state:url.searchParams.get("state")};
  }
  async function finish(tx,headers={},extra=""){
    return request("/auth/callback?code=synthetic_code&state="+tx.state+extra,{headers:{Cookie:tx.binding,...headers}});
  }
  async function login(){
    const tx=await begin();
    const response=await finish(tx);
    return cookieValue(response,authCookie);
  }
  return {db,env,control,calls,data,request,post,agent,begin,finish,login};
}
