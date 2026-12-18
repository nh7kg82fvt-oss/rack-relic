'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function loadPreview() {
  const context = {window: {}, document: {addEventListener() {}}};
  vm.runInNewContext(fs.readFileSync(require.resolve('../chip.js'), 'utf8'), context);
  return context;
}

test('preview does not initialize account rewards or touch the account client', () => {
  const {window} = loadPreview();
  const client = new Proxy({}, {get() { assert.fail('Unexpected account access'); }});
  assert.equal(window.RackChip.connect(client), null);
});

test('practice events are unique, cannot be pre-refunded, and never cross visits', () => {
  const {createChipPracticeLedger} = loadPreview();
  const first = createChipPracticeLedger();
  for (const action of ['boost','refund','return','publish','__proto__']) assert.equal(first.apply(action), false);
  for (const action of ['list','buy','sell']) {
    assert.equal(first.apply(action), true);
    assert.equal(first.apply(action), false);
  }
  assert.equal(first.snapshot().balance, 1000);
  const data = first.snapshot();
  data.history[0].points = 999999;
  data.used.clear();
  assert.equal(first.snapshot().balance, 1000);
  assert.equal(first.apply('list'), false);
  assert.equal(createChipPracticeLedger().snapshot().balance, 0);
  assert.equal(first.apply('boost'), true);
  assert.equal(first.apply('boost'), false);
  assert.equal(first.snapshot().balance, 500);
});

test('reversing a purchase and a first sale after a boost preserves the points spent', () => {
  const first = loadPreview().createChipPracticeLedger();
  for (const [action, total] of [['buy',250],['sell',500],['boost',0],['return',-250],['refund',-500]]) {
    assert.equal(first.apply(action), true);
    assert.equal(first.snapshot().balance, total);
    assert.equal(first.apply(action), false);
  }
  assert.equal(first.snapshot().history.length, 5);
  assert.equal(first.apply('list'), true);
  assert.equal(first.snapshot().balance, 0);
  assert.equal(first.apply('boost'), false);
});

test('practice resale copies only safe item details, never a seller photo or price', () => {
  const {fillChipDraft} = loadPreview();
  const inputs = {};
  fillChipDraft({title:'Sample',brand:'Rack Relic',size:'10',category:'Sneakers',id:'abc',
    price:50,photo:'private',seller:'test',description:'old',condition:'Good'},
    field => (inputs[field] = {}));
  assert.deepEqual(inputs, {name:{value:'Sample'},brand:{value:'Rack Relic'},
    size:{value:'10'},category:{value:'Sneakers'}});
});
