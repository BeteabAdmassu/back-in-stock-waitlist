-- Schema for the back-in-stock waitlist.
-- Only the server (service_role) touches these tables: RLS is on with no policies.

create table public.products (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  price_cents integer not null check (price_cents > 0),
  currency    text not null default 'usd',
  stock_total integer not null default 0 check (stock_total >= 0),
  stock_sold  integer not null default 0 check (stock_sold >= 0),
  -- Last line of defence for "never oversell": even a buggy UPDATE cannot commit.
  constraint never_oversell check (stock_sold <= stock_total)
);

create table public.waitlist (
  id         uuid primary key default gen_random_uuid(),
  seq        bigint generated always as identity,   -- breaks joined_at ties
  product_id uuid not null references public.products (id),
  email      text not null check (email = lower(email) and email like '%_@_%'),
  joined_at  timestamptz not null default now(),
  status     text not null default 'waiting'
             check (status in ('waiting', 'offered', 'purchased', 'expired')),
  unique (product_id, email)
);
create index waitlist_queue on public.waitlist (product_id, joined_at, seq)
  where status = 'waiting';

create table public.holds (
  id                uuid primary key default gen_random_uuid(),
  product_id        uuid not null references public.products (id),
  waitlist_id       uuid not null references public.waitlist (id),
  stripe_session_id text unique,          -- null until Stripe has created the session
  checkout_url      text,
  created_at        timestamptz not null,
  expires_at        timestamptz not null, -- sent to Stripe unchanged as the session expiry
  status            text not null default 'active'
                    check (status in ('active', 'paid', 'expired', 'refunded'))
);
create unique index one_active_hold_per_person on public.holds (waitlist_id)
  where status = 'active';
create index holds_active on public.holds (product_id, expires_at)
  where status = 'active';

create table public.stripe_events (
  id          text primary key,
  type        text not null,
  received_at timestamptz not null default now()
);

create table public.orders (
  id                    uuid primary key default gen_random_uuid(),
  hold_id               uuid not null unique references public.holds (id),
  stripe_payment_intent text not null unique,
  stripe_refund_id      text unique,
  amount                bigint not null check (amount >= 0), -- Stripe's amount_total
  currency              text not null,
  -- refund_pending is a durable "we owe a refund" record, written before calling Stripe.
  status                text not null check (status in ('paid', 'refund_pending', 'refunded')),
  created_at            timestamptz not null default now()
);
create index orders_refund_pending on public.orders (created_at)
  where status = 'refund_pending';

alter table public.products      enable row level security;
alter table public.waitlist      enable row level security;
alter table public.holds         enable row level security;
alter table public.stripe_events enable row level security;
alter table public.orders        enable row level security;

revoke all on public.products, public.waitlist, public.holds,
              public.stripe_events, public.orders from anon, authenticated;
grant all on public.products, public.waitlist, public.holds,
             public.stripe_events, public.orders to service_role;
