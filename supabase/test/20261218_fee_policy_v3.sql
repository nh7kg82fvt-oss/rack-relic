-- PRIVATE TEST DATABASE ONLY. Run once, in order, after the order ledger,
-- checkout quote refresh, seller protections, provider risk holds, startup
-- policy and $200 limit, fee_policy_v2 and seller_costs. The regression test
-- also loads refund_provider_inventory and settlement_simulation first.
-- This migration does not install credentials or enable hosted checkout.
-- Reconcile already-installed versions before applying on any test server.
--
-- Only new orders pay 5% rounded half up plus $1 once. Historical v1/v2
-- reservations, quotes and consents are unchanged, including on retries.
-- Fee and seller consent controls use the original reservation version.
-- No changes to settlement_simulation, which deliberately rejects v3.
-- Cost records are evidence only. Seller billing and actual provider fees
-- still require independent verification. All money release stays blocked.
BEGIN;

-- Require the existing guard chain. CREATE OR REPLACE below retains the
-- existing entry points, ownership, RLS, trigger bindings and runtime grants.
DO $$
BEGIN
 IF to_regprocedure('rr_sandbox.check_startup_exposure(uuid,bigint)') IS NULL
  OR to_regprocedure('rr_sandbox.check_seller_protection_baseline(uuid,uuid,bigint)') IS NULL
  OR to_regprocedure('rr_sandbox.guard_money_release_job()') IS NULL
  OR to_regprocedure('rr_sandbox.guard_checkout_seller_costs()') IS NULL
  OR to_regprocedure('rr_sandbox.guard_order_seller_costs()') IS NULL
  OR to_regclass('rr_sandbox.seller_cost_acceptances') IS NULL
  THEN RAISE EXCEPTION 'Missing sandbox protection or seller cost prerequisites'; END IF;
END $$;

ALTER TABLE rr_sandbox.orders
 ALTER COLUMN fee_policy_version SET DEFAULT 'rr-fees-v3',
 DROP CONSTRAINT rr_test_order_fee_policy_check,
 ADD CONSTRAINT rr_test_order_fee_policy_check CHECK (
  fee_policy_version IN ('rr-fees-v1','rr-fees-v2','rr-fees-v3') AND
  buyer_fee_cents = CASE fee_policy_version
   WHEN 'rr-fees-v1' THEN (item_cents*4+50)/100
   WHEN 'rr-fees-v2' THEN (item_cents*5+50)/100+50
   WHEN 'rr-fees-v3' THEN (item_cents*5+50)/100+100
  END
 );

