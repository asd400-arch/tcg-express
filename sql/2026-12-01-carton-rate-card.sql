-- Carton-band contract pricing + Baby Kingdom contract (1 Dec 2026)
-- Quote TCG-QT-2026-1029-01 Rev.1 (valid to 31 Dec 2027), price per delivery address by the largest box:
--   Small  S$15 up to 5 cartons, +S$2 each more
--   Medium S$20 up to 3 medium, +S$4 each more medium, small cartons +S$2 each
--   Large  S$30 for 1 large + up to 5 small, +S$8 per extra large (+S$4 medium / +S$2 small beyond)
--   Cot assembly +S$10 per cot, Sentosa / Jurong Island / Tuas +S$10 per drop. Weekly statement, 14 days, TCG fleet (van).
-- Run in a NEW Supabase SQL tab. Safe to run twice.

-- 1) Rate cards can price by carton bands instead of first/next drop
alter table public.customer_rate_cards
  add column if not exists pricing_model text not null default 'per_drop',
  add column if not exists price_rules jsonb;

alter table public.customer_rate_cards drop constraint if exists customer_rate_cards_pricing_model_check;
alter table public.customer_rate_cards
  add constraint customer_rate_cards_pricing_model_check check (pricing_model in ('per_drop', 'carton_bands'));

-- 2) Baby Kingdom card (company code BABYKI-4ECQ). first/next_drop are required columns only —
--    carton cards are priced from price_rules.
insert into public.customer_rate_cards
  (client_id, company_name, join_code, label, vehicle, first_drop_sgd, next_drop_sgd,
   driver_pool, billing, payment_terms_days, pricing_model, price_rules, notes)
select null, 'Baby Kingdom', 'BABYKI-4ECQ', 'Carton rates (TCG-QT-2026-1029-01 Rev.1)', 'van_1_7m', 15, 15,
       'tcg', 'weekly_invoice', 14, 'carton_bands',
       '{"small":{"base":15,"incl":5,"extra":2},"medium":{"base":20,"incl":3,"extra":4},"large":{"base":30,"incl":1,"incl_small":5,"extra":8},"cot_assembly":10,"restricted_area":10}'::jsonb,
       'Quote TCG-QT-2026-1029-01 Rev.1, valid to 31 Dec 2027. Mixed sizes: highest base rate, other cartons at the additional-carton rate.'
where not exists (select 1 from public.customer_rate_cards where upper(join_code) = 'BABYKI-4ECQ');

-- sanity: expect 2 | 1 | carton_bands
select
  (select count(*) from information_schema.columns
     where table_schema = 'public' and table_name = 'customer_rate_cards'
       and column_name in ('pricing_model', 'price_rules')) as new_columns,
  (select count(*) from public.customer_rate_cards where upper(join_code) = 'BABYKI-4ECQ' and active) as bk_card,
  (select pricing_model from public.customer_rate_cards where upper(join_code) = 'BABYKI-4ECQ' limit 1) as bk_model;
