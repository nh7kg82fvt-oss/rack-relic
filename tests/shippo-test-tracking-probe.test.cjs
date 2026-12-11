'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {probeShippoTestTracking}=require('../server/shippo_test_tracking_probe.cjs');
const testKey='shippo_test_Fictional123';
const sample={test:true,carrier:'shippo',tracking_number:'SHIPPO_TRANSIT',tracking_status:{status:'TRANSIT',status_details:'do not return'},address_from:{secret:'do not return'}};
const json=v=>Response.json(v);
test('fixed vendor mock uses authenticated GET only and returns three inert fields',async()=>{
 let count=0;
 const value=await probeShippoTestTracking({testKey,fetchImpl:async(url,init)=>{
  ++count;
  assert.equal(url,'https://api.goshippo.com/tracks/shippo/SHIPPO_TRANSIT');
  assert.equal(init.method,'GET');assert.equal(init.body,undefined);
  assert.equal(init.headers.Authorization,'ShippoToken '+testKey);
  assert.equal(init.redirect,'error');assert.equal(init.cache,'no-store');
  assert.equal(init.signal.aborted,false);
  return json(sample);
 }});
 assert.deepEqual(value,{test:true,mode:'mock_tracking_probe',status:'TRANSIT'});
 assert.equal(count,1);assert.ok(Object.isFrozen(value));
});
test('untrusted credentials are rejected before network',async()=>{
 for(const key of [null,'shippo_live_Fictional','shippo_test_',testKey+'\n',' '+testKey])await assert.rejects(probeShippoTestTracking({testKey:key,fetchImpl:()=>assert.fail('no fetch')}),/could not be verified/);
});
test('false/missing test flag, wrong carrier, ID or status, malformed JSON and wrong HTTP shape all fail closed',async()=>{
 for(const response of [
  json({...sample,test:false}),json({...sample,test:undefined}),json({...sample,carrier:'usps'}),
  json({...sample,tracking_number:'SHIPPO_DELIVERED'}),json({...sample,tracking_status:{status:'DELIVERED'}}),
  json({...sample,tracking_status:'TRANSIT'}),json([sample]),new Response('{',{headers:{'content-type':'application/json'}}),
  Response.redirect('https://example.invalid/'),new Response(JSON.stringify(sample)),
  new Response(JSON.stringify(sample),{status:429,headers:{'content-type':'application/json'}}),
 ])await assert.rejects(probeShippoTestTracking({testKey,fetchImpl:async()=>response}),/could not be verified/);
});
test('oversized declared and streaming bodies fail without a second call',async()=>{
 for(const r of [new Response('x',{headers:{'content-type':'application/json','content-length':'30000'}}),
  new Response(new Uint8Array(30000),{headers:{'content-type':'application/json'}})]){
   let n=0;await assert.rejects(probeShippoTestTracking({testKey,fetchImpl:async()=>{++n;return r;}}));assert.equal(n,1);
 }
});
test('request and streaming deadlines abort with no token or raw payload in error',async()=>{
 let signal,streamCancelled=false;
 await assert.rejects(probeShippoTestTracking({testKey,timeoutMs:10,fetchImpl:(_url,init)=>{signal=init.signal;return new Promise(()=>{});}}),{message:'Shippo mock tracking could not be verified.'});
 assert.ok(signal.aborted);
 const stream=new ReadableStream({pull:()=>new Promise(()=>{}),cancel(){streamCancelled=true;}});
 await assert.rejects(probeShippoTestTracking({testKey,timeoutMs:10,fetchImpl:async()=>new Response(stream,{headers:{'content-type':'application/json'}})}));
 assert.ok(streamCancelled);
});
