// Test-only Worker entrypoint. NEVER deploy. Runs the exact production OAuth
// callback and constructs real native workerd Requests, then replaces network
// I/O with synthetic GitHub responses. No OAuth secrets leave the test process.
import worker,{Control as ProductionControl} from "./worker.mjs";

export class Control extends ProductionControl {
  constructor(state,env) {
    super(state,env,async(url,options)=>{
      // This constructor runs in the actual workerd compatibility environment:
      // unsupported redirect modes fail here, not in Node's fetch mock.
      const request=new Request(url,options);
      if(request.redirect!=="manual")throw Error("Unsafe redirect mode");
      if(url==="https://github.com/login/oauth/access_token") {
        const form=await request.formData();
        if(request.method!=="POST"||form.get("code")!=="synthetic_code"||
           form.get("client_id")!==env.GITHUB_CLIENT_ID||
           form.get("client_secret")!==env.GITHUB_CLIENT_SECRET||
           !/^[A-Za-z0-9_-]{43}$/.test(form.get("code_verifier")||"")||
           form.get("redirect_uri")!==env.PSYCHE_ORIGIN+"/auth/callback"||
           request.headers.get("Accept")!=="application/json")throw Error("Invalid synthetic exchange request");
        return Response.json({access_token:"gho_fixtureToken",scope:"",token_type:"bearer"});
      }
      if(url==="https://api.github.com/user") {
        if(request.headers.get("Authorization")!=="Bearer gho_fixtureToken")throw Error("Invalid synthetic token");
        return Response.json({id:123456});
      }
      throw Error("Unexpected request");
    });
  }
}
export default worker;
