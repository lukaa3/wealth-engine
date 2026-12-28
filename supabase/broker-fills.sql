-- Robinhood auto-sync. Run once in the Supabase SQL editor (after portfolio-sync.sql).
-- A Google Apps Script in the owner's own Gmail reads Robinhood "Your order has been executed" emails and sends
-- each fill here (stock, buy/sell, shares, price, date — nothing else). The website then applies new fills to the
-- synced portfolio. Like portfolio_sync, the table is closed to the public key; these two functions are the only
-- way in and both need the portfolio's private sync code (only its SHA-256 hash is stored).

create table if not exists public.broker_fills (
  code_hash  text not null,
  fill_id    text not null,            -- the Gmail message id, so the same email is never added twice
  data       jsonb not null,           -- { id, side, ticker, shares, price, date, time }
  created_at timestamptz not null default now(),
  primary key (code_hash, fill_id)
);
alter table public.broker_fills enable row level security;
revoke all on public.broker_fills from anon, authenticated;

create or replace function public.add_fills(p_code text, p_fills jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  h text;
  n integer;
begin
  if length(p_code) < 16 then raise exception 'sync code too short'; end if;
  h := encode(sha256(convert_to(p_code, 'UTF8')), 'hex');
  if not exists (select 1 from public.portfolio_sync where code_hash = h) then raise exception 'unknown sync code'; end if;
  if jsonb_typeof(p_fills) <> 'array' or jsonb_array_length(p_fills) > 200 or pg_column_size(p_fills) > 100000 then
    raise exception 'bad fills';
  end if;
  insert into public.broker_fills (code_hash, fill_id, data)
  select h, f->>'id', f
  from jsonb_array_elements(p_fills) f
  where coalesce(f->>'id', '') <> '' and f->>'side' in ('buy', 'sell')
  on conflict do nothing;
  get diagnostics n = row_count;
  delete from public.broker_fills where code_hash = h and created_at < now() - interval '180 days';
  return n;
end;
$$;

create or replace function public.get_fills(p_code text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(data order by created_at), '[]'::jsonb)
  from public.broker_fills
  where length(p_code) >= 16
    and code_hash = encode(sha256(convert_to(p_code, 'UTF8')), 'hex')
    and created_at > now() - interval '90 days';
$$;

revoke all on function public.add_fills(text, jsonb) from public;
revoke all on function public.get_fills(text) from public;
grant execute on function public.add_fills(text, jsonb) to anon, authenticated;
grant execute on function public.get_fills(text) to anon, authenticated;
