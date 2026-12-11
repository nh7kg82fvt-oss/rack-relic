'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {readWebsiteAvailability}=require('../server/rack_website_availability.cjs');
const {createTestAdminRuntime}=require('../server/test_admin_runtime.cjs');
const {TEST_ENVIRONMENTS}=require('../server/test_environment_registry.cjs');
const SITE='https://www.rackrelic.com/',A=TEST_ENVIRONMENTS.acceptance;
const NOW=Date.now(),OP='11111111-1111-4111-8111-111111111111',OTHER='22222222-2222-4222-8222-222222222222';
const html=(overrides={})=>({status:200,url:SITE,redirected:false,headers:new Headers({'content-type':'text/html; charset=utf-8',age:'300'}),...overrides});
test('only HEADs the exact public homepage without credentials or redirects, and accepts a reachable cached homepage',async()=>{
 let calls=0;
 const r=await readWebsiteAvailability({clock:()=>NOW,fetchImpl:async(url,options)=>{
  ++calls;assert.equal(url,SITE);assert.equal(options.method,'HEAD');
  assert.equal(options.credentials,'omit');assert.equal(options.redirect,'manual');
  assert.ok(options.signal instanceof AbortSignal);assert.equal(options.headers,undefined);
  assert.equal(options.body,undefined);return html();
 }});
 assert.equal(calls,1);
 assert.deepEqual(r,{state:'reachable',checkedAt:new Date(NOW).toISOString()});
});
test('redirects, wrong MIME/URL and HTTP errors never imply reachability or cause a second request',async()=>{
 for(const response of [
  html({status:307,headers:new Headers({location:'https://untrusted.invalid/'})}),html({status:503}),html({status:403}),
  html({redirected:true}),html({url:'https://untrusted.invalid/'}),html({headers:new Headers({'content-type':'text/plain'})})
 ]){
  let calls=0;const r=await readWebsiteAvailability({fetchImpl:async()=>{++calls;return response;}});
  assert.equal(calls,1);
  assert.equal(r.state,'unexpected_response');
 }
});
test('network errors and a bounded stalled request remain unknown',async()=>{
 assert.equal((await readWebsiteAvailability({fetchImpl:async()=>{throw Error('fixture failure');}})).state,'unknown');
 const hold=setTimeout(()=>{},3500);
 try{
  const started=Date.now();
  const r=await readWebsiteAvailability({fetchImpl:(_,options)=>new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}))});
  assert.equal(r.state,'unknown');assert.ok(Date.now()-started<3100,'request is time bounded');
 }finally{clearTimeout(hold);}
});
function options({command=true,production=false,deny=false}={}){
 const env={VERCEL_ENV:production?'production':'preview',VERCEL_GIT_COMMIT_REF:A.branch,RACK_RELIC_TEST_ADMIN_OVERVIEW_ENABLED:'true',
   RACK_RELIC_TEST_SUPABASE_URL:A.projectUrl,RACK_RELIC_TEST_STRIPE_ACCOUNT:A.accountId,RACK_RELIC_TEST_ADMIN_OWNER_ID:OP,
   RACK_RELIC_TEST_SUPABASE_SERVER_KEY:'sb_secret_fixture_only_no_network_12345',RACK_RELIC_TEST_MEMBER_IDS:OP+','+OTHER,RACK_RELIC_TEST_REFUND_OPERATOR_IDS:OP,RACK_RELIC_TEST_REFUNDS_ENABLED:'true',RACK_RELIC_TEST_REFUND_REQUESTS_ENABLED:'true'};
 const commandSession=command?{config:{},resolve:async()=>{if(deny)throw Object.assign(Error('fixture'),{status:403});return {access:'owner-fixture-only',sessionRef:'fixture-session-ref'};}}:null;
 return {env,commandSession,clock:()=>NOW};
}
test('legacy, unauthenticated, and production entry points cannot trigger a homepage probe',async()=>{
 for(const [check,status]of [[{command:false},403],[{deny:true},403],[{production:true},404]]){
  let calls=0;const runtime=createTestAdminRuntime({...options(check),fetchImpl:async()=>{++calls;throw Error('no request expected');}});
  const res={setHeader(){},end(){}};
  await runtime({url:'/api/command-center?action=overview',method:'GET',headers:{}},res);
  assert.equal(res.statusCode,status);
  assert.equal(calls,0);
 }
});

