'use strict';
// Run the Rack Relic sneaker exercise against Solana's read-only simulator.
// Uses public test addresses only. No signatures, wallet connection or send.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {JSDOM} = require('jsdom');
const {PublicKey,Transaction,VersionedTransaction} = require('@solana/web3.js');
const {createTransferCheckedInstruction,unpackAccount,TOKEN_2022_PROGRAM_ID} = require('@solana/spl-token');
const ticket = require('../server/chip_sneakers.json');
const roles = ['rewards','buyer','seller'];
const addresses = roles.map(k => ticket.accounts[k]);
const base = {network:'devnet',order:'sneakers-01',mode:'simulation'};
const payer = new PublicKey('EYwseFMHfCn2864d5ewv6bfmyB2vwVwEwvrzShatU6TK');
const read = name => fs.readFileSync(require.resolve('../'+name),'utf8');

async function rpc(method,params=[]) {
  assert(['getGenesisHash','getMultipleAccounts','getLatestBlockhash','simulateTransaction'].includes(method));
  const res = await fetch('https://api.devnet.solana.com', {
    method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(18000),
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})
  });
  assert(res.ok,method + ' HTTP ' + res.status);
  const response = await res.json();
  assert(!response.error, JSON.stringify(response.error));
  return response.result;
}
function balances(rows) {
  return Object.fromEntries(roles.map((role,i) => {
    const row = rows[i];
    const account = unpackAccount(new PublicKey(addresses[i]), {
      ...row, owner:new PublicKey(row.owner), data:Buffer.from(row.data[0],'base64')
    }, TOKEN_2022_PROGRAM_ID);
    assert.equal(account.owner.toBase58(),ticket.owners[role]);
    assert.equal(account.mint.toBase58(),ticket.mint);
    assert.equal(account.amount % 1000000n,0n);
    return [role,Number(account.amount/1000000n)];
  }));
}
async function simulate() {
  assert.equal(await rpc('getGenesisHash'),'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
  const accounts = {encoding:'base64',addresses};
  const latest = await rpc('getLatestBlockhash',[{commitment:'finalized'}]);
  const get = async minContextSlot => rpc('getMultipleAccounts',[addresses,{encoding:'base64',commitment:'finalized',minContextSlot}]);
  const beforeRead = await get(latest.context.slot);
  const before = balances(beforeRead.value);
  assert.deepEqual(before,{rewards:99999900,buyer:50,seller:50},'Reconcile the opening credits before replaying.');
  // Model only the two reward instructions. No advance of the hosted nonce.
  const tx = new Transaction({feePayer:payer,recentBlockhash:latest.value.blockhash});
  for (const role of ['buyer','seller']) {
    tx.add(createTransferCheckedInstruction(new PublicKey(ticket.accounts.rewards),
      new PublicKey(ticket.mint),new PublicKey(ticket.accounts[role]),new PublicKey(ticket.owners.rewards),
      50000000n,6,[],TOKEN_2022_PROGRAM_ID));
  }
  const unsigned = new VersionedTransaction(tx.compileMessage());
  const result = await rpc('simulateTransaction',[Buffer.from(unsigned.serialize()).toString('base64'),{
    encoding:'base64',commitment:'finalized',sigVerify:false,accounts,minContextSlot:beforeRead.context.slot
  }]);
  assert.equal(result.value.err,null,JSON.stringify(result.value.err));
  const projected = balances(result.value.accounts);
  assert.deepEqual(projected,{rewards:99999800,buyer:100,seller:100});
  const afterRead = await get(result.context.slot);
  const after = balances(afterRead.value);
  assert.deepEqual(after,before,'Actual balances changed independently during simulation.');
  return {mint:ticket.mint,slot:result.context.slot,checkedSlot:afterRead.context.slot,
    before,projected,after,broadcast:false,signaturesChecked:false};
}

async function run(capture = () => {}) {
  const dom = new JSDOM(read('index.html'),{runScripts:'outside-only',url:'https://rack-test-only.vercel.app/rewards'});
  const win = dom.window, doc = win.document, $ = s => doc.querySelector(s);
  const calls = [];
  let evidence, failure;
  // In-process test adapter. No preview server, login or credential is involved.
  win.fetch = async (path, opts) => {
    try {
      assert.equal(path,'/api/chip-devnet');
      calls.push(opts.method);
      if (opts.method === 'GET') return {ok:true,json:async()=>({...base,status:'ready'})};
      assert.deepEqual(calls,['GET','POST']);
      assert.equal(opts.headers['x-chip-practice'],base.order);
      assert.equal(opts.body,undefined);
      evidence = await simulate();
      const delta = k => evidence.projected[k] - evidence.before[k];
      return {ok:true,json:async()=>({...base,status:'simulated',buyer:delta('buyer'),seller:delta('seller')})};
    } catch (e) { failure = e; throw e; }
  };
  const until = async status => {
    const deadline = Date.now()+100000;
    while ($('#chip-devnet')?.dataset.state !== status) {
      if (failure) throw failure;
      assert(Date.now()<deadline,'Timeout waiting for '+status);
      await new Promise(resolve=>setTimeout(resolve,50));
    }
  };
  try {
    $('#chip-rewards').hidden = false;
    win.eval(read('chip.js'));
    await until('ready');
    function snapshot(role) {
      $('[data-profile="'+role+'"]').click();
      return {points:parseInt($('#chip-total').textContent,10),pending:parseInt($('#chip-pending').textContent,10),
        confirmedTokens:Number($('#chip-tokens').textContent)};
    }
    const start = {seller:snapshot('seller'),buyer:snapshot('buyer')};
    $('[data-do="buy"]').click();
    await until('simulated');
    const end = {};
    for (const role of ['buyer','seller']) {
      end[role] = snapshot(role);
      assert.equal(end[role].points - start[role].points,250);
      assert.equal(end[role].pending,role==='buyer'?180:0);
      assert.equal(end[role].confirmedTokens,evidence.after[role]);
      assert.equal($('[data-key="buy"] .chip-value strong').textContent,'+250 pts');
      assert.equal($('#chip-devnet a').hidden,true);
      capture(doc,role,evidence);
    }
    assert.deepEqual(calls,['GET','POST']);
    return {...base,status:'simulated',start,end,...evidence};
  } finally {win.close();}
}
if (require.main===module) run().then(result=>console.log(JSON.stringify(result,null,2))).catch(e=>{console.error(e);process.exitCode=1;});
module.exports = {run};
