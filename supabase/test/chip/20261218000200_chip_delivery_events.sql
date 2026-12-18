-- Private points pilot only. No payment, wallet, public RPC or webhook integration.
-- The caller must independently verify a paid item and the end of its return hold.
-- 'verified_at' is the final eligibility time used for points and activity history.
alter table rack_chip.deliveries add column delivered_at timestamptz;

-- Keep a reversal even if its delivery has not arrived yet.
create table rack_chip.delivery_voids (
  order_line text primary key check (order_line ~ '^[[:graph:]]{1,200}$'),
  reason text not null check (reason in ('refund','return','dispute')),
  voided_at timestamptz not null default now()
);
alter table rack_chip.delivery_voids enable row level security;
revoke all on rack_chip.delivery_voids from public, anon, authenticated;

create function rack_chip.guard_delivery() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'voided_at') is distinct from (to_jsonb(old) - 'voided_at')
       or (old.voided_at is not null and new.voided_at is distinct from old.voided_at) then
      raise exception 'Cannot change a delivery snapshot or reopen a reversal';
    end if;
  else
    if new.delivered_at is null or not isfinite(new.delivered_at)
       or new.verified_at < new.delivered_at or new.verified_at > now()
       or new.voided_at is not null then
      raise exception 'Delivery or return hold has not cleared';
    end if;
    if new.order_line !~ '^[[:graph:]]{1,200}$'
       or length(btrim(new.title)) < 3 or length(new.title) > 100
       or length(btrim(new.brand)) < 1 or length(new.brand) > 60
       or length(btrim(new.size)) < 1 or length(new.size) > 30
       or (new.title || new.brand || new.size) ~ '[[:cntrl:]]' then
      raise exception 'Invalid delivery snapshot';
    end if;
    if exists (select from rack_chip.delivery_voids where order_line=new.order_line) then
      raise exception 'Delivery already reversed';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function rack_chip.guard_delivery() from public, anon, authenticated;
create trigger chip_guard_delivery before insert or update on rack_chip.deliveries
  for each row execute function rack_chip.guard_delivery();

create function rack_chip.record_delivery(
  p_line text, p_buyer uuid, p_seller uuid, p_cents integer, p_title text,
  p_brand text, p_size text, p_category text, p_delivered timestamptz, p_eligible timestamptz
) returns text language plpgsql set search_path='' as $$
declare
  previous rack_chip.deliveries%rowtype;
begin
  -- Serialize confirmation and reversal even before a delivery row exists.
  perform pg_advisory_xact_lock(hashtextextended(p_line, 1));
  if exists (select from rack_chip.delivery_voids where order_line=p_line) then
    return 'voided';
  end if;
  select * into previous from rack_chip.deliveries where order_line=p_line;
  if found then
    if previous.voided_at is not null then return 'voided'; end if;
    if (previous.buyer, previous.seller, previous.item_cents, previous.title,
        previous.brand, previous.size, previous.category, previous.delivered_at, previous.verified_at)
       is distinct from
       (p_buyer, p_seller, p_cents, p_title, p_brand, p_size, p_category, p_delivered, p_eligible) then
      raise exception 'Conflicting delivery for existing order line';
    end if;
    return 'duplicate';
  end if;
  insert into rack_chip.deliveries
    (order_line,buyer,seller,item_cents,title,brand,size,category,delivered_at,verified_at)
    values (p_line,p_buyer,p_seller,p_cents,p_title,p_brand,p_size,p_category,p_delivered,p_eligible);
  return 'recorded';
end;
$$;
revoke all on function rack_chip.record_delivery(text,uuid,uuid,integer,text,text,text,text,timestamptz,timestamptz)
  from public, anon, authenticated;

create function rack_chip.void_delivery(p_line text, p_reason text)
returns text language plpgsql set search_path='' as $$
declare
  sale rack_chip.deliveries%rowtype;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_line, 1));
  insert into rack_chip.delivery_voids(order_line,reason) values (p_line,p_reason)
    on conflict (order_line) do nothing;
  if not found then return 'duplicate'; end if;
  select * into sale from rack_chip.deliveries where order_line=p_line;
  if found and sale.voided_at is null then
    -- Share the balance lock used by chip_account for boost redemption.
    perform pg_advisory_xact_lock(hashtextextended(least(sale.buyer,sale.seller)::text,0));
    perform pg_advisory_xact_lock(hashtextextended(greatest(sale.buyer,sale.seller)::text,0));
    update rack_chip.deliveries set voided_at=now() where order_line=p_line;
  end if;
  return 'voided';
end;
$$;
revoke all on function rack_chip.void_delivery(text,text) from public, anon, authenticated;
