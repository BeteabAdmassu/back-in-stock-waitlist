-- Local demo data: the Jacket, out of stock, with 50 people waiting.
with jacket as (
  insert into public.products (name, price_cents, currency)
  values ('Jacket', 5000, 'usd') returning id
)
insert into public.waitlist (product_id, email, joined_at)
select jacket.id, 'person' || n || '@example.com',
       now() - interval '1 day' + n * interval '1 minute'
  from jacket, generate_series(1, 50) n;
