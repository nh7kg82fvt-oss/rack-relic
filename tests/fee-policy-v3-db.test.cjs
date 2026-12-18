'use strict';
const {test,before,after,afterEach}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {buyerFee}=require('../server/fee_policy.cjs');
const {randomUUID,createHash}=require('node:crypto'),{PGlite}=require('@electric-sql/pglite');

const S='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222',X='33333333-3333-4333-8333-333333333333';
const V1='rr-fees-v1',V2='rr-fees-v2',V3='rr-fees-v3';
const baseMigrations=['20261030_order_ledger','20261030_payment_recovery','20261030_checkout_attempts','20261030_refund_receipts','20261030_refund_requests','20261030_checkout_quote_limits','20261030_checkout_quote_refresh'];
const protectionMigrations=['20261031_cancel_preparation','20261031_refund_review','20261031_charge_fee_evidence','20261031_fulfillment_snapshots','20261031_label_attempts','20261031_tracking_observations','20261102_seller_onboarding','20261102_order_issues','20261102_order_issues_review','20261102_order_issues_thread','20261102_order_issues_review_refunds','20261103_seller_protections','20261103_provider_risk_holds','20261103_startup_policy'];
const sql=n=>fs.readFileSync(path.join(__dirname,'../supabase/test',n+'.sql'),'utf8');
const rpcOn=(database,name,args)=>database.query('select public.'+name+'('+args.map((_,i)=>'$'+(i+1)).join(',')+') x',args).then(r=>r.rows[0].x);
let db,legacy,previous;
const rpc=(name,args)=>rpcOn(db,name,args);
const expires=()=>new Date(Date.now()+600000).toISOString();
async function listing(database=db,item=2500){const f={order:randomUUID(),listing:randomUUID(),item};await database.query("insert into rr_sandbox.catalog(id,seller_id,title,price_cents) values($1,$2,'Synthetic fee migration fixture',$3)",[f.listing,S,item]);return f;}
function quote(f,version){
 const fee=buyerFee(f.item,version),base=f.item+fee+500;
 const snapshot={test:true,orderId:f.order,listingId:f.listing,sellerId:S,currency:'USD',itemCents:f.item,buyerFeeCents:fee,shippingCents:500,taxCents:327,baseCents:base,totalCents:base+327};
 const input={orderId:f.order,buyerId:B,listing:{id:f.listing,seller_id:S,price_cents:f.item},shippingQuote:{test:true,orderId:f.order,amountCents:500,destinationHash:'a'.repeat(64),rateId:'b'.repeat(32)},taxQuote:{test:true,orderId:f.order,baseCents:base,amountCents:327,destinationHash:'a'.repeat(64),taxCalculationId:'taxcalc_fixture'}};
 if(version){input.feePolicyVersion=version;snapshot.feePolicyVersion=version;}
 return {input,snapshot};
}
async function reserve(f){return rpc('rr_test_reserve',[f.order,f.listing,B]);}
async function prepare(f,q=quote(f,V3),buyer=B){return rpc('rr_test_prepare_checkout',[f.order,buyer,q.input,q.snapshot,expires()]);}
async function row(f){return (await db.query('select * from rr_sandbox.orders where id=$1',[f.order])).rows[0];}
async function attach(f,q,session){return rpc('rr_test_attach_checkout',[f.order,session,q.snapshot,'taxcalc_fixture','a'.repeat(64),'b'.repeat(32),expires()]);}

const context=f=>rpc('rr_test_seller_cost_context',[S,f.order]);
const accept=(f,hash,actor=S)=>rpc('rr_test_accept_seller_costs',[actor,f.order,hash]);
const dispatch=f=>rpc('rr_test_dispatch_checkout',[f.order,B]);
const expire=f=>db.query("update rr_sandbox.orders set state='expired' where id=$1",[f.order]);

async function disclose(f,override={}){
 const {order}=await context(f);
 const text=JSON.stringify({...order,policyVersion:'rr-seller-costs-v1',selectedInsurance:false,
  maxTotalCents:200,costCaps:{processing:200,radar:0,connect_active_account:0,payout:0,insurance:0},
  createdAt:Date.now()-1000,...override});
 const hash=createHash('sha256').update('rr-cost-disclosure-v1\n'+text).digest('hex');
 await rpc('rr_test_prepare_seller_cost_disclosure',[S,f.order,text,hash]);
 return hash;
}

