-- Contract operating rules + Baby Kingdom order flow (1 Dec 2026)
-- Baby Kingdom: pickup always at their Kaki Bukit showroom; one drop = one Baby Kingdom invoice (invoice no. required);
-- the driver gets the paper invoice stamped/signed, photographs it, and brings it back to the showroom;
-- cot assembly needs a photo of the finished cot, which the driver also sends to Baby Kingdom's WhatsApp 8973 1183.
-- Run in a NEW Supabase SQL tab. Safe to run twice.

-- 1) Per-customer operating rules on the rate card
alter table public.customer_rate_cards
  add column if not exists ops jsonb;

-- 2) Per-job: the customer's own reference, extra proof photos, paper copy returned
alter table public.express_jobs
  add column if not exists customer_ref text,
  add column if not exists proof_extras jsonb not null default '{}'::jsonb,
  add column if not exists paper_returned_at timestamptz,
  add column if not exists paper_returned_by uuid;

create index if not exists express_jobs_rate_card_idx
  on public.express_jobs (rate_card_id, created_at desc) where rate_card_id is not null;

-- 3) Baby Kingdom rules (pickup unit / postal code: update when confirmed)
update public.customer_rate_cards
   set ops = '{
     "fixed_pickup": {"address": "83 Kaki Bukit Avenue 1, Singapore", "no_unit": true, "contact": "Baby Kingdom", "phone": "+65 6547 1677", "instructions": "Collect at the showroom. Bring back yesterday''s stamped invoices."},
     "require_ref": true,
     "ref_label": "Invoice no.",
     "stamped_doc": true,
     "assembly_photo": true,
     "assembly_whatsapp": "6589731183"
   }'::jsonb,
       updated_at = now()
 where upper(join_code) = 'BABYKI-4ECQ';

-- sanity: expect 1 | 4 | 6589731183
select
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'customer_rate_cards' and column_name = 'ops') as ops_col,
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'express_jobs'
     and column_name in ('customer_ref', 'proof_extras', 'paper_returned_at', 'paper_returned_by')) as job_cols,
  (select ops->>'assembly_whatsapp' from public.customer_rate_cards where upper(join_code) = 'BABYKI-4ECQ') as bk_whatsapp;
