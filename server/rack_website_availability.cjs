'use strict';
const URL='https://www.rackrelic.com/';
const LIMIT_MS=1500;
async function readWebsiteAvailability({fetchImpl=globalThis.fetch,clock=Date.now}={}){
 const result=(state)=>({state,checkedAt:new Date(clock()).toISOString()});
 try{
  // The public homepage is the only target. Never forward a browser request,
  // private credentials, provider headers, or a redirect to another URL.
  const response=await fetchImpl(URL,{method:'HEAD',redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(LIMIT_MS)});
  if(response?.status===200&&response.redirected===false&&response.url===URL&&/^text\/html(?:\s*;|\s*$)/i.test(response.headers?.get('content-type')||''))return result('reachable');
  return result('unexpected_response');
 }catch{return result('unknown');}
}
module.exports={readWebsiteAvailability};
