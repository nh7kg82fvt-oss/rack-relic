-- Disposable PostgreSQL only. No provider calls, automatic triggers on
-- marketplace data, grants to the app, or production installation.
begin;
create table rack_chip.test_order_items (
  order_id uuid primary key references rr_sandbox.orders,
  listing_id uuid not null, version bigint not null,
  buyer uuid not null, seller uuid not null, cents integer not null,
  title text not null, brand text not null, size text not null,
  category text not null check(category in ('Clothing','Sneakers','Bags','Accessories')),
  hold_seconds integer not null check(hold_seconds between 1 and 7776000),
  check(buyer<>seller and cents between 100 and 10000000)
);
alter table rack_chip.test_order_items enable row level security;
revoke all on rack_chip.test_order_items from public,anon,authenticated,service_role;

create function rack_chip.guard_test_item() returns trigger language plpgsql set search_path='' as $$
begin
  raise exception 'Frozen test order';
end $$;
create trigger keep_test_item before update or delete on rack_chip.test_order_items
  for each row execute function rack_chip.guard_test_item();

-- The test catalog lacks these three attributes. Only a trusted fixture
-- supplies them here. A hosted adapter must read the original listing.
create function rack_chip.capture_test_item(p_order uuid, p_brand text, p_size text,
  p_category text, p_hold_seconds int) returns void language plpgsql set search_path='' as $$
begin
  insert into rack_chip.test_order_items
  select o.id,o.listing_id,o.listing_version,o.buyer_id,o.seller_id,o.item_cents,
         l.title,p_brand,p_size,p_category,p_hold_seconds
    from rr_sandbox.orders o join rr_sandbox.catalog l on l.id=o.listing_id
    where o.id=p_order and o.test and l.test and o.state='reserved'
      and l.status='published' and l.moderation_status='active'
      and o.listing_version=l.version and o.listing_updated_at=l.updated_at
      and o.seller_id=l.seller_id and o.item_cents=l.price_cents
      and o.fee_policy_version='rr-fees-v3' for share of l,o;
  if not found then raise exception 'Current test reservation required'; end if;
end $$;

-- A caller supplies only an order ID. No member, amount, status or timestamp
-- is accepted from a client. Re-read all evidence under the order lock.
create function rack_chip.reconcile_test_order(p_order uuid) returns text
language plpgsql set search_path='' as $$
declare
  o rr_sandbox.orders;
  item rack_chip.test_order_items;
  proof rr_sandbox.charge_fee_evidence;
  tracking rr_sandbox.tracking_current;
  line_key text := 'test:'||p_order::text;
  total bigint;
  delivered timestamptz;
  eligible timestamptz;