test('Shippo action is limited to one explicit same-origin owner request, without checkout or order access',async()=>{
 const safeHeader={'sec-fetch-site':'same-origin','x-rack-shippo-check':'owner-click-v1'};
 const shippo='https://api.goshippo.com/tracks/shippo/SHIPPO_TRANSIT';
 const period=Math.floor(NOW/1000);
 const token='fixture.'+Buffer.from(JSON.stringify({iss:A.projectUrl+'/auth/v1',sub:OP,aud:'authenticated',
   role:'authenticated',is_anonymous:false,session_id:OTHER,exp:period+600,iat:period-1})).toString('base64url')+'.fixture';
 const secret='shippo_test_FICTIONALkey';
 for(const [name,expected,changes] of [
  ['production',404,{production:true}],['legacy',404,{command:false}],['no key',404,{key:''}],
  ['no owner button',403,{header:{}}],['cross-site',403,{header:{...safeHeader,'sec-fetch-site':'cross-site'}}],
  ['no permissions',403,{deny:true}],['not owner',403,{actor:OTHER}],['wrong method',405,{method:'POST'}],
  ['query overrides rejected',400,{suffix:'&tracking=notAllowed'}],['live result rejected',502,{live:true}],['test confirmed',200,{}]
 ]){
  const raw=options(changes), calls=[];
  raw.env.RACK_PRACTICE_SHIPPO_TEST_KEY=changes.key??secret;
  if(raw.commandSession&&!changes.deny)raw.commandSession={config:{},resolve:async()=>({access:token,sessionRef:OTHER})};
  const respond=(url,value)=>{const r=Response.json(value,{headers:{date:new Date(NOW).toUTCString(),'cache-control':'no-store'}});Object.defineProperty(r,'url',{value:url});return r;};
  const runtime=createTestAdminRuntime({...raw,fetchImpl:async(url,init)=>{
   calls.push([url,init.method]);
   if(url===A.projectUrl+'/auth/v1/user')return respond(url,{id:changes.actor??OP,aud:'authenticated',role:'authenticated',is_anonymous:false,email:'fixture@example.invalid'});
   if(url.endsWith('/rr_test_command_owner_session')){const b=JSON.parse(init.body);return respond(url,{version:'rr-command-owner-session-v1',ownerId:OP,sessionId:OTHER,tokenExp:period+600,accepted:true,nonce:b.p_nonce,observedAt:NOW});}
   assert.equal(url,shippo);assert.equal(init.method,'GET');assert.equal(init.headers.Authorization,'ShippoToken '+secret);assert.equal(init.body,undefined);
   return respond(url,{test:!changes.live,carrier:'shippo',tracking_number:'SHIPPO_TRANSIT',tracking_status:{status:'TRANSIT'}});
  }});
  const res={body:'',headers:{},setHeader(k,v){this.headers[k]=v;},end(s){this.body=s;}};
  await runtime({url:'/api/command-center?action=shippo-check'+(changes.suffix||''),method:changes.method||'GET',headers:changes.header??safeHeader},res);
  assert.equal(res.statusCode,expected,name);
  const providerCalls=calls.filter(([u])=>u===shippo);
  assert.equal(providerCalls.length,[200,502].includes(expected)?1:0,name);
  assert.ok(!calls.some(([u])=>u===SITE||u.includes('admin_overview')),name);
  assert.ok(!res.body.includes(secret)&&!res.body.includes('tracking_number'),name);
  if(expected===200)assert.deepEqual(JSON.parse(res.body),{test:true,mode:'mock_tracking_probe',status:'TRANSIT'});
 }
});