before(async()=>{
 db=new PGlite();
 await db.exec('create role anon; create role authenticated; create role service_role;');
 for(const n of [...baseMigrations,...protectionMigrations,'20261103_startup_limit_200'])await db.exec(sql(n));
 legacy=await listing();
 await rpc('rr_test_claim_seller',[S]);
 await rpc('rr_test_save_seller',[S,'acct_feeFixture']);
 await rpc('rr_test_record_seller_protection',[S,'acct_feeFixture',true,Date.now()]);
 await reserve(legacy);
 await attach(legacy,quote(legacy),'cs_test_feeV1');
 await expire(legacy);
 for(const n of ['20261103_fee_policy_v2','20261103_seller_costs','20261103_refund_provider_inventory','20261103_settlement_simulation'])await db.exec(sql(n));
 previous=await listing();
 await reserve(previous);
 await prepare(previous,quote(previous,V2));
 previous.accepted=await accept(previous,await disclose(previous));
 await dispatch(previous);
 await attach(previous,quote(previous,V2),'cs_test_feeV2');
 await expire(previous);
 for(const f of [legacy,previous])f.saved=await row(f);
 await db.exec(sql('20261218_fee_policy_v3'));
});
afterEach(async()=>{await db.exec('truncate rr_sandbox.catalog cascade;');});
after(async()=>db?.close());

test('v1 and v2 reservations, snapshots and seller consent survive the upgrade and replay',async()=>{
 for(const [f,version,fee] of [[legacy,V1,100],[previous,V2,175]]){
  assert.deepEqual(await row(f),f.saved);
  const replay=await reserve(f);
  assert.equal(replay.fee_policy_version,version);
  assert.equal(replay.buyer_fee_cents,fee);
  assert.deepEqual(replay.snapshot,f.saved.snapshot);
 }
 assert.deepEqual((await context(previous)).acceptance,previous.accepted.acceptance);
});

test('new catalog orders use v3 once, matching the server at and around half-cent ties',async()=>{
 for(const [item,expected] of [[100,105],[109,105],[110,106],[111,106],[2500,225],[5000,350]]){
  const f=await listing(db,item);
  const saved=await reserve(f);
  assert.equal(saved.fee_policy_version,V3);
  assert.equal(saved.buyer_fee_cents,expected);
  assert.equal(saved.buyer_fee_cents,buyerFee(item,V3));
  assert.deepEqual(await reserve(f),saved);
  await prepare(f);
  await expire(f);
 }
});

test('mismatched, missing and unknown versions fail closed, as do price or fee edits',async()=>{
 const f=await listing();
 await reserve(f);
 for(const part of ['input','snapshot']){
  for(const version of [V1,V2,'rr-fees-v4',null,undefined]){
   const q=quote(f,V3);
   if(version===undefined)delete q[part].feePolicyVersion;
   else q[part].feePolicyVersion=version;
   await assert.rejects(prepare(f,q),/Fee policy/);
  }
 }
 const disguised=quote(f,V2);
 disguised.snapshot.feePolicyVersion=disguised.input.feePolicyVersion=V3;
 await assert.rejects(prepare(f,disguised),/amount mismatch/);
 await assert.rejects(db.query("select rr_sandbox.check_fee_policy_document('{}','rr-fees-v4')"),/Unknown fee policy/);
 for(const change of ["fee_policy_version='rr-fees-v2'","fee_policy_version='rr-fees-v4'",'buyer_fee_cents=175','item_cents=2600']){
  await assert.rejects(db.query('update rr_sandbox.orders set '+change+' where id=$1',[f.order]),/immutable/);
 }
 await prepare(f);
});

