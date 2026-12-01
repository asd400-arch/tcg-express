-- Baby Kingdom card: match quote TCG-QT-2026-1029-01 Rev.1 (1 Dec 2026)
-- payment 14 days from the weekly statement; Sentosa / Jurong Island / Tuas +S$10 per drop.
update public.customer_rate_cards
   set payment_terms_days = 14,
       price_rules = coalesce(price_rules, '{}'::jsonb) || '{"restricted_area":10}'::jsonb,
       notes = 'Quote TCG-QT-2026-1029-01 Rev.1, valid to 31 Dec 2027. Mixed sizes: highest base rate, other cartons at the additional-carton rate.',
       updated_at = now()
 where upper(join_code) = 'BABYKI-4ECQ';

-- sanity: expect 14 | 10
select payment_terms_days, price_rules->>'restricted_area' as restricted_area
  from public.customer_rate_cards where upper(join_code) = 'BABYKI-4ECQ';
