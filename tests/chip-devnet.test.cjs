'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {createDevnetHandler,verifyTransfer} = require('../server/chip_devnet.cjs');
const ticket = require('../server/chip_sneakers.json');
const bytes = Buffer.from('fake transaction with no signatures');
const fixture = {...ticket, hash:createHash('sha256').update(bytes).digest('hex')};
const host = 'preview.vercel.app';
const env = {
  VERCEL_ENV:'preview', VERCEL_URL:host, VERCEL_GIT_COMMIT_REF:'chip-rewards-practice-and-reversals',
  CHIP_DEVNET_ORDER_V1:bytes.toString('base64')
};
const headers = {host, origin:'https://'+host, 'sec-fetch-site':'same-origin','x-chip-practice':'sneakers-01'};
const valid = {headers, method:'POST', url:'/api/chip-devnet'};
const genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const token = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const ready = {value:[null]};
const settled = {value:[{slot:42,err:null,confirmationStatus:'finalized'}]};
function proof() {
  const {accounts,owners,mint,signature,nonce,memo} = fixture;
  const accountKeys = Object.values(accounts).map(pubkey=>({pubkey}));
  const mintInfo = value => ({amount:String(BigInt(value)*1000000n),decimals:6});
  const balances = amounts => Object.keys(accounts).map((k,i)=>({
    accountIndex:i,mint,owner:owners[k],uiTokenAmount:mintInfo(amounts[i])
  }));
  const move = k=>({programId:token,parsed:{type:'transferChecked',info:{
    mint,source:accounts.rewards,destination:accounts[k],authority:owners.rewards,tokenAmount:mintInfo(50)
  }}});
  return {slot:42,transaction:{signatures:[signature],message:{accountKeys,instructions:[
    {parsed:{type:'advanceNonce',info:{nonceAccount:nonce}}},move('buyer'),move('seller'),{parsed:memo}
  ]}},meta:{err:null,preTokenBalances:balances([1000,5,10]),postTokenBalances:balances([900,55,60])}};
}
function setup(answers={}, settings=env) {
  const calls=[];
  const handler=createDevnetHandler(settings,fixture,async(url,opts)=>{
    assert.equal(url,'https://api.devnet.solana.com');
    const {method,params}=JSON.parse(opts.body);
    calls.push(method);
    if (method==='sendTransaction') assert.equal(params[0],env.CHIP_DEVNET_ORDER_V1);
    const result = ({getGenesisHash:genesis,getSignatureStatuses:ready,
      sendTransaction:fixture.signature,getTransaction:proof(),...answers})[method];
    return {ok:true,json:async()=>({result,id:1})};
  });
  async function request(req=valid) {
    const res={setHeader(){},end(data){this.body=JSON.parse(data);}};
    await handler(req,res);
    assert(!JSON.stringify(res.body).includes(env.CHIP_DEVNET_ORDER_V1));
    return res;
  }
  return {calls,request};
}
test('no network for other deployments, missing or altered packet, or a caller-supplied payload',async()=>{
  for(const patch of [{VERCEL_ENV:'production'},{VERCEL_GIT_COMMIT_REF:'main'},
    {CHIP_DEVNET_ORDER_V1:''},{CHIP_DEVNET_ORDER_V1:'different'}]){
    const h=setup({},{...env,...patch});
    assert.equal((await h.request()).statusCode,404);
    assert.deepEqual(h.calls,[]);
  }
  const h=setup();
  for(const patch of [{url:valid.url+'?amount=500'}, {method:'PUT'}, {body:{amount:99}},
    ...[{origin:'https://example.org'},{host:'www.rackrelic.com'},{'x-chip-practice':'other'},
        {'sec-fetch-site':'cross-site'},{'content-length':'1'}].map(values=>({headers:{...headers,...values}}))]){
    assert((await h.request({...valid,...patch})).statusCode>=400);
  }
  assert.deepEqual(h.calls,[]);
});
test('wrong network cannot reach submission',async()=>{
  const h=setup({getGenesisHash:'not-devnet'});
  assert.equal((await h.request()).statusCode,503);
  assert.deepEqual(h.calls,['getGenesisHash']);
});
test('a read never pays and concurrent POSTs send the same fixed transaction once',async()=>{
  const h=setup();
  assert.equal((await h.request({...valid,method:'GET'})).body.status,'ready');
  assert(!h.calls.includes('sendTransaction'));
  const results=await Promise.all([h.request(),h.request(),h.request()]);
  assert(results.every(r=>r.body.status==='pending'&&!r.body.signature));
  assert.equal(h.calls.filter(method=>method==='sendTransaction').length,1);
});
test('replay resolves to a verified finalized transaction without another send',async()=>{
  const h=setup({getSignatureStatuses:settled});
  const r=await h.request();
  assert.equal(r.statusCode,200);
  assert.equal(r.body.signature,ticket.signature);
  assert.equal(r.body.buyer,50);
  assert.equal(r.body.seller,50);
  assert(!h.calls.includes('sendTransaction'));
});
test('pending, failed or inconsistent records never report a payment',async()=>{
  for(const [answers,status] of [
    [{getSignatureStatuses:{value:[{err:null,confirmationStatus:'confirmed'}]}},'pending'],
    [{getSignatureStatuses:{value:[{err:{}}]}},'unverified'],
    [{getSignatureStatuses:settled,getTransaction:null},'pending'],
    [{getSignatureStatuses:settled,getTransaction:{...proof(),slot:3}},'unverified']
  ]){
    const h=setup(answers);
    const result=await h.request();
    assert.equal(result.body.status,status);
    assert(!result.body.signature && !h.calls.includes('sendTransaction'));
  }
});
test('receipt verification checks each recipient, the reserve debit, mint, amounts and memo',()=>{
  const good=proof();
  assert.equal(verifyTransfer(good,ticket).status,'finalized');
  for(const change of [
    t=>t.meta.postTokenBalances[0].uiTokenAmount.amount='950000000',
    t=>t.meta.preTokenBalances[1].owner='unrelated',
    t=>t.meta.postTokenBalances[2].mint='other',
    t=>t.meta.postTokenBalances[1].uiTokenAmount.decimals=9,
    t=>t.transaction.message.instructions[1].parsed.info.destination=ticket.accounts.seller,
    t=>t.transaction.message.instructions[3].parsed='different order',
    t=>t.transaction.message.instructions.push({}),
    t=>t.transaction.signatures[0]='another signature'
  ]){
    const tx=structuredClone(good);change(tx);
    assert.throws(()=>verifyTransfer(tx,ticket));
  }
});