begin
  select * into o from rr_sandbox.orders where id=p_order and test for update;
  if not found then return 'review'; end if;
  select * into item from rack_chip.test_order_items where order_id=p_order;
  if not found or (item.buyer,item.seller,item.cents,item.listing_id,item.version)
    is distinct from (o.buyer_id,o.seller_id,o.item_cents,o.listing_id,o.listing_version)
    then return 'review'; end if;
  if o.state in ('reserved','checkout_open','payment_pending') then return 'pending'; end if;
  if o.state<>'paid' or o.session_id is null or o.payment_intent_id is null
    or o.snapshot is null or o.fee_policy_version<>'rr-fees-v3'
    or (o.snapshot @> jsonb_build_object('test',true,'orderId',o.id,'listingId',o.listing_id,
        'sellerId',o.seller_id,'itemCents',o.item_cents,'buyerFeeCents',o.buyer_fee_cents,
        'feePolicyVersion',o.fee_policy_version,'currency','USD')) is not true
    then return 'review'; end if;
  total := (o.snapshot->>'totalCents')::bigint;
  if total is null or total not between 1 and 20000 or total is distinct from
     o.item_cents+o.buyer_fee_cents+(o.snapshot->>'shippingCents')::bigint+(o.snapshot->>'taxCents')::bigint
    or not exists (select from rr_sandbox.ledger_entries where order_id=o.id
       having sum(amount_cents)=0
       and max(amount_cents) filter (where kind='gross_receivable')=total
       and max(amount_cents) filter (where kind='seller_item_liability')=-o.item_cents
       and max(amount_cents) filter (where kind='buyer_fee_revenue')=-o.buyer_fee_cents)
    then return 'review'; end if;
  select * into proof from rr_sandbox.charge_fee_evidence e where e.order_id=o.id
    and e.evidence @> jsonb_build_object('test',true,'orderId',o.id,'currency','USD',
        'paymentIntentId',o.payment_intent_id,'chargeId',e.charge_id,'grossCents',total);
  if not found then return 'review'; end if;

  -- Full matched refunds take priority over tracking and seller status.
  if o.refund_state='refunded' and o.refunded_cents=total and o.refund_pending_cents=0
    and exists (select from rr_sandbox.refunds r where r.order_id=o.id
      having bool_and(r.status='succeeded' and not r.needs_review
        and r.payment_intent_id=o.payment_intent_id and r.charge_id=proof.charge_id)
        and sum(r.amount_cents)=total)
    then return rack_chip.void_delivery(line_key,'refund'); end if;

  if o.refund_state<>'none' or o.refunded_cents<>0 or o.refund_pending_cents<>0
    or exists(select from rr_sandbox.refund_requests where order_id=o.id)
    or exists(select from rr_sandbox.refunds where order_id=o.id)
    or exists(select from rr_sandbox.order_issues where order_id=o.id)
    or exists(select from rr_sandbox.provider_risk_notices where order_id=o.id)
    or o.risk_status<>'clear'
    or not exists (select from rr_sandbox.risk_assessments r where r.order_id=o.id
      and r.decision='clear' and r.charge_id=proof.charge_id
      and r.checked_at between now()-interval '5 minutes' and now()+interval '1 second')
    or not exists (select from rr_sandbox.catalog l where l.id=o.listing_id and l.test
      and l.seller_id=o.seller_id and l.status='sold' and l.sold_order_id=o.id
      and l.moderation_status='active')
    or not exists (select from rr_sandbox.seller_protection_status s
      join rr_sandbox.seller_accounts a using(seller_id,account_id)
      where s.seller_id=o.seller_id and s.provider_ready and not s.held and a.phase='known'
      and s.checked_at between now()-interval '5 minutes' and now()+interval '1 second')
    or not exists (select from rr_sandbox.seller_cost_acceptances a
      join rr_sandbox.seller_cost_disclosures d using(order_id,disclosure_hash)
      where a.order_id=o.id and a.seller_id=o.seller_id and a.accepted_by=o.seller_id)
    then return 'review'; end if;

  select * into tracking from rr_sandbox.tracking_current where order_id=o.id;
  if not found then return 'pending'; end if;
  if tracking.needs_review or tracking.last_checked not between now()-interval '5 minutes' and now()+interval '1 second'
    or tracking.provider_status in ('RETURNED','FAILURE')
    or tracking.snapshot->>'status' is distinct from tracking.provider_status
    then return 'review'; end if;
  if tracking.provider_status<>'DELIVERED' then return 'pending'; end if;
  if not exists (select from rr_sandbox.label_attempts l where l.order_id=o.id and l.actor_id=o.seller_id
      and l.result->>'status'='SUCCESS' and l.transaction_id is not null
      and length(l.result->>'trackingNumber')>0 and length(l.quote->>'carrier')>0
      and tracking.snapshot @> jsonb_build_object('test',true,'source','shippo_transaction',
        'orderId',o.id,'requestId',l.request_id,'transactionId',l.transaction_id,
        'trackingNumber',l.result->>'trackingNumber','carrier',l.quote->>'carrier'))
    or jsonb_typeof(tracking.snapshot->'eventAt') is distinct from 'number'
    or (tracking.snapshot->>'eventAt') !~ '^[0-9]{13}$'
    then return 'review'; end if;
  delivered := to_timestamp((tracking.snapshot->>'eventAt')::bigint/1000.0);
  if delivered<o.created_at or delivered>tracking.last_checked or delivered>now() then return 'review'; end if;
  eligible := delivered+make_interval(secs=>item.hold_seconds);
  if eligible>now() then return 'pending'; end if;
  return rack_chip.record_delivery(line_key,item.buyer,item.seller,item.cents,item.title,
    item.brand,item.size,item.category,delivered,eligible);
end $$;
revoke all on function rack_chip.guard_test_item(),
  rack_chip.capture_test_item(uuid,text,text,text,integer),
  rack_chip.reconcile_test_order(uuid) from public,anon,authenticated,service_role;
commit;
