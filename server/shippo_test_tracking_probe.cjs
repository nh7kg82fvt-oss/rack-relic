'use strict';

const ENDPOINT='https://api.goshippo.com/tracks/shippo/SHIPPO_TRANSIT';
const MAX_BYTES=24*1024, MAX_TIMEOUT_MS=5000;
const result=Object.freeze({test:true,mode:'mock_tracking_probe',status:'TRANSIT'});
const unavailable=()=>Error('Shippo mock tracking could not be verified.');
function record(value){return value!==null&&typeof value==='object'&&!Array.isArray(value);}

// Server-only fixed diagnostic. Its caller must independently enforce the
// exact preview origin, owner session, opt-in flag and explicit invocation.
// Never use its result as an order event or persist it to tracking_current.
async function probeShippoTestTracking({testKey,fetchImpl=globalThis.fetch,timeoutMs=MAX_TIMEOUT_MS}={}){
 if(typeof testKey!=='string'||!/^shippo_test_[A-Za-z0-9]{1,128}$/.test(testKey)||typeof fetchImpl!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>MAX_TIMEOUT_MS)throw unavailable();
 const controller=new AbortController();
 let timer,reader,complete=false,bytes=new Uint8Array(MAX_BYTES);
 async function request(){
  const response=await fetchImpl(ENDPOINT,{
   method:'GET',redirect:'error',cache:'no-store',signal:controller.signal,
   headers:{Authorization:'ShippoToken '+testKey,Accept:'application/json','SHIPPO-API-VERSION':'2018-02-08'},
  });
  if(controller.signal.aborted||response?.status!==200||response.redirected!==false||response.url&&response.url!==ENDPOINT)throw unavailable();
  const contentType=response.headers?.get('content-type');
  if(!contentType||contentType.split(';',1)[0].trim().toLowerCase()!=='application/json')throw unavailable();
  const length=response.headers.get('content-length');
  if(length!==null&&(!/^\d+$/.test(length)||Number(length)>MAX_BYTES))throw unavailable();
  if(!response.body?.getReader)throw unavailable();
  reader=response.body.getReader();let offset=0;
  for(;;){
   const part=await reader.read();
   if(controller.signal.aborted)throw unavailable();
   if(part.done){complete=true;break;}
   if(!(part.value instanceof Uint8Array)||offset+part.value.byteLength>MAX_BYTES)throw unavailable();
   bytes.set(part.value,offset);offset+=part.value.byteLength;
  }
  const payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
  if(!record(payload)||payload.test!==true||payload.carrier!=='shippo'||payload.tracking_number!=='SHIPPO_TRANSIT'||!record(payload.tracking_status)||payload.tracking_status.status!=='TRANSIT')throw unavailable();
  return result;
 }
 try{
  const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(unavailable());},timeoutMs);});
  return await Promise.race([request(),deadline]);
 }catch{throw unavailable();}
 finally{
  clearTimeout(timer);
  if(reader&&!complete)try{void reader.cancel().catch(()=>{});}catch{}
  controller.abort();bytes.fill(0);
 }
}
module.exports=Object.freeze({probeShippoTestTracking});
