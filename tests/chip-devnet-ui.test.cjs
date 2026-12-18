'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../chip.js'), 'utf8');
const ready = {network:'devnet', order:'sneakers-01', mode:'transfer', status:'ready'};
const pending = {...ready, status:'pending'};
const finalized = {...ready, status:'finalized', buyer:50, seller:50, signature:'4'.repeat(88)};
const settle = () => new Promise(resolve => setImmediate(resolve));

// Exercise the browser controller in isolation. Replies are consumed in order.
// Neither the network nor the actual polling clock is available in this VM.
function preview(replies, url = 'https://rack-preview.vercel.app/rewards') {
  const calls = [], timers = new Map(), events = {};
  const message = {}, check = {hidden:true}, link = {hidden:true};
  const elements = {'[role="status"]':message, button:check, a:link};
  const panel = {hidden:true, dataset:{}, querySelector:selector => elements[selector]};
  const context = {
    location:new URL(url),
    window:{addEventListener(name, fn) { events[name] = fn; }},
    document:{addEventListener() {}},
    AbortSignal:{timeout:() => ({})},
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    async fetch(path, options) {
      calls.push({path, ...options});
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return {ok:!!next, json:async () => next};
    }
  };
  vm.runInNewContext(source, context);
  const buy = context.installChipDevnet(panel);
  return {
    buy, calls, timers, panel, message, check, link,
    methods:() => calls.map(c => c.method),
    visit(path) {
      context.location.pathname = path;
      events['rack-route-changed']();
    },
    async tick() {
      assert.equal(timers.size, 1);
      const [fn, delay] = timers.entries().next().value;
      timers.delete(fn);
      await fn();
      return delay;
    }
  };
}

test('no connection outside the HTTPS preview or while browsing other pages', async () => {
  for (const url of ['https://www.rackrelic.com/rewards','https://vercel.app.example/rewards',
    'http://test.vercel.app/rewards','https://test.vercel.app/shop']) {
    const page = preview([ready], url);
    page.buy?.();
    await settle();
    assert.deepEqual(page.calls, []);
    assert.equal(page.panel.hidden, true);
  }
});

test('two clicks before readiness and more clicks during confirmation send only one order', async () => {
  const page = preview([ready, pending, finalized]);
  page.buy();
  page.buy();
  await settle();
  assert.equal(page.panel.dataset.state, 'pending');
  const post = page.calls[1];
  assert.equal(post.path, '/api/chip-devnet');
  assert.equal(post.credentials, 'same-origin');
  assert.equal(post.redirect, 'error');
  assert.equal(post.cache, 'no-store');
  assert.deepEqual({...post.headers}, {'x-chip-practice':'sneakers-01'});
  assert.equal(post.body, undefined);
  page.buy();
  await page.tick();
  assert.equal(page.panel.dataset.state, 'finalized');
  assert.equal(page.link.href, 'https://explorer.solana.com/tx/' + finalized.signature + '?cluster=devnet');
  page.visit('/shop');
  page.visit('/rewards');
  page.buy();
  assert.deepEqual(page.methods(), ['GET','POST','GET']);
  assert.equal(page.timers.size, 0);
});

test('an unavailable connection waits for a manual check before submitting', async () => {
  const page = preview([null, ready, finalized]);
  page.buy();
  await settle();
  assert.equal(page.panel.dataset.state, 'unavailable');
  assert.deepEqual(page.methods(), ['GET']);
  assert.equal(page.check.hidden, false);
  await page.check.onclick();
  await settle();
  assert.deepEqual(page.methods(), ['GET','GET','POST']);
  assert.equal(page.panel.dataset.state, 'finalized');
});

test('a lost POST response is reconciled by GET and never resubmitted', async () => {
  const page = preview([ready, new Error('offline'), ready, finalized]);
  await settle();
  page.buy();
  await settle();
  assert.equal(page.panel.dataset.state, 'unavailable');
  await page.check.onclick();
  page.buy();
  await page.check.onclick();
  assert.deepEqual(page.methods(), ['GET','POST','GET','GET']);
  assert.equal(page.panel.dataset.state, 'finalized');
});

test('a previously submitted order uses bounded polling and allows a manual recheck', async () => {
  const page = preview([...Array(6).fill(pending), finalized]);
  await settle();
  page.buy();
  let last = 0;
  for (let n = 0; n < 5; n++) {
    const delay = await page.tick();
    assert.ok(delay > last);
    last = delay;
  }
  assert.equal(page.timers.size, 0);
  assert.equal(page.check.hidden, false);
  await page.check.onclick();
  assert.equal(page.panel.dataset.state, 'finalized');
  assert.ok(page.calls.every(c => c.method === 'GET'));
});

test('a simulation cannot be mistaken for a finalized transfer', async () => {
  const simulation = {...ready, mode:'simulation'};
  const page = preview([simulation, {...simulation, status:'simulated', buyer:50, seller:50}]);
  await settle();
  page.buy();
  await settle();
  assert.equal(page.panel.dataset.state, 'simulated');
  assert.match(page.message.textContent, /no tokens moved/i);
  assert.equal(page.link.hidden, true);
  assert.equal(page.link.href, undefined);
});

test('wrong chain, order, amount or malformed receipt never show success', async () => {
  for (const bad of [{...ready, network:'mainnet'}, {...ready, order:'wrong'},
    {...finalized, buyer:51}, {...finalized, seller:0}, {...finalized, signature:'javascript:alert(1)'}]) {
    const page = preview([bad]);
    page.buy();
    await settle();
    assert.equal(page.panel.dataset.state, 'unavailable');
    assert.deepEqual(page.methods(), ['GET']);
    assert.equal(page.link.href, undefined);
  }
});
