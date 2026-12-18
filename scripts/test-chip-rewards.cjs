// Runs entirely in memory. Use a local installation of @electric-sql/pglite.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Chip points in disposable PostgreSQL', async t => {
  const {PGlite} = require('@electric-sql/pglite');
  const db = new PGlite();
  t.after(() => db.close());
  const buyer = '00000000-0000-4000-8000-000000000001';
  const seller = '00000000-0000-4000-8000-000000000002';
  const id = '00000000-0000-4000-8000-000000000003';
  const id2 = '00000000-0000-4000-8000-000000000004';
  const run = sql => db.exec(sql);
  const first = async (sql, params=[]) => (await db.query(sql, params)).rows[0];
  const account = async (action='view',target=null) =>
    (await first('select public.chip_account($1,$2) as data',[action,target])).data;
  const signIn = uid => run(`set test.uid='${uid}'; set role authenticated`);
  const line = {
    key:'line-1', buyer, seller, cents:10000, title:'Court sneakers',
    brand:'R', size:'9', category:'Sneakers',
    delivered:'2026-01-05T00:00:00Z', eligible:'2026-01-15T00:00:00Z'
  };
  const record = async (changes={}) => {
    const d = {...line, ...changes};
    return (await first('select rack_chip.record_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result',
      [d.key,d.buyer,d.seller,d.cents,d.title,d.brand,d.size,d.category,d.delivered,d.eligible])).result;
  };
  const reverse = async (key=line.key,reason='refund') =>
    (await first('select rack_chip.void_delivery($1,$2) as result',[key,reason])).result;

  await run(`create role anon; create role authenticated; create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('${buyer}'),('${seller}');
    create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
    create table public.listings(id uuid primary key,seller_id uuid,status text,moderation_status text,photo_path text,title text,created_at timestamptz default now());
  `);
  for (const name of ['20261218000100_chip_rewards.sql','20261218000200_chip_delivery_events.sql']) {
    await run(fs.readFileSync(path.resolve(__dirname,'../supabase/migrations',name),'utf8'));
  }
  // Each scenario starts with no points, deliveries or boosts.
  async function scenario(title, fn) {
    await t.test(title, async () => {
      await run(`reset role;
        truncate public.listings,rack_chip.bonuses,rack_chip.boosts,rack_chip.deliveries,
          rack_chip.delivery_voids,rack_chip.sale_bonus_events;
        insert into public.listings values
          ('${id}','${buyer}','sold','active','test','First'),
          ('${id2}','${buyer}','published','hidden','test','Second');`);
      await fn();
    });
  }
  await scenario('neither guest nor member can write a delivery or reversal',async () => {
    await run(`set test.uid='${buyer}'; set role anon`);
    await assert.rejects(account(),/permission denied/);
    for (const role of ['anon','authenticated']) {
      await run('set role '+role);
      await assert.rejects(run('select * from rack_chip.deliveries'),/permission denied/);
      await assert.rejects(run('select * from rack_chip.delivery_voids'),/permission denied/);
      await assert.rejects(run('select * from rack_chip.sale_bonus_events'),/permission denied/);
      await assert.rejects(run("insert into rack_chip.sale_bonus_events values ('x',250,now())"),/permission denied/);
      await assert.rejects(record(),/permission denied/);
      await assert.rejects(reverse(),/permission denied/);
    }
    await assert.rejects(account('record_delivery'), /Invalid action/);
    assert.equal((await account()).balance,0);
  });

  await scenario('one eligible listing bonus, one boost, no hidden or expired placement', async () => {
    await signIn(buyer);
    assert.equal((await account('claim')).balance,0);
    await run("reset role; update public.listings set status='published'; set role authenticated");
    assert.equal((await account('claim')).balance,500);
    assert.equal((await account('claim')).balance,500);
    await assert.rejects(account('boost',id2),/Check points/);
    assert.equal((await account('boost',id)).balance,0);
    assert.equal((await first('select * from chip_featured()')).listing_id,id);
    await run("reset role; update public.listings set moderation_status='active'; set role authenticated");
    await assert.rejects(account('boost',id2),/Check points/);
    await run('reset role');
    await record();
    await signIn(buyer);
    await assert.rejects(account('boost',id),/Check points/);
    await run("reset role; update rack_chip.boosts set started_at=now()-interval '25 hours'; set role anon");
    assert.equal(await first('select * from chip_featured()'),undefined);
  });

  await scenario('reject ineligible orders, bad snapshots and unexpired holds', async () => {
    for (const change of [
      {buyer:seller},{key:'line-1 '},{cents:0},{title:'  '},{size:'\t'},
      {category:'Other'},{brand:'a'.repeat(61)},{delivered:null},
      {eligible:'2026-01-01T00:00:00Z'},{eligible:'infinity'},
      {eligible:'2999-01-01T00:00:00Z'}
    ]) await assert.rejects(record(change), /check constraint|Invalid delivery|hold has not cleared/);
    await assert.rejects(reverse('line-1','unknown'),/check constraint/);
    await signIn(buyer);
    assert.equal((await account()).balance,0);
    assert.deepEqual((await account()).purchases,[]);
  });

  await scenario('retries post once, conflicting copies fail and only buyer can relist',async () => {
    assert.equal(await record({cents:1019}),'recorded');
    assert.equal(await record({cents:1019}),'duplicate');
    await assert.rejects(record(),/Conflicting/);
    await assert.rejects(record({cents:1019,title:'Altered name'}),/Conflicting/);
    await assert.rejects(run("update rack_chip.deliveries set item_cents=50000"),/Cannot change/);
    await signIn(buyer);
    const data = await account();
    assert.equal(data.balance,50);
    assert.deepEqual(data.purchases,[{title:'Court sneakers',brand:'R',size:'9',category:'Sneakers'}]);
    await signIn(seller);
    assert.equal((await account()).balance,250);
    assert.deepEqual((await account()).purchases,[]);
    assert.deepEqual((await account()).listings,[]);
  });

  await scenario('an early reversal blocks late delivery and preserves the first reason',async () => {
    assert.equal(await reverse(line.key,'dispute'),'voided');
    assert.equal(await reverse(),'duplicate');
    assert.equal(await record(),'voided');
    assert.equal((await first('select reason from rack_chip.delivery_voids')).reason,'dispute');
    assert.equal(await first('select * from rack_chip.deliveries'),undefined);
    await signIn(buyer);
    assert.equal((await account()).balance,0);
    assert.deepEqual((await account()).purchases,[]);
    await signIn(seller);
    assert.equal((await account()).balance,0);
  });

  await scenario('seller has exactly one bonus while any eligible sale remains', async () => {
    await record();
    await record({key:'line-2', cents:100});
    await signIn(seller);
    assert.equal((await account()).balance,250);
    await run('reset role');
    await reverse(line.key,'return');
    await signIn(seller);
    assert.equal((await account()).balance,250);
    await signIn(buyer);
    assert.equal((await account()).balance,5);
    assert.equal((await account()).purchases.length,1);
    await run('reset role');
    await reverse('line-2');
    await signIn(seller);
    assert.equal((await account()).balance,0);
  });

  await scenario('seller keeps the original bonus date, reversal and requalification in order', async () => {
    await record();
    await signIn(seller);
    const original = (await account()).history;
    assert.equal(original.length,1);
    assert.equal(original[0].label,'First verified sale');
    assert.equal(Date.parse(original[0].at), Date.parse(line.eligible));
    await run('reset role');
    await record({key:'newer',eligible:'2026-01-20T00:00:00Z'});
    await record({key:'older',eligible:'2026-01-10T00:00:00Z'});
    await signIn(seller);
    assert.deepEqual((await account()).history, original);
    await run('reset role');
    await reverse(line.key,'return');
    await reverse('older','refund');
    await signIn(seller);
    assert.deepEqual((await account()).history, original);
    await run('reset role');
    assert.equal(await reverse('newer','dispute'),'voided');
    assert.equal(await reverse('newer','refund'),'duplicate');
    assert.equal(await record({key:'newer'}),'voided');
    await signIn(seller);
    const reversed = await account();
    assert.equal(reversed.balance,0);
    assert.deepEqual(reversed.history.slice(1),original);
    assert.equal(reversed.history[0].label,'Sale bonus reversed');
    assert.equal(reversed.history[0].points,-250);
    await run('reset role');
    // The newly received line's eligibility predates the reversal.
    assert.equal(await record({key:'late'}),'recorded');
    assert.equal(await record({key:'late'}),'duplicate');
    await signIn(seller);
    const restored = await account();
    assert.equal(restored.balance,250);
    assert.deepEqual(restored.history.slice(1),reversed.history);
    assert.deepEqual(restored.history.map(e=>e.points),[250,-250,250]);
    assert.equal(restored.history[0].label,'First verified sale');
    assert.ok(Date.parse(restored.history[0].at)>=Date.parse(reversed.history[0].at));
    assert.ok(restored.history.every(e=>Object.keys(e).sort().join(',')==='at,label,points'));
    await signIn(buyer);
    assert.equal((await account()).balance,500);
    assert.ok((await account()).history.every(e=>!e.label.includes('sale')));
    await run('reset role');
    await assert.rejects(run('update rack_chip.sale_bonus_events set posted_at=now()'),/append-only/);
    await assert.rejects(run('delete from rack_chip.sale_bonus_events'),/append-only/);
    await reverse('late');
    await signIn(seller);
    const final = await account();
    assert.equal(final.balance,0);
    assert.deepEqual(final.history.slice(1),restored.history);
    assert.equal(final.history[0].points,-250);
  });

  await scenario('a batch of delivery rows or voids still posts only one seller transition', async () => {
    await run(`insert into rack_chip.deliveries
      (order_line,buyer,seller,item_cents,title,brand,size,category,verified_at,delivered_at)
      select k::text,'${buyer}','${seller}',5000,'Sneaker','R','9','Sneakers',now(),now()
      from generate_series(1,2) k`);
    await signIn(seller);
    assert.deepEqual((await account()).history.map(e=>e.points),[250]);
    await run('reset role; update rack_chip.deliveries set voided_at=now()');
    await signIn(seller);
    assert.deepEqual((await account()).history.map(e=>e.points),[-250,250]);
    assert.equal((await account()).balance,0);
  });

  await scenario('account removal cannot silently delete a counterparty’s points or order history', async () => {
    await record();
    await record({key:'refunded'});
    await reverse('refunded');
    await signIn(buyer);
    const beforeBuyer = await account();
    await signIn(seller);
    const beforeSeller = await account();
    await run('reset role');
    for (const member of [buyer,seller]) {
      await assert.rejects(first('delete from auth.users where id=$1',[member]),/foreign key constraint/);
    }
    await signIn(buyer);
    assert.deepEqual(await account(),beforeBuyer);
    await signIn(seller);
    assert.deepEqual(await account(),beforeSeller);
  });

  await scenario('refund after boost reverses once, clears relist and blocks spending', async () => {
    await run("update public.listings set status='published', moderation_status='active'");
    await record();
    await signIn(buyer);
    assert.equal((await account('boost',id)).balance,0);
    await run('reset role');
    assert.equal(await reverse(),'voided');
    assert.equal(await reverse(),'duplicate');
    assert.equal(await record(),'voided');
    await assert.rejects(run('update rack_chip.deliveries set voided_at=null'),/Cannot change/);
    await signIn(buyer);
    const result = await account();
    assert.equal(result.balance,-500);
    assert.deepEqual(result.purchases,[]);
    assert.equal(result.history.filter(entry=>entry.label==='Purchase reversal').length,1);
    await assert.rejects(account('boost',id2),/Check points/);
    await signIn(seller);
    assert.equal((await account()).balance,0);
  });
});
