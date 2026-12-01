import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../../../lib/supabase-server';
import { getSession } from '../../../../../lib/auth';
import { cleanString } from '../../../../../lib/validate';
import { proofExtras } from '../../../../../lib/contract-ops';

// POST /api/jobs/[id]/proof — extra proof photos for contract drops (1 Dec 2026, Baby Kingdom)
// body: { kind: 'stamped_doc' | 'assembly', url }   — the assigned driver only, before or at delivery
const KINDS = { stamped_doc: 'stamped_doc_url', assembly: 'assembly_photo_url' };

export async function POST(request, { params }) {
  try {
    const session = getSession(request);
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (session.role !== 'driver' && session.role !== 'admin') return NextResponse.json({ error: 'Drivers only' }, { status: 403 });
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const field = KINDS[body.kind];
    const url = cleanString(body.url, 2000);
    if (!field) return NextResponse.json({ error: 'Unknown photo type' }, { status: 400 });
    if (!url || !/^https:\/\//.test(url)) return NextResponse.json({ error: 'Photo upload failed, please try again' }, { status: 400 });

    const { data: job, error } = await supabaseAdmin.from('express_jobs').select('id, assigned_driver_id, status, proof_extras').eq('id', id).maybeSingle();
    if (error || !job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });
    if (session.role === 'driver' && job.assigned_driver_id !== session.userId) return NextResponse.json({ error: 'Not your job' }, { status: 403 });
    if (['confirmed', 'completed', 'cancelled'].includes(job.status)) return NextResponse.json({ error: 'This job is closed' }, { status: 409 });

    const extras = { ...proofExtras(job), [field]: url, [`${field}_at`]: new Date().toISOString() };
    const { data, error: uErr } = await supabaseAdmin.from('express_jobs').update({ proof_extras: extras }).eq('id', id).select('id, proof_extras').single();
    if (uErr) return NextResponse.json({ error: 'Could not save the photo' }, { status: 500 });
    return NextResponse.json({ data });
  } catch (e) {
    console.error('POST /api/jobs/[id]/proof error:', e);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
