'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const read=p=>fs.readFileSync(require.resolve('../'+p),'utf8');
test('new privacy and community routes have real documents and remain outside SPA interception',()=>{
 const config=JSON.parse(read('vercel.json')),home=read('index.html');
 for(const route of ['privacy','community-guidelines']){
  const entry=config.rewrites.find(r=>r.source==='/'+route);assert.equal(entry.destination,'/policies/'+route+'.html');
  const page=read(entry.destination.slice(1));assert.match(page,/<html lang="en">/);assert.match(page,/Rack Relic LLC/);assert.doesNotMatch(page,/clearchoicepayments|Clear Choice Payments|tracking\.js/i);
  assert.match(home,new RegExp('<a data-policy-document href="/'+route+'">'));
 }
});
test('fictional stock is labelled, described and cannot become a community seller listing',()=>{
 const home=read('index.html');const cards=[...home.matchAll(/<article class="item"[^>]*data-demo-description="([^"]+)"/g)];assert.equal(cards.length,12);for(const c of cards)assert.match(c[1],/^Fictional/);
 assert.match(home,/Demo — not for sale/);assert.doesNotMatch(home,/Chrome Hearts Style Tee/);assert.match(home,/This sample item cannot be purchased or messaged/);assert.match(home,/buy\.disabled=true/);assert.match(home,/Checkout is closed while payments and shipping are completed/);
});
test('seller help matches the six-photo account draft flow and preserves device-only limits',()=>{
 const guide=read('policies/seller-guide.html');assert.match(guide,/up to six photos/);assert.match(guide,/Save private account draft/);assert.match(guide,/Device-only drafts keep one cover photo/);assert.doesNotMatch(guide,/current local draft holds one photo/);
});
test('public fee disclosures distinguish the buyer marketplace fee from Stripe seller costs',()=>{
 const home=read('index.html'),guide=read('policies/seller-guide.html'),support=read('policies/support.html'),widget=read('help-widget.js');
 for(const surface of [home,guide,support,widget]){
  assert.match(surface,/marketplace fee(?: of|\.<\/strong> When checkout opens, the fee is) 5% of the order’s item subtotal plus \$1\.00 once per order/);
  assert.match(surface,/Stripe charges sellers any applicable card processing and payout fees under their Stripe terms/);
  assert.doesNotMatch(surface,/\$0\.50|\$1\.75|\$26\.75|payment-processing and handling costs|two business days after delivery/i);
 }
 assert.match(home,/On a \$25 item, the buyer fee is \$2\.25/);
 assert.match(guide,/The buyer pays \$27\.25 before shipping and tax/);
 assert.match(guide,/<meta name="description" content="[^"]+5% \+ \$1\.00 buyer fee/);
 assert.match(home,/The planned buyer marketplace fee \(5% of the item subtotal plus \$1\.00 once per order\) and applicable tax are not included/);
 assert.match(home,/Estimate only\. Orders and payments are not enabled/);
 assert.match(guide,/Checkout and payouts are not open yet/);
 assert.match(support,/Purchases, payment processing and payouts are not enabled/);
 assert.match(widget,/Checkout, payments and payouts are not available yet/);
});
test('seller draft shipping guidance does not require packing or weighing before saving',()=>{
 const guide=read('policies/seller-guide.html');
 const step=guide.match(/<strong>4\. Plan your shipping<\/strong><span>([^<]+)<\/span>/)?.[1]||'';
 assert.match(step,/Pick a mailer or box that fits your item/);
 assert.match(step,/No need to pack it before saving a draft/);
 assert.match(step,/Check your carrier’s package limits before shipping/);
 assert.match(step,/keep your return address private/);
 assert.doesNotMatch(step,/weigh|measure/i);
 assert.match(guide,/Checkout and payouts are not open yet/);
});
