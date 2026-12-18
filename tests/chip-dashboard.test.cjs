'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../chip.js'), 'utf8');
const roles = ['buyer', 'seller'];
function dashboard() {
  const context = {window:{}, document:{addEventListener() {}}};
  vm.runInNewContext(source, context);
  return context.createChipDashboard();
}

function points(model, buyer, seller, buyerHold = 0, sellerHold = 0) {
  const b = model.snapshot('buyer'), s = model.snapshot('seller');
  assert.deepEqual([b.balance, s.balance, b.pending, s.pending], [buyer, seller, buyerHold, sellerHold]);
}

function tokens(model, earned, pending = 0) {
  for (const role of roles) {
    const view = model.snapshot(role);
    assert.deepEqual([view.tokens, view.pendingTokens], [earned, pending], role);
  }
}

test('pending points cannot fund a boost and cancellation clears both sides of the hold', () => {
  for (const role of roles) {
    const model = dashboard();
    points(model, 320, 500, 180, 250);
    for (const action of ['boost','return','refund','__proto__']) {
      assert.equal(model.apply('buyer', action), false);
    }
    assert.equal(model.apply('seller', 'buy'), false);
    assert.equal(model.apply(role, 'cancel'), true);
    for (const action of ['sell','cancel','refund']) assert.equal(model.apply(role, action), false);
    points(model, 320, 500);
    tokens(model, 50);
  }
});

test('release and refund apply once across views, even after the buyer spends the points', () => {
  for (const role of roles) {
    const model = dashboard();
    assert.equal(model.apply(role, 'sell'), true);
    assert.equal(model.apply('seller', 'sell'), false);
    assert.equal(model.apply('buyer', 'cancel'), false);
    points(model, 500, 750);
    assert.equal(model.apply('buyer', 'boost'), true);
    assert.equal(model.apply(role, 'refund'), true);
    assert.equal(model.apply('buyer', 'refund'), false);
    points(model, -180, 500);
    tokens(model, 50);
  }
});

test('a seller earns just one first-sale bonus until the last qualifying sale is reversed', () => {
  for (const first of ['buy','sell']) {
    for (const undo of ['return','refund']) {
      const model = dashboard();
      for (const action of [first, first === 'buy' ? 'sell' : 'buy']) {
        assert.equal(model.apply('buyer', action), true);
        assert.equal(model.apply('buyer', action), false);
      }
      points(model, 750, 750);
      assert.equal(model.apply('buyer', undo), true);
      points(model, undo === 'return' ? 500 : 570, 750);
      assert.equal(model.apply('buyer', undo === 'return' ? 'refund' : 'return'), true);
      points(model, 320, 500);
    }
  }
});

test('returning the only completed sale restores eligibility on the pending bag', () => {
  const model = dashboard();
  model.apply('buyer', 'buy');
  points(model, 570, 750, 180, 0);
  model.apply('buyer', 'return');
  points(model, 320, 500, 180, 250);
  model.apply('seller', 'sell');
  points(model, 500, 750);
});

test('listing and boost history is account-specific and isolated between visits', () => {
  const model = dashboard();
  const seller = model.snapshot('seller').history;
  assert.ok(Array.isArray(seller) && seller.length > 0);
  assert.equal(model.apply('seller', 'list'), false);
  assert.equal(model.apply('buyer', 'list'), true);
  assert.equal(model.apply('buyer', 'list'), false);
  assert.deepEqual(model.snapshot('seller').history, seller);
  for (const role of roles) {
    assert.equal(model.apply(role, 'boost'), true);
    assert.equal(model.apply(role, 'boost'), false);
  }
  points(model, 320, 0, 180, 250);
  points(dashboard(), 320, 500, 180, 250);
});

test('only a finalized transfer credits both sides and a points reset retains the receipt', () => {
  const model = dashboard();
  for (const result of [{mode:'simulation', state:'simulated'}, {mode:'transfer', state:'unavailable'},
    {mode:'transfer', state:'ready'}]) {
    model.setOrder(result);
    tokens(model, 50);
  }
  model.apply('buyer', 'buy');
  model.setOrder({mode:'transfer', state:'pending'});
  tokens(model, 50, 50);
  const receipt = {mode:'transfer', state:'finalized', signature:'4'.repeat(88)};
  model.setOrder(receipt);
  tokens(model, 100);
  const lengths = roles.map(role => model.snapshot(role).history.length);
  model.setOrder(receipt);
  assert.deepEqual(roles.map(role => model.snapshot(role).history.length), lengths);
  model.apply('buyer', 'return');
  tokens(model, 100);
  model.reset();
  points(model, 320, 500, 180, 250);
  tokens(model, 100);
  tokens(dashboard(), 50);
});

test('a lost recheck keeps a pending transfer out of earned totals until verified', () => {
  const model = dashboard();
  const transfer = {mode:'transfer', state:'pending'};
  model.setOrder(transfer);
  model.setOrder({...transfer, state:'unavailable'});
  tokens(model, 50, 50);
  model.reset();
  tokens(model, 50, 50);
  const row = model.snapshot('buyer').history.find(entry => entry.key === 'transfer');
  assert.equal(row.pending, true);
  assert.match(row.note, /last seen pending/i);
  model.setOrder({...transfer, state:'finalized', signature:'5'.repeat(88)});
  tokens(model, 100);
});

test('receipt history rejects malformed, simulated or reused opening signatures', () => {
  const model = dashboard();
  const row = model.snapshot('buyer').history.find(entry => entry.key === 'opening');
  for (const signature of ['javascript:alert(1)', row.signature]) {
    model.setOrder({mode:'transfer',state:'finalized',signature});
    tokens(model, 50);
  }
  model.setOrder({mode:'simulation',state:'finalized',signature:'4'.repeat(88)});
  tokens(model, 50);
  for (const role of roles) {
    const view = model.snapshot(role);
    assert.equal(view.history.filter(item => item.signature).length, 1);
    const sum = view.history.reduce((n, item) => n + (item.pending ? 0 : item.points || 0), 0);
    assert.equal(sum, view.balance);
  }
});
