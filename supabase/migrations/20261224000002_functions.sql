-- Critical state changes. Each function is one transaction.
--
-- Locking rule: anything that changes a hold's status or a product's stock first locks
-- the PRODUCT row, then re-reads. That serialises all decisions per product, and one
-- fixed lock order (event -> product -> hold) avoids deadlocks.
-- NO KEY UPDATE rather than UPDATE, so people joining the waitlist (a foreign key
-- check on products) are not blocked.
--
-- p_now exists for the tests' fake clock. The app never passes it.

-- Offer every free unit to the next people in line. Caller must hold the product lock.
create function public.offer_free_units(p_product_id uuid, p_now timestamptz)
returns integer language plpgsql set search_path = '' as $$
declare
  v_free    integer;
  v_offered integer;
begin
  select p.stock_total - p.stock_sold
         - (select count(*) from public.holds h
             where h.product_id = p.id and h.status = 'active')
    into v_free
    from public.products p where p.id = p_product_id;

  if v_free is null or v_free <= 0 then
    return 0;
  end if;

  with next_up as (
    select w.id from public.waitlist w
     where w.product_id = p_product_id and w.status = 'waiting'
     order by w.joined_at, w.seq
     limit v_free
  ), offered as (
    update public.waitlist w set status = 'offered'
      from next_up where w.id = next_up.id
    returning w.id
  )
  -- 30 minutes plus 60 seconds: Stripe rejects a session expiring under 30 minutes
  -- after the API call, which necessarily happens a moment after this commit.
  -- Whole seconds, because that is Stripe's precision: both then expire together.
  insert into public.holds (product_id, waitlist_id, created_at, expires_at)
  select p_product_id, offered.id, p_now,
         date_trunc('second', p_now) + interval '31 minutes'
    from offered;

  get diagnostics v_offered = row_count;
  return v_offered;
end $$;

-- Admin release. Sets an absolute total, so a double click cannot add stock twice.
create function public.release_stock(
  p_product_id uuid, p_stock_total integer, p_now timestamptz default now()
) returns integer language plpgsql set search_path = '' as $$
declare
  v_committed integer;
begin
  perform 1 from public.products where id = p_product_id for no key update;
  if not found then
    raise exception 'unknown product %', p_product_id;
  end if;

  select p.stock_sold + (select count(*) from public.holds h
                          where h.product_id = p.id and h.status = 'active')
    into v_committed from public.products p where p.id = p_product_id;
  if p_stock_total < v_committed then
    raise exception 'stock_total % is below the % units already sold or held',
      p_stock_total, v_committed;
  end if;

  update public.products set stock_total = p_stock_total where id = p_product_id;
  return public.offer_free_units(p_product_id, p_now);
end $$;

-- Save the Stripe session on its hold. False means the hold ended in the meantime, so
-- the caller must expire that session at Stripe. The link was never shown to anyone.
create function public.attach_session(p_hold_id uuid, p_session_id text, p_url text)
returns boolean language plpgsql set search_path = '' as $$
begin
  update public.holds set stripe_session_id = p_session_id, checkout_url = p_url
   where id = p_hold_id and status = 'active'
     and (stripe_session_id is null or stripe_session_id = p_session_id);
  return found;
end $$;

-- checkout.session.completed with payment_status = 'paid'.
-- Returns the resulting order. order_status = 'refund_pending' tells the caller to
-- refund now; a redelivered event returns it again if an earlier refund call failed.
create function public.settle_payment(
  p_event_id text, p_event_type text, p_event_created timestamptz,
  p_session_id text, p_hold_id uuid, p_payment_intent text,
  p_amount bigint, p_currency text, p_now timestamptz default now()
) returns table (outcome text, order_id uuid, order_status text)
language plpgsql set search_path = '' as $$
declare
  v_product_id uuid;
  v_hold       public.holds;
  v_order      public.orders;
  v_new_event  boolean;
  v_claimed    boolean := false;
