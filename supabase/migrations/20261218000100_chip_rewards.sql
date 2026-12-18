-- Chip points have no monetary value. No triggers on checkout, payouts or listings.
create schema rack_chip;
revoke all on schema rack_chip from public, anon, authenticated;
create table rack_chip.bonuses(
  member uuid primary key references auth.users on delete cascade,
  earned_at timestamptz not null default now()
);
create table rack_chip.boosts(
  member uuid not null references auth.users on delete cascade,
  listing_id uuid not null,
  started_at timestamptz not null default now(),
  primary key (member,started_at,listing_id)
);
create index on rack_chip.boosts(started_at,listing_id);
-- One immutable line snapshot per settled item. Only trusted backend ingestion
-- may populate it after verified delivery. Void on refund, return or dispute.
create table rack_chip.deliveries(
  order_line text primary key check (length(trim(order_line))>0),
  buyer uuid not null references auth.users on delete cascade,
  seller uuid not null references auth.users on delete cascade,
  item_cents integer not null check (item_cents between 100 and 10000000),
  title text not null, brand text not null, size text not null,
  category text not null check(category in ('Clothing','Sneakers','Bags','Accessories')),
  verified_at timestamptz not null,
  voided_at timestamptz,
  check(buyer <> seller)
);
create index on rack_chip.deliveries(buyer,verified_at);
create index on rack_chip.deliveries(seller,verified_at);
alter table rack_chip.bonuses enable row level security;
alter table rack_chip.boosts enable row level security;
alter table rack_chip.deliveries enable row level security;
revoke all on all tables in schema rack_chip from public, anon, authenticated;

create function rack_chip.activity(who uuid)
returns table(label text, points int, at_time timestamptz)
language sql stable set search_path='' as $$
  select 'Listing bonus',500,earned_at from rack_chip.bonuses where member=who
  union all select 'Listing boost',-500,started_at from rack_chip.boosts where member=who
  union all select 'Verified purchase',item_cents/20,verified_at from rack_chip.deliveries
    where buyer=who and verified_at<=now()
  union all select 'Purchase reversal',-(item_cents/20),voided_at from rack_chip.deliveries
    where buyer=who and verified_at<=now() and voided_at is not null
  union all select 'First verified sale',250,min(verified_at) from rack_chip.deliveries
    where seller=who and voided_at is null and verified_at<=now() having count(*)>0;
$$;
revoke all on function rack_chip.activity(uuid) from public,anon,authenticated;

create function rack_chip.in_feed()
returns setof uuid language sql stable set search_path='' as $$
  select id from public.listings where status='published' and moderation_status='active'
  order by created_at desc, id desc limit 100;
$$;
revoke all on function rack_chip.in_feed() from public,anon,authenticated;

create function public.chip_featured()
returns table(listing_id uuid,expires_at timestamptz)
language sql stable security definer set search_path='' as $$
  select b.listing_id,b.started_at+interval '24 hours'
  from rack_chip.boosts b join public.listings l on l.id=b.listing_id and l.seller_id=b.member
  where b.started_at>now()-interval '24 hours' and l.status='published'
    and l.moderation_status='active' and l.photo_path is not null;
$$;
revoke all on function public.chip_featured() from public;
grant execute on function public.chip_featured() to anon, authenticated;

create function public.chip_account(action text default 'view',target uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
begin
  if actor is null or not exists(select from auth.users where id=actor) then
    raise exception 'Sign in required';
  end if;
  if action in ('claim','boost') then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text, 0));
    if action='claim' then
      insert into rack_chip.bonuses(member) select actor where exists(
        select from public.listings where seller_id=actor and status='published'
          and moderation_status='active' and nullif(photo_path,'') is not null
      ) on conflict do nothing;
    elsif exists(
      select from public.listings where id=target and id in (select rack_chip.in_feed()) and seller_id=actor and status='published'
        and moderation_status='active' and nullif(photo_path,'') is not null
    ) and not exists(
      select from rack_chip.boosts where listing_id=target and started_at>now()-interval '24 hours'
    ) and (select coalesce(sum(points),0) from rack_chip.activity(actor))>=500 then
      insert into rack_chip.boosts(member,listing_id) values(actor,target);
    else
      raise exception 'Check points and listing eligibility';
    end if;
  elsif action is distinct from 'view' then
    raise exception 'Invalid action';
  end if;
  return jsonb_build_object(
    'member',actor,
    'balance',(select coalesce(sum(points),0) from rack_chip.activity(actor)),
    'claimed',exists(select from rack_chip.bonuses where member=actor),
    'history',coalesce((select jsonb_agg(jsonb_build_object('label',label,'points',points,'at',at_time) order by at_time desc)
      from rack_chip.activity(actor)),'[]'::jsonb),
    'listings',coalesce((select jsonb_agg(jsonb_build_object('id',l.id,'title',l.title,'in_feed',l.id in (select rack_chip.in_feed()),'boosted',b.listing_id is not null))
      from public.listings l left join public.chip_featured() b on l.id=b.listing_id
      where l.seller_id=actor and l.status='published' and l.moderation_status='active' and nullif(l.photo_path,'') is not null),'[]'::jsonb),
    'purchases',coalesce((select jsonb_agg(jsonb_build_object('title',title,'brand',brand,'category',category,'size',size) order by verified_at desc)
      from rack_chip.deliveries where buyer=actor and voided_at is null and verified_at<=now()),'[]'::jsonb)
  );
end;
$$;
revoke all on function public.chip_account(text,uuid) from public,anon;
grant execute on function public.chip_account(text,uuid) to authenticated;