test('v3 requires bound seller consent before dispatch and attachment, retains cost caps and holds all releases',async()=>{
 const f=await listing(),q=quote(f,V3);
 await reserve(f);
 await prepare(f,q);
 await assert.rejects(dispatch(f),/Seller cost acceptance/);
 await assert.rejects(attach(f,q,'cs_test_unauthorized'),/Accepted seller cost/);
 await assert.rejects(disclose(f,{feePolicyVersion:V2}),/unbound seller cost/);
 const hash=await disclose(f);
 await assert.rejects(accept(f,hash,B),/Seller order unavailable/);
 await assert.rejects(accept(f,'0'.repeat(64)),/Exact seller disclosure/);
 const approved=await accept(f,hash);
 assert.equal(approved.acceptance.feePolicyVersion,V3);
 assert.equal(approved.releaseEnabled,false);
 const evidence={test:true,verified:true,source:'disclosed_reserve',obligationKey:'processing:'+f.order,
  orderId:f.order,sellerId:S,kind:'processing',phase:'reserved',amountCents:150,sourceTotalCents:150,
  sourceReference:null,currency:'USD',observedAt:Date.now(),scope:'order'};
 await assert.rejects(rpc('rr_test_record_seller_cost',[S,f.order,{...evidence,amountCents:201,sourceTotalCents:201}]),/disclosure cap/);
 const review=await rpc('rr_test_record_seller_cost',[S,f.order,evidence]);
 assert.equal(review.costs[0].amountCents,150);
 await dispatch(f);
 await attach(f,q,'cs_test_feeV3');
 assert.deepEqual((await row(f)).snapshot,q.snapshot);
 await rpc('rr_test_process_payment_event',['evt_feeV3','d'.repeat(64),'checkout.session.completed',f.order,
  'cs_test_feeV3',q.snapshot.totalCents,'usd',true,'pi_feeV3']);
 assert.equal((await row(f)).state,'paid');
 const fees=await db.query("select amount_cents from rr_sandbox.ledger_entries where order_id=$1 and kind='buyer_fee_revenue'",[f.order]);
 assert.deepEqual(fees.rows,[{amount_cents:-225}]);
 await assert.rejects(rpc('rr_test_settlement_context',[S,f.order]),/Versioned participant sandbox order required/);
 const request=randomUUID();
 await assert.rejects(rpc('rr_test_prepare_settlement',[S,f.order,request,'transfer',1,null]),/Versioned participant sandbox order required/);
 await assert.rejects(rpc('rr_test_dispatch_settlement',[S,request]),/Saved simulation required/);
 for(const kind of ['seller_transfer','seller_payout']){
  await assert.rejects(db.query("insert into rr_sandbox.jobs(order_id,kind,state) values($1,$2,'pending')",[f.order,kind]),/release disabled/);
 }
});

test('verification, the single-order cap and the $200 complete buyer ceiling still apply',async()=>{
 const unverified=await listing();
 await db.query('update rr_sandbox.catalog set seller_id=$1 where id=$2',[X,unverified.listing]);
 await assert.rejects(reserve(unverified),/verification/);
 const f=await listing(db,18500);
 await reserve(f);
 await assert.rejects(reserve(await listing()),/marketplace exposure/);
 const {policy}=await rpc('rr_test_protection_review',[S,f.order]);
 assert.deepEqual(policy,{version:'startup-v2',maxOrderCents:20000,maxUnsettledOrders:1,
  maxUnsettledGrossCents:20000,minBusinessDaysAfterDelivery:2,automaticRelease:false});
 await prepare(f);
 await assert.rejects(dispatch(f),/Startup order limit/);
});

test('a new order cannot opt back into an earlier fee or supply the wrong cents',async()=>{
 const f=await listing();
 const insert=(version,fee)=>db.query(`
  insert into rr_sandbox.orders(id,listing_id,buyer_id,seller_id,listing_version,listing_updated_at,
   item_cents,buyer_fee_cents,fee_policy_version,state)
  select $1,id,$2,seller_id,version,updated_at,price_cents,$3,$4,'reserved' from rr_sandbox.catalog where id=$5`,
  [f.order,B,fee,version,f.listing]);
 for(const [version,fee] of [[V1,100],[V2,175],['rr-fees-v4',225],[null,225]]){
  await assert.rejects(insert(version,fee),/New test orders require/);
 }
 await assert.rejects(insert(V3,175),/rr_test_order_fee_policy_check/);
 assert.equal(await row(f),undefined);
});

test('public clients cannot reserve or grant consent directly',async()=>{
 for(const fn of ['public.rr_test_reserve(uuid,uuid,uuid)','public.rr_test_accept_seller_costs(uuid,uuid,text)']){
  for(const role of ['anon','authenticated','service_role']){
   const result=await db.query("select has_function_privilege($1,$2,'EXECUTE') allowed",[role,fn]);
   assert.equal(result.rows[0].allowed,role==='service_role');
  }
 }
});