begin
  -- Same transaction as the work below: if anything fails, this row rolls back too and
  -- Stripe's retry is processed. A concurrent duplicate waits here for the first one.
  insert into public.stripe_events (id, type) values (p_event_id, p_event_type)
  on conflict (id) do nothing;
  v_new_event := found;

  if p_hold_id is null then          -- not ours, e.g. `stripe trigger` fixtures
    return query select 'ignored', null::uuid, null::text;
    return;
  end if;

  if v_new_event then
    select h.product_id into v_product_id from public.holds h where h.id = p_hold_id;
    if not found then
      raise exception 'paid session % refers to unknown hold %', p_session_id, p_hold_id;
    end if;
    perform 1 from public.products where id = v_product_id for no key update;
    select * into v_hold from public.holds h where h.id = p_hold_id for update;
  end if;

  select * into v_order from public.orders o where o.hold_id = p_hold_id;
  if v_order.id is not null and v_order.stripe_payment_intent <> p_payment_intent then
    raise exception 'second payment % for hold %', p_payment_intent, p_hold_id;
  end if;
  if not v_new_event or v_order.id is not null then
    return query select 'duplicate', v_order.id, v_order.status;
    return;
  end if;

  if v_hold.stripe_session_id <> p_session_id then
    raise exception 'session % does not belong to hold %', p_session_id, p_hold_id;
  end if;

  -- Judge lateness by when Stripe recorded the payment, not by when the webhook arrived.
  if v_hold.status = 'active' and p_event_created <= v_hold.expires_at then
    update public.products set stock_sold = stock_sold + 1
     where id = v_product_id and stock_sold < stock_total;
    v_claimed := found;
  end if;

  if v_claimed then
    update public.holds set status = 'paid', stripe_session_id = p_session_id
     where id = p_hold_id;
    update public.waitlist set status = 'purchased' where id = v_hold.waitlist_id;
  elsif v_hold.status = 'active' then
    update public.holds set status = 'expired' where id = p_hold_id;
    update public.waitlist set status = 'expired' where id = v_hold.waitlist_id;
    perform public.offer_free_units(v_product_id, p_now);
  end if;

  insert into public.orders (hold_id, stripe_payment_intent, amount, currency, status)
  values (p_hold_id, p_payment_intent, p_amount, p_currency,
          case when v_claimed then 'paid' else 'refund_pending' end)
  returning * into v_order;

  return query select 'processed', v_order.id, v_order.status;
end $$;

-- Called after Stripe has accepted the refund. Safe to repeat.
create function public.mark_refunded(p_order_id uuid, p_refund_id text)
returns void language plpgsql set search_path = '' as $$
declare
  v_hold_id uuid;
begin
  update public.orders set status = 'refunded', stripe_refund_id = p_refund_id
   where id = p_order_id and status = 'refund_pending'
  returning hold_id into v_hold_id;
  if found then
    update public.holds set status = 'refunded' where id = v_hold_id;
  end if;
end $$;

-- checkout.session.expired: Stripe guarantees the session can no longer be paid.
create function public.expire_session(
  p_event_id text, p_event_type text, p_session_id text, p_now timestamptz default now()
) returns boolean language plpgsql set search_path = '' as $$
declare
  v_product_id  uuid;
  v_waitlist_id uuid;
begin
  insert into public.stripe_events (id, type) values (p_event_id, p_event_type)
  on conflict (id) do nothing;
  if not found then return false; end if;

  select product_id into v_product_id from public.holds
   where stripe_session_id = p_session_id;
  if not found then return false; end if;
  perform 1 from public.products where id = v_product_id for no key update;

  update public.holds set status = 'expired'
   where stripe_session_id = p_session_id and status = 'active'
  returning waitlist_id into v_waitlist_id;
  if not found then return false; end if;   -- already paid or already swept

  update public.waitlist set status = 'expired' where id = v_waitlist_id;
  perform public.offer_free_units(v_product_id, p_now);
  return true;
end $$;

-- Cron sweep. SKIP LOCKED: a product another transaction is working on is left for the
-- next run, so overlapping sweeps never wait on or repeat each other.
-- p_confirmed lists the holds Stripe has confirmed as unpaid. Other overdue holds are kept
-- for the next run. Null skips that check and expires every overdue hold.
create function public.expire_due_holds(
  p_now timestamptz default now(), p_confirmed uuid[] default null
) returns table (expired integer, offered integer)
language plpgsql set search_path = '' as $$
declare
  v_product_id uuid;
  v_count      integer;
begin
  expired := 0;
  offered := 0;
  for v_product_id in
    select id from public.products order by id for no key update skip locked
  loop
    -- The person had a link and did not pay in time: they lose their place.
    with due as (
      update public.holds set status = 'expired'
       where product_id = v_product_id and status = 'active'
         and stripe_session_id is not null and expires_at <= p_now
         and (p_confirmed is null or id = any (p_confirmed))
      returning waitlist_id
    )
    update public.waitlist w set status = 'expired' from due where w.id = due.waitlist_id;
    get diagnostics v_count = row_count;
    expired := expired + v_count;

    -- Stripe never gave us a link within the 60 second margin: not their fault, so
    -- they go back to waiting at their original place and are offered a fresh hold.
    with unlinked as (
      update public.holds set status = 'expired'
       where product_id = v_product_id and status = 'active'
         and stripe_session_id is null and created_at + interval '60 seconds' <= p_now
      returning waitlist_id
    )
    update public.waitlist w set status = 'waiting' from unlinked
     where w.id = unlinked.waitlist_id;
    get diagnostics v_count = row_count;
    expired := expired + v_count;

    offered := offered + public.offer_free_units(v_product_id, p_now);
  end loop;
  return next;
end $$;

-- Supabase exposes public functions over its API by default: server only.
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