CREATE OR REPLACE FUNCTION rr_sandbox.check_fee_policy_document(p_document jsonb,p_version text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_version IS NULL OR p_version NOT IN ('rr-fees-v1','rr-fees-v2','rr-fees-v3')
  THEN RAISE EXCEPTION 'Unknown fee policy'; END IF;
 IF p_document IS NULL OR jsonb_typeof(p_document)<>'object' THEN RAISE EXCEPTION 'Fee policy document required'; END IF;
 IF p_document ? 'feePolicyVersion' THEN
  IF jsonb_typeof(p_document->'feePolicyVersion') IS DISTINCT FROM 'string'
   OR (p_document->>'feePolicyVersion') IS DISTINCT FROM p_version
   THEN RAISE EXCEPTION 'Fee policy version mismatch'; END IF;
 ELSIF p_version IS DISTINCT FROM 'rr-fees-v1' THEN RAISE EXCEPTION 'Fee policy version required';
 END IF;
END $$;

CREATE OR REPLACE FUNCTION rr_sandbox.guard_order_fee_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' AND NEW.fee_policy_version IS DISTINCT FROM 'rr-fees-v3'
  THEN RAISE EXCEPTION 'New test orders require rr-fees-v3'; END IF;
 IF TG_OP='UPDATE' THEN
  IF NEW.fee_policy_version IS DISTINCT FROM OLD.fee_policy_version
   OR NEW.item_cents IS DISTINCT FROM OLD.item_cents
   OR NEW.buyer_fee_cents IS DISTINCT FROM OLD.buyer_fee_cents
   THEN RAISE EXCEPTION 'Reserved order fee policy and amounts are immutable'; END IF;
  IF OLD.snapshot IS NOT NULL AND NEW.snapshot IS DISTINCT FROM OLD.snapshot
   THEN RAISE EXCEPTION 'Saved order snapshot is immutable'; END IF;
 END IF;
 IF NEW.snapshot IS NOT NULL THEN
  PERFORM rr_sandbox.check_fee_policy_document(NEW.snapshot,NEW.fee_policy_version);
  IF (NEW.snapshot->'itemCents') IS DISTINCT FROM to_jsonb(NEW.item_cents)
   OR (NEW.snapshot->'buyerFeeCents') IS DISTINCT FROM to_jsonb(NEW.buyer_fee_cents)
   THEN RAISE EXCEPTION 'Snapshot fee amounts differ from reservation'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.rr_test_reserve(p_order uuid,p_listing uuid,p_buyer uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=rr_sandbox,pg_temp AS $$
DECLARE l catalog; o orders;
BEGIN
 IF p_order IS NULL OR p_listing IS NULL OR p_buyer IS NULL THEN RAISE EXCEPTION 'Order identity required'; END IF;
 -- Keep the existing catalog -> order lock order used by payment recovery.
 SELECT * INTO l FROM catalog WHERE id=p_listing FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Listing unavailable'; END IF;
 SELECT * INTO o FROM orders WHERE id=p_order;
 IF FOUND THEN
  IF o.buyer_id<>p_buyer OR o.listing_id<>p_listing THEN RAISE EXCEPTION 'Order identity mismatch'; END IF;
  RETURN to_jsonb(o);
 END IF;
 IF l.status<>'published' OR l.moderation_status<>'active' OR l.seller_id=p_buyer THEN RAISE EXCEPTION 'Listing unavailable'; END IF;
 IF EXISTS(SELECT 1 FROM orders WHERE listing_id=l.id AND state IN ('reserved','checkout_open','payment_pending','paid')) THEN RAISE EXCEPTION 'Listing already reserved'; END IF;
 INSERT INTO orders(id,listing_id,buyer_id,seller_id,listing_version,listing_updated_at,item_cents,buyer_fee_cents,fee_policy_version,state)
 -- Compute once on the item subtotal, excluding tax and shipping.
 VALUES(p_order,l.id,p_buyer,l.seller_id,l.version,l.updated_at,l.price_cents,(l.price_cents*5+50)/100+100,'rr-fees-v3','reserved') RETURNING * INTO o;
 RETURN to_jsonb(o);
END $$;

-- Preserve seller disclosure hashes, access checks, cost ceilings and
-- reconciliation rules from 20261103_seller_costs. Both versions require
-- the seller's exact consent. A v2 disclosure cannot authorize a v3 quote.

CREATE OR REPLACE FUNCTION rr_sandbox.seller_cost_order(p_order uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o rr_sandbox.orders; q jsonb; d jsonb; result jsonb; paid timestamptz;
BEGIN
 SELECT * INTO o FROM rr_sandbox.orders WHERE id=p_order;
 IF NOT FOUND OR o.fee_policy_version NOT IN ('rr-fees-v2','rr-fees-v3') THEN RAISE EXCEPTION 'Seller cost policy required'; END IF;
 SELECT payload INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=o.id;
 SELECT coalesce(o.snapshot,a.snapshot) INTO q FROM (SELECT 1) z
  LEFT JOIN rr_sandbox.checkout_attempts a ON a.order_id=o.id;
 IF q IS NULL THEN RAISE EXCEPTION 'Prepared checkout snapshot required'; END IF;
 result:=jsonb_build_object('test',true,'orderId',o.id,'sellerId',o.seller_id,'currency','USD',
  'feePolicyVersion',o.fee_policy_version,'itemCents',o.item_cents,'buyerFeeCents',o.buyer_fee_cents,
  'shippingCents',q->'shippingCents','taxCents',q->'taxCents','totalCents',q->'totalCents',
  'settlementPeriod',coalesce(d->>'settlementPeriod',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM')),
  'payoutBatchId',coalesce(d->>'payoutBatchId',o.id::text));
 SELECT min(processed_at) INTO paid FROM rr_sandbox.provider_events WHERE order_id=o.id
  AND event_type IN ('checkout.session.completed','checkout.session.async_payment_succeeded');
 IF paid IS NOT NULL AND o.payment_intent_id IS NOT NULL THEN
  result:=result||jsonb_build_object('paidAt',floor(extract(epoch FROM paid)*1000)::bigint);
 END IF;
 RETURN result;
END $$;

CREATE OR REPLACE FUNCTION rr_sandbox.seller_cost_review(p_actor uuid,p_order uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o rr_sandbox.orders; d rr_sandbox.seller_cost_disclosures; a rr_sandbox.seller_cost_acceptances;
 costs jsonb; prior jsonb; acceptance jsonb; projected jsonb;
BEGIN
 SELECT * INTO o FROM rr_sandbox.orders WHERE id=p_order;
 IF NOT FOUND OR p_actor IS NULL OR p_actor NOT IN (o.seller_id,o.buyer_id) THEN RAISE EXCEPTION 'Order unavailable'; END IF;
 -- Historical orders expose their saved figures for a clear held explanation.
 -- They never enter the new disclosure, cost assessment or consent workflow.
 IF o.fee_policy_version='rr-fees-v1' THEN
  RETURN jsonb_build_object('test',true,'orderId',o.id,'feePolicyVersion',o.fee_policy_version,
   'order',jsonb_build_object('orderId',o.id,'sellerId',o.seller_id,'feePolicyVersion',o.fee_policy_version,
    'itemCents',o.item_cents,'buyerFeeCents',o.buyer_fee_cents),
   'disclosure',NULL,'acceptance',NULL,'costs','[]'::jsonb,'priorAllocations','[]'::jsonb,'releaseEnabled',false);
 END IF;
 projected:=rr_sandbox.seller_cost_order(o.id);
 SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=o.id;
 SELECT * INTO a FROM rr_sandbox.seller_cost_acceptances WHERE order_id=o.id;
 IF a.order_id IS NOT NULL THEN acceptance:=jsonb_build_object('test',true,'source','server_verified_session','authenticated',true,
  'orderId',o.id,'sellerId',o.seller_id,'policyVersion','rr-seller-costs-v1','feePolicyVersion',o.fee_policy_version,
  'disclosureHash',a.disclosure_hash,'authenticatedAt',floor(extract(epoch FROM a.accepted_at)*1000)::bigint); END IF;
 SELECT coalesce(jsonb_agg(evidence ORDER BY kind),'[]'::jsonb) INTO costs
  FROM rr_sandbox.seller_cost_allocations WHERE order_id=o.id;
 -- Bounded, complete current allocations for shared obligations and receipts.
 IF (SELECT count(*) FROM rr_sandbox.seller_cost_allocations p WHERE p.seller_id=o.seller_id)>10000
  THEN RAISE EXCEPTION 'Cost allocation review limit; reconciliation required'; END IF;
 SELECT coalesce(jsonb_agg(evidence ORDER BY order_id,kind),'[]'::jsonb) INTO prior
  FROM rr_sandbox.seller_cost_allocations WHERE seller_id=o.seller_id;
 RETURN jsonb_build_object('test',true,'orderId',o.id,'feePolicyVersion',o.fee_policy_version,'order',projected,
  'disclosure',CASE WHEN d.order_id IS NULL THEN NULL ELSE d.payload||jsonb_build_object('hash',d.disclosure_hash) END,
  'acceptance',acceptance,'costs',costs,'priorAllocations',prior,'releaseEnabled',false);
END $$;

CREATE OR REPLACE FUNCTION public.rr_test_prepare_seller_cost_disclosure(p_actor uuid,p_order uuid,p_document text,p_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE o rr_sandbox.orders; a rr_sandbox.checkout_attempts; d rr_sandbox.seller_cost_disclosures;
 p jsonb; q jsonb; required text[]:=ARRAY['test','policyVersion','feePolicyVersion','orderId','sellerId','currency',
 'itemCents','buyerFeeCents','shippingCents','taxCents','totalCents','settlementPeriod','payoutBatchId',
 'maxTotalCents','costCaps','selectedInsurance','createdAt'];
BEGIN
 SELECT * INTO o FROM rr_sandbox.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR p_actor IS NULL OR p_actor<>o.seller_id THEN RAISE EXCEPTION 'Seller order unavailable'; END IF;
 IF o.fee_policy_version NOT IN ('rr-fees-v2','rr-fees-v3') THEN RAISE EXCEPTION 'Seller cost policy required'; END IF;
 IF p_document IS NULL OR octet_length(p_document)>8192 OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
  OR encode(sha256(convert_to('rr-cost-disclosure-v1'||chr(10)||p_document,'UTF8')),'hex')<>p_hash
  THEN RAISE EXCEPTION 'Invalid seller cost disclosure hash'; END IF;
 p:=p_document::jsonb;
 SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=o.id;
 IF FOUND THEN
  IF d.document IS DISTINCT FROM p_document OR d.disclosure_hash IS DISTINCT FROM p_hash
   THEN RAISE EXCEPTION 'Seller cost disclosure is immutable; new order required'; END IF;
  RETURN rr_sandbox.seller_cost_review(p_actor,p_order);
 END IF;
 SELECT * INTO a FROM rr_sandbox.checkout_attempts WHERE order_id=o.id FOR UPDATE;
 IF NOT FOUND OR a.phase<>'prepared' OR a.dispatched_at IS NOT NULL OR a.session_id IS NOT NULL
  OR a.quote_expires_at<=clock_timestamp() OR o.state<>'reserved' OR o.snapshot IS NOT NULL
  THEN RAISE EXCEPTION 'Fresh prepared checkout required before seller disclosure'; END IF;
 q:=rr_sandbox.seller_cost_order(p_order);
 IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR NOT(p ?& required)
  OR EXISTS(SELECT 1 FROM jsonb_object_keys(p) k WHERE NOT(k=ANY(required)))
  OR p->'test' IS DISTINCT FROM 'true'::jsonb OR p->>'policyVersion' IS DISTINCT FROM 'rr-seller-costs-v1'
  OR EXISTS(SELECT 1 FROM jsonb_each(q-'paidAt') e WHERE p->e.key IS DISTINCT FROM e.value)
  OR jsonb_typeof(p->'selectedInsurance') IS DISTINCT FROM 'boolean'
  THEN RAISE EXCEPTION 'Invalid or unbound seller cost disclosure'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_each(p) WHERE key IN ('itemCents','buyerFeeCents','shippingCents','taxCents','totalCents','maxTotalCents','createdAt')
  AND (jsonb_typeof(value)<>'number' OR value::text !~ '^[0-9]+$'))
  OR (p->>'maxTotalCents')::numeric NOT BETWEEN 0 AND o.item_cents
  OR (p->>'createdAt')::numeric NOT BETWEEN extract(epoch FROM clock_timestamp())*1000-300000 AND extract(epoch FROM clock_timestamp())*1000+30000
  OR (p->>'createdAt')::numeric>extract(epoch FROM clock_timestamp())*1000
  THEN RAISE EXCEPTION 'Invalid seller cost disclosure amounts or time'; END IF;
 IF jsonb_typeof(p->'costCaps') IS DISTINCT FROM 'object'
  OR NOT(p->'costCaps' ?& ARRAY['processing','radar','connect_active_account','payout','insurance'])
  OR EXISTS(SELECT 1 FROM jsonb_each(p->'costCaps') WHERE key NOT IN ('processing','radar','connect_active_account','payout','insurance')
   OR jsonb_typeof(value)<>'number' OR value::text !~ '^[0-9]+$' OR value::numeric NOT BETWEEN 0 AND o.item_cents)
  OR (p->'selectedInsurance'='false'::jsonb AND p->'costCaps'->'insurance'<>'0'::jsonb)
  THEN RAISE EXCEPTION 'Known seller cost caps required'; END IF;
 INSERT INTO rr_sandbox.seller_cost_disclosures(order_id,seller_id,document,payload,disclosure_hash,created_by)
  VALUES(o.id,o.seller_id,p_document,p,p_hash,p_actor);
 RETURN rr_sandbox.seller_cost_review(p_actor,p_order);
END $$;

CREATE OR REPLACE FUNCTION public.rr_test_accept_seller_costs(p_actor uuid,p_order uuid,p_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE o rr_sandbox.orders; d rr_sandbox.seller_cost_disclosures; a rr_sandbox.seller_cost_acceptances;
BEGIN
 SELECT * INTO o FROM rr_sandbox.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR p_actor IS NULL OR p_actor<>o.seller_id OR o.fee_policy_version NOT IN ('rr-fees-v2','rr-fees-v3') THEN RAISE EXCEPTION 'Seller order unavailable'; END IF;
 SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=o.id;
 IF NOT FOUND OR p_hash IS NULL OR p_hash<>d.disclosure_hash THEN RAISE EXCEPTION 'Exact seller disclosure acceptance required'; END IF;
 SELECT * INTO a FROM rr_sandbox.seller_cost_acceptances WHERE order_id=o.id;
 IF FOUND THEN RETURN rr_sandbox.seller_cost_review(p_actor,p_order); END IF;
 IF o.state<>'reserved' OR NOT EXISTS(SELECT 1 FROM rr_sandbox.checkout_attempts WHERE order_id=o.id AND phase='prepared'
  AND dispatched_at IS NULL AND session_id IS NULL AND quote_expires_at>clock_timestamp())
  THEN RAISE EXCEPTION 'Seller acceptance required before checkout dispatch'; END IF;
 INSERT INTO rr_sandbox.seller_cost_acceptances(order_id,seller_id,disclosure_hash,accepted_by)
  VALUES(o.id,o.seller_id,d.disclosure_hash,p_actor);
 RETURN rr_sandbox.seller_cost_review(p_actor,p_order);
END $$;

CREATE OR REPLACE FUNCTION rr_sandbox.guard_checkout_seller_costs() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE d rr_sandbox.seller_cost_disclosures; v text;
BEGIN
 SELECT fee_policy_version INTO v FROM rr_sandbox.orders WHERE id=NEW.order_id;
 IF v='rr-fees-v1' THEN RETURN NEW; END IF;
 IF v IS NULL OR v NOT IN ('rr-fees-v2','rr-fees-v3') THEN RAISE EXCEPTION 'Unknown seller cost policy'; END IF;
 SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=NEW.order_id;
 IF TG_OP='UPDATE' AND d.order_id IS NOT NULL AND (NEW.input IS DISTINCT FROM OLD.input OR NEW.snapshot IS DISTINCT FROM OLD.snapshot)
  THEN RAISE EXCEPTION 'Seller disclosure freezes checkout quote; new order required'; END IF;
 IF NEW.phase<>'prepared' THEN
  IF NOT EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_acceptances WHERE order_id=NEW.order_id)
   THEN RAISE EXCEPTION 'Seller cost acceptance required before checkout dispatch' USING ERRCODE='RR001'; END IF;
  IF d.order_id IS NULL OR NOT EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_acceptances WHERE order_id=NEW.order_id AND disclosure_hash=d.disclosure_hash)
   THEN RAISE EXCEPTION 'Seller cost acceptance does not match disclosure'; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_each(NEW.snapshot) e WHERE e.key IN ('itemCents','buyerFeeCents','shippingCents','taxCents','totalCents') AND d.payload->e.key IS DISTINCT FROM e.value)
   THEN RAISE EXCEPTION 'Accepted seller cost snapshot mismatch'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION rr_sandbox.guard_order_seller_costs() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE d rr_sandbox.seller_cost_disclosures;
BEGIN
 IF NEW.fee_policy_version IN ('rr-fees-v2','rr-fees-v3') AND NEW.snapshot IS NOT NULL AND (TG_OP='INSERT' OR OLD.snapshot IS NULL) THEN
  SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=NEW.id;
  IF d.order_id IS NULL OR NOT EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_acceptances WHERE order_id=NEW.id AND disclosure_hash=d.disclosure_hash)
   OR EXISTS(SELECT 1 FROM jsonb_each(NEW.snapshot) e WHERE e.key IN ('itemCents','buyerFeeCents','shippingCents','taxCents','totalCents') AND d.payload->e.key IS DISTINCT FROM e.value)
   THEN RAISE EXCEPTION 'Accepted seller cost disclosure required for saved checkout'; END IF;
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.rr_test_record_seller_cost(p_actor uuid,p_order uuid,p_evidence jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE o rr_sandbox.orders; d rr_sandbox.seller_cost_disclosures; previous rr_sandbox.seller_cost_allocations;
 e jsonb:=p_evidence; k text; ph text; ob text; ref text; amount bigint; total bigint; used bigint; lock_key text;
 allowed text[]:=ARRAY['test','verified','source','obligationKey','orderId','sellerId','kind','phase','amountCents',
 'sourceTotalCents','sourceReference','currency','observedAt','scope','period','payoutBatchId','payoutReference'];
BEGIN
 -- The trusted repository additionally restricts this RPC to its configured
 -- participating operator. Browser callers receive no record-cost route.
 SELECT * INTO o FROM rr_sandbox.orders WHERE id=p_order FOR UPDATE;
 IF NOT FOUND OR p_actor IS NULL OR p_actor NOT IN (o.seller_id,o.buyer_id) OR o.fee_policy_version NOT IN ('rr-fees-v2','rr-fees-v3')
  THEN RAISE EXCEPTION 'Versioned participant order required'; END IF;
 SELECT * INTO d FROM rr_sandbox.seller_cost_disclosures WHERE order_id=o.id;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_acceptances WHERE order_id=o.id AND disclosure_hash=d.disclosure_hash)
  THEN RAISE EXCEPTION 'Accepted seller cost disclosure required'; END IF;
 IF e IS NULL OR jsonb_typeof(e)<>'object' OR NOT(e ?& ARRAY['test','verified','source','obligationKey','orderId','sellerId','kind','phase',
  'amountCents','sourceTotalCents','sourceReference','currency','observedAt','scope'])
  OR EXISTS(SELECT 1 FROM jsonb_object_keys(e) x WHERE NOT(x=ANY(allowed)))
  OR e->'test' IS DISTINCT FROM 'true'::jsonb OR e->'verified' IS DISTINCT FROM 'true'::jsonb
  OR e->>'orderId' IS DISTINCT FROM o.id::text OR e->>'sellerId' IS DISTINCT FROM o.seller_id::text
  OR e->>'currency' IS DISTINCT FROM 'USD' THEN RAISE EXCEPTION 'Invalid verified seller cost evidence'; END IF;
 k:=e->>'kind';ph:=e->>'phase';ref:=e->>'sourceReference';
 IF k IS NULL OR k NOT IN ('processing','radar','connect_active_account','payout','insurance') OR ph IS NULL OR ph NOT IN ('reserved','confirmed')
  OR EXISTS(SELECT 1 FROM jsonb_each(e) WHERE key IN ('amountCents','sourceTotalCents','observedAt')
   AND (jsonb_typeof(value)<>'number' OR value::text !~ '^[0-9]+$'))
  OR (e->>'amountCents')::numeric NOT BETWEEN 0 AND 10000000
  OR (e->>'sourceTotalCents')::numeric NOT BETWEEN 0 AND 30000000
  OR (e->>'observedAt')::numeric NOT BETWEEN 1000000000000 AND extract(epoch FROM clock_timestamp())*1000+30000
  THEN RAISE EXCEPTION 'Invalid seller cost kind, phase or integer amounts'; END IF;
 amount:=(e->>'amountCents')::bigint;total:=(e->>'sourceTotalCents')::bigint;
 ob:=CASE k WHEN 'connect_active_account' THEN k||':'||o.seller_id||':'||(d.payload->>'settlementPeriod')
  WHEN 'payout' THEN k||':'||(d.payload->>'payoutBatchId') ELSE k||':'||o.id END;
 IF e->>'obligationKey' IS DISTINCT FROM ob OR amount>total OR amount>(d.payload->'costCaps'->>k)::bigint
  OR k='insurance' AND d.payload->'selectedInsurance'<>'true'::jsonb
  OR k='connect_active_account' AND (e->>'scope' IS DISTINCT FROM 'seller_month' OR e->>'period' IS DISTINCT FROM d.payload->>'settlementPeriod')
  OR k='payout' AND (e->>'scope' IS DISTINCT FROM 'payout' OR e->>'payoutBatchId' IS DISTINCT FROM d.payload->>'payoutBatchId')
  OR k IN ('processing','radar','insurance') AND e->>'scope' IS DISTINCT FROM 'order'
  OR k<>'connect_active_account' AND e ? 'period'
  OR k<>'payout' AND (e ? 'payoutBatchId' OR e ? 'payoutReference')
  THEN RAISE EXCEPTION 'Seller cost scope, disclosure cap or selection mismatch'; END IF;
 IF ph='reserved' THEN
  IF e->>'source' IS DISTINCT FROM 'disclosed_reserve' OR e->'sourceReference' IS DISTINCT FROM 'null'::jsonb OR e ? 'payoutReference'
   THEN RAISE EXCEPTION 'Invalid seller cost reservation'; END IF;
 ELSE
  IF e->>'source' IS DISTINCT FROM 'provider_receipt' OR ref IS NULL OR length(ref)>200
   OR ref !~ '^[A-Za-z][A-Za-z0-9_]*(:[A-Za-z0-9_.-]+)*$'
   OR k='payout' AND (e->>'payoutReference' IS NULL OR e->>'payoutReference' !~ '^po_[A-Za-z0-9]+$')
   THEN RAISE EXCEPTION 'Bound provider receipt required'; END IF;
 END IF;
 -- Same lock order for every source/obligation pair. Hash collisions only
 -- serialize unrelated work; they cannot bypass aggregate enforcement.
 FOR lock_key IN SELECT x FROM unnest(ARRAY['obligation:'||ob,'source:'||coalesce(ref,ob)]) x ORDER BY x LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended(lock_key,0));
 END LOOP;
 SELECT * INTO previous FROM rr_sandbox.seller_cost_allocations WHERE order_id=o.id AND kind=k FOR UPDATE;
 IF FOUND AND previous.phase='confirmed' THEN
  IF previous.evidence-'observedAt' IS DISTINCT FROM e-'observedAt' THEN RAISE EXCEPTION 'Confirmed seller cost is immutable; reconciliation required'; END IF;
  RETURN rr_sandbox.seller_cost_review(p_actor,p_order);
 END IF;
 IF previous.order_id IS NOT NULL AND previous.phase='reserved' AND ph='confirmed' AND amount>previous.amount_cents
  THEN RAISE EXCEPTION 'Additional seller cost reservation required'; END IF;
 IF ph='confirmed' THEN
  IF o.state<>'paid' OR o.payment_intent_id IS NULL OR o.refund_state<>'none' OR o.refunded_cents<>0 OR o.refund_pending_cents<>0
   OR EXISTS(SELECT 1 FROM rr_sandbox.refunds WHERE order_id=o.id)
   OR EXISTS(SELECT 1 FROM rr_sandbox.refund_requests WHERE order_id=o.id)
   OR NOT EXISTS(SELECT 1 FROM rr_sandbox.provider_events WHERE order_id=o.id AND event_type IN ('checkout.session.completed','checkout.session.async_payment_succeeded'))
   OR NOT EXISTS(SELECT 1 FROM rr_sandbox.ledger_entries WHERE order_id=o.id AND kind='gross_receivable' AND amount_cents=(d.payload->>'totalCents')::bigint)
   THEN RAISE EXCEPTION 'Signed paid order without refund activity required'; END IF;
  IF k='processing' AND NOT EXISTS(SELECT 1 FROM rr_sandbox.charge_fee_evidence WHERE order_id=o.id
   AND balance_transaction_id||':fee'=ref AND (evidence->>'feeCents')::bigint=amount AND (evidence->>'feeCents')::bigint=total)
   THEN RAISE EXCEPTION 'Original verified charge fee receipt required'; END IF;
 END IF;
 SELECT coalesce(sum(amount_cents),0) INTO used FROM rr_sandbox.seller_cost_allocations WHERE order_id=o.id AND kind<>k;
 IF used+amount>o.item_cents OR used+amount>(d.payload->>'maxTotalCents')::bigint
  THEN RAISE EXCEPTION 'Seller proceeds or total disclosed cost cap exceeded'; END IF;
 IF EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_allocations WHERE obligation_key=ob AND NOT(order_id=o.id AND kind=k)
  AND (seller_id<>o.seller_id OR kind<>k OR phase='confirmed' AND source_total_cents<>total))
  THEN RAISE EXCEPTION 'Cost obligation source conflict'; END IF;
 SELECT coalesce(sum(amount_cents),0) INTO used FROM rr_sandbox.seller_cost_allocations WHERE obligation_key=ob AND NOT(order_id=o.id AND kind=k);
 IF used+amount>total THEN RAISE EXCEPTION 'Shared cost obligation already allocated'; END IF;
 IF ref IS NOT NULL THEN
  IF EXISTS(SELECT 1 FROM rr_sandbox.seller_cost_allocations WHERE source_reference=ref AND NOT(order_id=o.id AND kind=k)
   AND (seller_id<>o.seller_id OR kind<>k OR source_total_cents<>total)) THEN RAISE EXCEPTION 'Provider cost source conflict'; END IF;
  SELECT coalesce(sum(amount_cents),0) INTO used FROM rr_sandbox.seller_cost_allocations WHERE source_reference=ref AND NOT(order_id=o.id AND kind=k);
  IF used+amount>total THEN RAISE EXCEPTION 'Provider receipt already allocated'; END IF;
 END IF;
 IF previous.order_id IS NOT NULL AND previous.evidence-'observedAt'=e-'observedAt' THEN RETURN rr_sandbox.seller_cost_review(p_actor,p_order); END IF;
 INSERT INTO rr_sandbox.seller_cost_allocations(order_id,kind,obligation_key,seller_id,phase,amount_cents,source_total_cents,source_reference,evidence,recorded_by,confirmed_by,confirmed_at)
  VALUES(o.id,k,ob,o.seller_id,ph,amount,total,ref,e,p_actor,CASE WHEN ph='confirmed' THEN p_actor END,CASE WHEN ph='confirmed' THEN clock_timestamp() END)
 ON CONFLICT(order_id,kind) DO UPDATE SET phase=excluded.phase,amount_cents=excluded.amount_cents,source_total_cents=excluded.source_total_cents,
  source_reference=excluded.source_reference,evidence=excluded.evidence,confirmed_by=excluded.confirmed_by,confirmed_at=excluded.confirmed_at;
 IF ph='confirmed' THEN
  INSERT INTO rr_sandbox.ledger_entries(order_id,kind,amount_cents) VALUES
   (o.id,'seller_cost_recovery_'||k,amount),(o.id,'provider_cost_payable_'||k,-amount);
 END IF;
 RETURN rr_sandbox.seller_cost_review(p_actor,p_order);
END $$;

REVOKE ALL ON FUNCTION rr_sandbox.check_fee_policy_document(jsonb,text),rr_sandbox.guard_order_fee_policy(),
 rr_sandbox.seller_cost_order(uuid),rr_sandbox.seller_cost_review(uuid,uuid),
 rr_sandbox.guard_checkout_seller_costs(),rr_sandbox.guard_order_seller_costs()
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.rr_test_reserve(uuid,uuid,uuid),
 public.rr_test_prepare_seller_cost_disclosure(uuid,uuid,text,text),public.rr_test_accept_seller_costs(uuid,uuid,text),
 public.rr_test_record_seller_cost(uuid,uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.rr_test_reserve(uuid,uuid,uuid),
 public.rr_test_prepare_seller_cost_disclosure(uuid,uuid,text,text),public.rr_test_accept_seller_costs(uuid,uuid,text),
 public.rr_test_record_seller_cost(uuid,uuid,jsonb) TO service_role;
COMMIT;
