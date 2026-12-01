import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../../lib/supabase-server';
import { getSession } from '../../../../lib/auth';
import { loadRateCard } from '../../../../lib/contract';
import { proofExtras } from '../../../../lib/contract-ops';

// Contract customers' delivery log (1 Dec 2026, Baby Kingdom): every drop on the company card with its
// reference (invoice no.), status, photo of the stamped invoice, assembly photo, and whether the paper
// copy has come back. Staff tick "paper received" when the driver hands the stamped invoices back.

async function cardFor(session) {
  if (!session || session.role !== 'client') return null;
  return loadRateCard(session.userId);
}

// GET /api/contract/deliveries?days=14
export async function GET(request) {
  const session = getSession(request);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const card = await cardFor(session);
  if (!card) return NextResponse.json({ data: [] });
  const days = Math.min(Math.max(parseInt(new URL(request.url).searchParams.get('days') || '14', 10) || 14, 1), 90);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const { data, error } = await supabaseAdmin
    .from('express_jobs')
    .select('id, job_number, status, customer_ref, delivery_address, delivery_contact, item_description, budget_min, pickup_by, delivered_at, delivery_photo, customer_signature_url, proof_extras, paper_returned_at, consolidation_group_id, trip_seq')
    .eq('rate_card_id', card.id)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) return NextResponse.json({ error: 'Could not load deliveries' }, { status: 500 });
  return NextResponse.json({
    data: (data || []).map((j) => {
      const x = proofExtras(j);
      return { ...j, proof_extras: undefined, stamped_doc_url: x.stamped_doc_url || null, assembly_photo_url: x.assembly_photo_url || null };
    }),
  });
}

// POST /api/contract/deliveries { job_ids: [...], paper_returned: true|false }
export async function POST(request) {
  const session = getSession(request);
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const card = await cardFor(session);
  if (!card) return NextResponse.json({ error: 'No contract on this account' }, { status: 403 });
  const body = await request.json().catch(() => ({}));
  const ids = (Array.isArray(body.job_ids) ? body.job_ids : []).filter((x) => typeof x === 'string').slice(0, 200);
  if (!ids.length) return NextResponse.json({ error: 'Nothing selected' }, { status: 400 });
  const on = body.paper_returned !== false;
  const { data, error } = await supabaseAdmin
    .from('express_jobs')
    .update(on ? { paper_returned_at: new Date().toISOString(), paper_returned_by: session.userId } : { paper_returned_at: null, paper_returned_by: null })
    .in('id', ids)
    .eq('rate_card_id', card.id)
    .select('id, paper_returned_at');
  if (error) return NextResponse.json({ error: 'Could not update' }, { status: 500 });
  return NextResponse.json({ data });
}
