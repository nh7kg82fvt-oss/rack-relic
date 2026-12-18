'use strict';
// Run with jsdom available as a development dependency. No resources are
// loaded. The Devnet double records every request and cannot send anything.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {JSDOM} = require('jsdom');
const source = fs.readFileSync(require.resolve('../chip.js'),'utf8');
const markup = fs.readFileSync(require.resolve('../index.html'),'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const ready = {network:'devnet',order:'sneakers-01',mode:'transfer',status:'ready'};
const paid = {...ready,status:'finalized',buyer:50,seller:50,signature:'3'.repeat(88)};
async function preview(t, replies, query = '') {
  const dom = new JSDOM(markup, {url:'https://dashboard-test.vercel.app/rewards' + query,runScripts:'outside-only'});
  const {window} = dom;
  t.after(() => window.close());
  const calls = [];
  const $ = selector => window.document.querySelector(selector);
  window.fetch = async (url, opts) => {
    calls.push([url, opts.method]);
    return {ok:true, json:() => replies.shift()};
  };
  $('#chip-rewards').hidden = false;
  window.eval(source);
  await tick();
  return {
    $, calls,
    click(key) {
      const button = $('[data-do="' + key + '"]');
      assert.equal(button.hidden || button.disabled, false, key);
      button.click();
    },
    select(role) { $('[data-profile="' + role + '"]').click(); },
    counts(points, pending, tokens) {
      assert.equal($('#chip-total').textContent, points + ' pts');
      assert.equal($('#chip-pending').textContent, pending + ' pts');
      assert.equal($('#chip-tokens').textContent, String(tokens));
      assert.equal($('#chip-private').hidden, true);
    }
  };
}

test('view changes, filters, a hold, boost and refund are local and leave the test order untouched', async t => {
  const {counts, click, select, $, calls} = await preview(t,[ready]);
  counts(320,180,50);
  $('[data-filter="pending"]').click();
  assert.equal($('#chip-demo-log').children.length,1);
  assert.ok($('[data-key="hold"]'));
  select('seller');
  counts(500,250,50);
  click('sell');
  counts(750,0,50);
  select('buyer');
  counts(500,0,50);
  click('boost');
  click('refund');
  counts(-180,0,50);
  $('[data-filter="pending"]').click();
  assert.ok($('.chip-empty'));
  click('reset');
  counts(320,180,50);
  click('cancel');
  counts(320,0,50);
  select('seller');
  counts(500,0,50);
  assert.equal($('[data-do="buy"]').hidden,true);
  assert.deepEqual(calls, [['/api/chip-devnet','GET']]);
});

test('return or reset before the initial status arrives clears the queued order', async t => {
  for (const key of ['return','reset']) {
    let finish;
    const initial = new Promise(resolve => { finish = resolve; });
    const {click,calls} = await preview(t,[initial,paid]);
    click('buy');
    click(key);
    finish(ready);
    await tick();
    assert.deepEqual(calls, [['/api/chip-devnet','GET']]);
  }
});

test('one mock order, two pending credits, then a single receipt per customer', async t => {
  const {click,counts,select,$,calls} = await preview(t,[ready,{...ready,status:'pending'},paid]);
  click('buy');
  await tick();
  counts(570,180,50);
  for (const profile of ['seller','buyer']) {
    select(profile);
    assert.equal($('#chip-pending-tokens').hidden,false);
    assert.equal($('#chip-pending-tokens').textContent,'50 test $RUNIT');
    assert.equal($('[data-key="transfer"] a'),null);
  }
  $('#chip-devnet-check').click();
  await tick();
  counts(570,180,100);
  assert.equal($('#chip-pending-tokens').hidden,true);
  for (const profile of ['seller','buyer']) {
    select(profile);
    $('[data-filter="tokens"]').click();
    assert.equal($('#chip-demo-log').children.length,2);
    assert.equal($('[data-key="transfer"] a').href,'https://explorer.solana.com/tx/' + paid.signature + '?cluster=devnet');
  }
  click('return');
  click('reset');
  counts(320,180,100);
  click('buy');
  await tick();
  assert.deepEqual(calls.map(([,method]) => method), ['GET','POST','GET']);
});


test('the read-only sneaker replay shows both profiles without fetching or crediting an order', async t => {
  const {select, $, calls,counts} = await preview(t,[],'?replay=sneakers-01&buyer=999');
  assert.equal($('.chip-practice-area').hidden,true);
  assert.equal($('#chip-devnet').hidden,true);
  for (const role of ['buyer','seller']) {
    select(role);
    counts(role === 'buyer' ? 570 : 750,role === 'buyer' ? 180 : 0,50);
    assert.equal($('#chip-projected').textContent,'100');
    assert.equal($('#chip-token-action').textContent,'Simulated total');
    assert.equal($('[data-key="projection"]').dataset.status,'Simulated');
    assert.equal($('[data-key="projection"] a'),null);
    assert.equal($('[data-key="opening"]').dataset.status,'Confirmed');
    $('[data-filter="tokens"]').click();
    assert.equal($('#chip-demo-log').children.length,2);
    $('[data-filter="all"]').click();
    $('[data-do="reset"]').click();
    $('[data-do="buy"]').click();
    assert.equal($('#chip-projected').textContent,'100');
  }
  assert.deepEqual(calls,[]);
});

test('an interactive simulation has no receipt and never changes the confirmed amount', async t => {
  const sim = {...ready,mode:'simulation'};
  const {select,click,$,counts} = await preview(t,[sim,{...sim,status:'simulated',buyer:50,seller:50}]);
  click('buy');
  await tick();
  counts(570,180,50);
  assert.equal($('#chip-projected').textContent,'100');
  assert.equal($('[data-key="projection"] a'),null);
  select('seller');
  counts(750,0,50);
  select('buyer');
  click('return');
  counts(320,180,50);
  assert.equal($('#chip-projected').hidden,true);
  assert.equal($('[data-key="projection"]'),null);
});
