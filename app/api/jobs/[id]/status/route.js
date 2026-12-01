import { NextResponse } from 'next/server';
import { jobNeeds, proofExtras } from '../../../../../lib/contract-ops';
import { supabaseAdmin } from '../../../../../lib/supabase-server';
import { getSession } from '../../../../../lib/auth';
import { notify } from '../../../../../lib/notify';
import { calculateCO2Saved, calculateGreenPoints, SAVE_MODE_GREEN_POINTS, DRIVER_LAUNCH_TOPUP, getLaunchTopup } from '../../../../../lib/fares';
import { isSalaryJob, settleSalaryJob } from '../../../../../lib/driver-pool';
import { isInvoiceJob, payInvoiceJobDriver } from '../../../../../lib/contract';
import { generateInvoice } from '../../../../../lib/generate-invoice';
import { normalizePhone } from '../../../../../lib/promo-guard';
import { rateLimiters, applyRateLimit } from '../../../../../lib/rate-limiters';
import { requireEnum, cleanString } from '../../../../../lib/validate';
import { notifyPartner, refreshRouteStatus } from '../../../../../lib/partner-webhook';
import { checkStopLocation, getGeofenceMode, formatDistance } from '../../../../../lib/geofence';
import { alertAdmins } from '../../../../../lib/admin-alerts';

const VALID_TRANSITIONS = {
  assigned: ['pickup_confirmed', 'picked_up'],
  pickup_confirmed: ['in_transit'],
  picked_up: ['in_transit'],
  in_transit: ['delivered'],
  delivered: ['confirmed', 'completed'],
};

// Normalize mobile status names to DB status names
const STATUS_ALIASES = {
  picked_up: 'pickup_confirmed',
};

export async function PATCH(request, context) {
  return POST(request, context);
}

export async function POST(request, { params }) {
  try {
    const session = getSession(request);
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const blocked = applyRateLimit(rateLimiters.general, session.userId);
    if (blocked) return blocked;

    const { id } = await params;
    const body = await request.json();

    const allStatuses = ['pickup_confirmed', 'picked_up', 'in_transit', 'delivered', 'confirmed', 'completed'];
    const statusCheck = requireEnum(body.status, allStatuses, 'Status');
    if (statusCheck.error) return NextResponse.json({ error: statusCheck.error }, { status: 400 });
    let status = statusCheck.value;

    const photoUrl = cleanString(body.proof_photo_url || body.photo_url, 2000);
    const signatureUrl = cleanString(body.signature_url, 2000);

    const { data: job, error: jobErr } = await supabaseAdmin
      .from('express_jobs')
      .select('*')
      .eq('id', id)
      .single();

    if (jobErr || !job) return NextResponse.json({ error: 'Job not found' }, { status: 404 });

    // Verify permission
    if (session.role === 'driver' && job.assigned_driver_id !== session.userId) {
      return NextResponse.json({ error: 'Not your job' }, { status: 403 });
    }
    if (session.role === 'client' && job.client_id !== session.userId) {
      return NextResponse.json({ error: 'Not your job' }, { status: 403 });
    }

    // Role gate per transition.
    // Delivery progress belongs to the driver; the sign-off that releases the
    // escrow payment belongs to the client. Without this an assigned driver
    // could post 'confirmed' on their own job and pay themselves out, because
    // release_payment() does not check who requested the release.
    const DRIVER_ONLY_STATUSES = ['pickup_confirmed', 'picked_up', 'in_transit', 'delivered'];
    const CLIENT_ONLY_STATUSES = ['confirmed', 'completed'];
    if (session.role !== 'admin') {
      if (DRIVER_ONLY_STATUSES.includes(status) && session.role !== 'driver') {
        return NextResponse.json(
          { error: 'Only the assigned driver can update delivery progress' },
          { status: 403 }
        );
      }
      if (CLIENT_ONLY_STATUSES.includes(status) && session.role !== 'client') {
        return NextResponse.json(
          { error: 'Only the client can confirm a completed delivery' },
          { status: 403 }
        );
      }
    }

    // Validate transition
    const allowed = VALID_TRANSITIONS[job.status];
    if (!allowed || !allowed.includes(status)) {
      return NextResponse.json({ error: `Cannot transition from ${job.status} to ${status}` }, { status: 400 });
    }

    // deliver_by is a deadline, not an exact time — early delivery is always allowed in B2B logistics

    // Normalize status alias
    const normalizedStatus = STATUS_ALIASES[status] || status;

    // Validate required proof photos
    if (normalizedStatus === 'pickup_confirmed') {
      if (!photoUrl) return NextResponse.json({ error: 'Pickup photo is required' }, { status: 400 });
    }
    if (status === 'delivered') {
      if (!signatureUrl || !photoUrl) {
        return NextResponse.json({ error: 'Signature and delivery photo are required' }, { status: 400 });
      }
    }

    // Contract rules (1 Dec 2026, Baby Kingdom): photo of the stamped paper invoice, and a photo of the
    // finished cot when the drop includes assembly. Sent with this call or uploaded earlier (proof route).
    const needs = jobNeeds(job);
    const extras = { ...proofExtras(job) };
    const docUrl = cleanString(body.doc_photo_url, 2000);
    const asmUrl = cleanString(body.assembly_photo_url, 2000);
    if (docUrl) extras.stamped_doc_url = docUrl;
    if (asmUrl) extras.assembly_photo_url = asmUrl;
    if (status === 'delivered' && session.role === 'driver') {
      if (needs.stampedDoc && !extras.stamped_doc_url) {
        return NextResponse.json({ error: `Take a photo of the stamped/signed invoice${needs.ref ? ` (${needs.refLabel} ${needs.ref})` : ''} first`, code: 'stamped_doc_required' }, { status: 400 });
      }
      if (needs.cots > 0 && !extras.assembly_photo_url) {
        return NextResponse.json({ error: 'Take a photo of the assembled cot first', code: 'assembly_photo_required' }, { status: 400 });
      }
    }

    // Geofence (11 Oct 2026): pickup / delivery must be confirmed near the job's pin.
    // Mode 'log' (default) only flags; 'block' refuses. Admin updates skip the check.
    let geo = null;
    const geoStage = normalizedStatus === 'pickup_confirmed' ? 'pickup' : (status === 'delivered' ? 'delivery' : null);
    if (geoStage && session.role === 'driver') {
      const geoMode = await getGeofenceMode();
      if (geoMode !== 'off') {
        geo = await checkStopLocation(job, geoStage, body, session.userId);
        geo.mode = geoMode;
        if (geoMode === 'block' && !geo.ok) {
          if (geo.reason === 'too_far') {
            return NextResponse.json({
              error: `You're ${formatDistance(geo.distance_m)} from the ${geoStage} address. Confirm ${geoStage} when you're there (within ${geo.allowed_m} m). If the pin is wrong, call TCG.`,
              code: 'too_far_from_pin', distance_m: geo.distance_m, allowed_m: geo.allowed_m,
            }, { status: 400 });
          }
          if (geo.reason === 'no_location') {
            return NextResponse.json({
              error: `Turn on location for the TCG Express app, then confirm ${geoStage} again.`,
              code: 'location_required',
            }, { status: 400 });
          }
        }
      }
    }

    const updates = { status: normalizedStatus };
    if (docUrl || asmUrl) updates.proof_extras = extras;
    // Save photo to the correct field based on transition
    if (photoUrl) {
      if (status === 'pickup_confirmed' || status === 'picked_up') {
        updates.pickup_photo = photoUrl;
      } else if (status === 'delivered') {
        updates.delivery_photo = photoUrl;
      }
    }
    if (signatureUrl && (status === 'delivered' || normalizedStatus === 'delivered')) {
      updates.customer_signature_url = signatureUrl;
      updates.signed_at = new Date().toISOString();
    }
    if (normalizedStatus === 'delivered' || status === 'delivered') updates.delivered_at = new Date().toISOString();
    if (normalizedStatus === 'confirmed' || normalizedStatus === 'completed') updates.completed_at = new Date().toISOString();

    // Optimistic lock: only update if status hasn't changed since we read it
    const { data, error } = await supabaseAdmin
      .from('express_jobs')
      .update(updates)
      .eq('id', id)
      .eq('status', job.status)
      .select()
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return NextResponse.json({ error: 'Job status has already changed. Please refresh and try again.' }, { status: 409 });
      }
      return NextResponse.json({ error: 'Failed to update status' }, { status: 500 });
    }

    if (geo && !geo.ok) {
      flagGeofence(job, geoStage, geo, session.userId).catch(() => {});
    }

    // Contract trip (2 Oct 2026): one pickup photo confirms every drop of the trip still waiting with
    // this driver (same warehouse, same moment), and one tap starts delivery for all of them.
    // Delivery itself stays per drop (signature + photo).
    const TRIP_BULK_FROM = { pickup_confirmed: 'assigned', in_transit: 'pickup_confirmed' };
    let tripMoved = [];
    if (body.whole_trip === true && TRIP_BULK_FROM[normalizedStatus] && session.role === 'driver'
        && job.billing_mode === 'invoice' && job.consolidation_group_id) {
      try {
        const sibUpdate = normalizedStatus === 'pickup_confirmed'
          ? { status: 'pickup_confirmed', pickup_photo: photoUrl }
          : { status: 'in_transit' };
        const { data: sib, error: sibErr } = await supabaseAdmin
          .from('express_jobs')
          .update(sibUpdate)
          .eq('consolidation_group_id', job.consolidation_group_id)
          .eq('assigned_driver_id', session.userId)
          .eq('status', TRIP_BULK_FROM[normalizedStatus])
          .neq('id', id)
          .select('id, job_number');
        if (sibErr) console.error('[status] trip bulk update failed:', sibErr.message);
        tripMoved = sib || [];
      } catch (e) {
        console.error('[status] trip bulk update failed:', e?.message);
      }
    }

    // Partner (TCG Fresh etc.) callback + route roll-up — fire-and-forget, never blocks the driver
    if (data?.external_api_key_id) {
      notifyPartner(data).catch(() => {});
      if (data.partner_route_id) refreshRouteStatus(data.partner_route_id).catch(() => {});
    }

    // Partner fixed-fare jobs get no marketplace perks (bonus, referral, vouchers)
    const isPartnerJob = data?.fare_mode === 'fixed';

    // Fire-and-forget PDF invoice generation on delivery
    if (normalizedStatus === 'delivered' || status === 'delivered') {
      generateInvoice(id).catch(err => console.error('Invoice gen failed:', err));
    }

    // Notify the other party with detailed status messages
    try {
      const notifyTarget = session.role === 'driver' ? job.client_id : job.assigned_driver_id;
      const targetRole = session.role === 'driver' ? 'client' : 'driver';
      if (notifyTarget) {
        const statusMessages = {
          pickup_confirmed: { title: `Pickup confirmed - ${job.job_number}`, message: 'Driver has picked up your item and is heading to the delivery address.' },
          in_transit: { title: `In transit - ${job.job_number}`, message: 'Your delivery is on the way! Track it in real-time.' },
          delivered: { title: `Delivered - ${job.job_number}`, message: 'Your item has been delivered. Please confirm the delivery.' },
          confirmed: { title: `Confirmed - ${job.job_number}`, message: 'Delivery has been confirmed. Payment released to driver.' },
          completed: { title: `Completed - ${job.job_number}`, message: 'Job is now complete. Thank you for using TCG Express!' },
        };
        let msg = statusMessages[normalizedStatus] || {
          title: `Job ${job.job_number || ''} updated`,
          message: `Status: ${normalizedStatus.replace(/_/g, ' ')}`,
        };
        if (tripMoved.length) {
          const n = tripMoved.length + 1;
          msg = normalizedStatus === 'pickup_confirmed'
            ? { title: `Pickup confirmed - ${job.job_number} +${n - 1}`, message: `Driver has picked up all ${n} drops of your trip.` }
            : { title: `In transit - ${job.job_number} +${n - 1}`, message: `All ${n} drops of your trip are on the way.` };
        }

        await notify(notifyTarget, {
          type: 'status_update',
          category: 'delivery_status',
          title: msg.title,
          message: msg.message,
          referenceId: id,
          url: `/client/jobs/${id}`,
          data: { job_id: id, role: targetRole },
        });
      }
    } catch (notifyErr) {
      console.error('[notify-dispatch] status update failed:', notifyErr?.message);
    }

    // Fleet work by a salaried TCG fleet driver (2 Oct 2026): no per-job payout or bonuses — the fare is TCG revenue.
    // Fleet drivers doing open marketplace jobs are paid per job as usual (their incentive).
    const isCompletion = normalizedStatus === 'confirmed' || normalizedStatus === 'completed';
    const salaried = isCompletion && job.assigned_driver_id ? await isSalaryJob(job, job.assigned_driver_id) : false;
    const invoiceBilled = isCompletion && isInvoiceJob(job);
    if (invoiceBilled && !salaried && job.assigned_driver_id) {
      // Contract job done by an on-call driver: TCG pays the driver now, the customer pays on the monthly invoice
      try {
        const p = await payInvoiceJobDriver(job, job.assigned_driver_id);
        if (p.paid) {
          notify(job.assigned_driver_id, {
            type: 'wallet', category: 'earnings',
            title: 'Earnings credited!',
            message: `$${p.payout.toFixed(2)} has been added to your wallet for job ${job.job_number || ''}`.trim(),
            referenceId: id,
            url: '/driver/wallet',
          }).catch(() => {});
        }
      } catch (e) {
        console.error('[status] invoice-job payout failed:', e?.message);
      }
    }
    if (salaried) {
      try {
        const s = await settleSalaryJob(id, job.assigned_driver_id, job.final_amount ?? job.budget_min);
        if (s.settled) {
          notify(job.assigned_driver_id, {
            type: 'job', category: 'job_updates',
            title: `Job ${job.job_number || ''} completed`.trim(),
            message: 'Counted towards your monthly pay as a TCG Express fleet driver.',
            referenceId: id,
            url: '/driver/my-jobs',
          }).catch(() => {});
        }
      } catch (e) {
        console.error('[status] salary settlement failed:', e?.message);
      }
    }

    // Auto-release escrow payment when job is confirmed/completed (wallet-only settlement)
    let releaseResult = null;
    if (isCompletion && !salaried && !invoiceBilled) {
      try {
        const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc('release_payment', {
          p_job_id: id,
          p_released_by: session.userId,
        });

        if (rpcErr) {
          const msg = rpcErr.message || '';
          // "No held escrow" is OK — might already be released or paid via other path
          if (!msg.includes('No held escrow')) {
            console.error('[status] release_payment FAILED:', { jobId: id, error: msg });
          }
        } else {
          releaseResult = rpcResult;

          // Notify driver of earnings (non-critical)
          try {
            const driverPayout = parseFloat(rpcResult.driver_payout);
            await notify(rpcResult.driver_id, {
              type: 'wallet', category: 'earnings',
              title: 'Earnings credited!',
              message: `$${driverPayout.toFixed(2)} has been added to your wallet for job ${job.job_number || ''}`.trim(),
              referenceId: id,
              url: '/driver/wallet',
            });
          } catch {}

          // Abuse screen (collusion / fake deliveries) → hold the TCG bonus and alert admins
          let abuseFlags = [];
          try {
            abuseFlags = await screenCompletedJob(job, rpcResult.driver_id || job.assigned_driver_id, id);
          } catch (screenErr) {
            console.error('[status] abuse screen failed (non-fatal):', screenErr?.message);
          }

          // TCG launch top-up: platform-funded bonus on top of the fare (non-critical)
          if (abuseFlags.length === 0) {
            try {
              await creditLaunchTopup(job, rpcResult.driver_id || job.assigned_driver_id, id);
            } catch (topupErr) {
              console.error('[status] launch top-up failed (non-fatal):', topupErr?.message);
            }
          }
        }
      } catch (releaseErr) {
        console.error('[status] release_payment exception:', releaseErr);
      }
    }

    // Award Green Points on job completion (confirmed/completed)
    if (!isPartnerJob && (normalizedStatus === 'confirmed' || normalizedStatus === 'completed')) {
      try {
        await awardGreenPoints(job, id);
      } catch {}
    }

    // Driver bonuses: S$20 after the 1st completed delivery, S$50 after 5 (not for salaried fleet drivers)
    if (!isPartnerJob && !salaried && (normalizedStatus === 'confirmed' || normalizedStatus === 'completed') && job.assigned_driver_id) {
      try {
        await processFirstJobBonus(job.assigned_driver_id);
      } catch (e) {
        console.error('[FIRST-JOB-BONUS] Error:', e?.message);
      }
      try {
        await processWelcomeBonus(job.assigned_driver_id);
      } catch (e) {
        console.error('[WELCOME-BONUS] Error:', e?.message);
      }
    }

    // Referral Rewards: drivers — referred S$20 at 1st delivery, referrer S$50 at the referred driver's 3rd;
    // clients — both parties on the first completed order
    if (!isPartnerJob && (normalizedStatus === 'confirmed' || normalizedStatus === 'completed')) {
      try {
        // Check driver referral
        if (job.assigned_driver_id && !salaried) await processReferralReward(job.assigned_driver_id, 'first_delivery');
        // Check client referral
        if (job.client_id) await processReferralReward(job.client_id, 'first_order');
      } catch (e) {
        console.error('[REFERRAL] Error:', e?.message);
      }
    }

    // Zone Campaign: issue vouchers on first delivery completion
    if (!isPartnerJob && (normalizedStatus === 'confirmed' || normalizedStatus === 'completed') && job.client_id) {
      try {
        const { data: v } = await supabaseAdmin.rpc('issue_zone_campaign_vouchers', {
          p_user_id: job.client_id,
          p_job_id: id,
        });
        if (v?.ok) {
          await notify(job.client_id, {
            type: 'wallet', category: 'account_alerts',
            title: '🎁 Vouchers unlocked!',
            message: `${v.count} x $${v.value} vouchers added to your account — use code ${v.code}`,
            url: '/client/wallet',
          });
        }
      } catch (e) {
        console.error('[ZONE-CAMPAIGN] voucher issue failed:', e?.message);
      }
    }

    return NextResponse.json({ data, release: releaseResult, trip_updated: tripMoved.length, ...(geo ? { geofence: { ok: geo.ok, reason: geo.reason, distance_m: geo.distance_m ?? null } } : {}) });
  } catch (err) {
    console.error('POST /api/jobs/[id]/status error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// Green Points tier thresholds
const GREEN_TIERS = [
  { key: 'bronze', minPoints: 0 },
  { key: 'silver', minPoints: 2000 },
  { key: 'gold', minPoints: 5000 },
  { key: 'platinum', minPoints: 10000 },
];

function getTierForPoints(totalPoints) {
  for (let i = GREEN_TIERS.length - 1; i >= 0; i--) {
    if (totalPoints >= GREEN_TIERS[i].minPoints) return GREEN_TIERS[i].key;
  }
  return 'bronze';
}

async function awardGreenPoints(job, jobId) {
  const ledgerEntries = [];
  const userUpdates = [];

  // Base points: 10 points per completed delivery
  const basePoints = 10;

  // EV bonus: extra points based on CO2 saved
  let evDriverPoints = 0;
  let evClientPoints = 0;
  let co2Saved = 0;

  if (job.is_ev_selected && job.vehicle_required) {
    co2Saved = calculateCO2Saved(job.vehicle_required, job.distance_km || 10);
    const greenPts = calculateGreenPoints(co2Saved);
    evDriverPoints = greenPts; // Driver gets full CO2-based points
    evClientPoints = Math.round(greenPts * 0.5); // Client gets 50% for choosing EV
  }

  // SaveMode bonus
  const saveModeBonus = job.delivery_mode === 'save_mode' ? SAVE_MODE_GREEN_POINTS : 0;

  // Driver points
  if (job.assigned_driver_id) {
    const driverTotal = basePoints + evDriverPoints + saveModeBonus;
    if (driverTotal > 0) {
      const pointsType = evDriverPoints > 0 ? 'ev_delivery' : saveModeBonus > 0 ? 'save_mode' : 'delivery';
      ledgerEntries.push({
        user_id: job.assigned_driver_id,
        user_type: 'driver',
        job_id: jobId,
        points_earned: driverTotal,
        points_type: pointsType,
        co2_saved_kg: co2Saved > 0 ? co2Saved : null,
      });
      userUpdates.push({ userId: job.assigned_driver_id, points: driverTotal });
    }
  }

  // Client points
  if (job.client_id) {
    const clientTotal = basePoints + evClientPoints + saveModeBonus;
    if (clientTotal > 0) {
      const pointsType = evClientPoints > 0 ? 'ev_delivery' : saveModeBonus > 0 ? 'save_mode' : 'delivery';
      ledgerEntries.push({
        user_id: job.client_id,
        user_type: 'client',
        job_id: jobId,
        points_earned: clientTotal,
        points_type: pointsType,
        co2_saved_kg: evClientPoints > 0 ? co2Saved : null,
      });
      userUpdates.push({ userId: job.client_id, points: clientTotal });
    }
  }

  // Insert ledger entries
  if (ledgerEntries.length > 0) {
    await supabaseAdmin.from('green_points_ledger').insert(ledgerEntries);
  }

  // Update job with green points earned
  const totalJobPoints = (basePoints + evDriverPoints + saveModeBonus) + (basePoints + evClientPoints + saveModeBonus);
  await supabaseAdmin.from('express_jobs').update({
    green_points_earned: totalJobPoints,
    co2_saved_kg: co2Saved > 0 ? co2Saved : null,
  }).eq('id', jobId);

  // Update user balances and tiers
  for (const { userId, points } of userUpdates) {
    const { data: userData } = await supabaseAdmin
      .from('express_users')
      .select('green_points_balance')
      .eq('id', userId)
      .single();

    const newBalance = (userData?.green_points_balance || 0) + points;
    const newTier = getTierForPoints(newBalance);

    await supabaseAdmin
      .from('express_users')
      .update({ green_points_balance: newBalance, green_tier: newTier })
      .eq('id', userId);
  }
}

// ── First-Job Bonus: S$20 when a driver completes their first delivery (30 Sep 2026) ──
const FIRST_JOB_BONUS = 20;

async function processFirstJobBonus(driverId) {
  const { count } = await supabaseAdmin
    .from('express_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('assigned_driver_id', driverId)
    .in('status', ['confirmed', 'completed']);
  if ((count || 0) < 1) return;

  // Once per driver — the confirmed → completed transition runs this block twice
  const { data: existing } = await supabaseAdmin
    .from('wallet_transactions')
    .select('id')
    .eq('user_id', driverId)
    .eq('reference_type', 'first_job_bonus')
    .limit(1);
  if (existing && existing.length > 0) return;

  let { data: wallet } = await supabaseAdmin.from('wallets').select('id').eq('user_id', driverId).single();
  if (!wallet) {
    const { data: nw } = await supabaseAdmin.from('wallets').insert([{ user_id: driverId, balance: 0 }]).select().single();
    wallet = nw;
  }
  if (!wallet) return;

  const { error } = await supabaseAdmin.rpc('wallet_credit', {
    p_wallet_id: wallet.id,
    p_user_id: driverId,
    p_amount: FIRST_JOB_BONUS,
    p_type: 'bonus',
    p_reference_type: 'first_job_bonus',
    p_reference_id: driverId,
    p_payment_method: 'system',
    p_description: `S$${FIRST_JOB_BONUS} First-Job Bonus — first delivery completed`,
    p_metadata: { withdrawable: true },
  });
  if (error) {
    console.error('[FIRST-JOB-BONUS] wallet_credit failed:', error.message);
    return;
  }

  await notify(driverId, {
    type: 'wallet', category: 'account_alerts',
    title: '🎉 First-Job Bonus credited!',
    message: `S$${FIRST_JOB_BONUS} has been added to your wallet for completing your first delivery. S$50 more after 5 deliveries!`,
    url: '/driver/wallet',
  });
}

// ── Welcome Bonus: $50 after 5 completed deliveries ──
async function processWelcomeBonus(driverId) {
  const { data: driver } = await supabaseAdmin
    .from('express_users')
    .select('id, welcome_bonus_claimed, contact_name')
    .eq('id', driverId)
    .single();

  if (!driver || driver.welcome_bonus_claimed) return;

  const { count } = await supabaseAdmin
    .from('express_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('assigned_driver_id', driverId)
    .in('status', ['confirmed', 'completed']);

  if (count < 5) return;

  // Get or create wallet
  let { data: wallet } = await supabaseAdmin.from('wallets').select('id').eq('user_id', driverId).single();
  if (!wallet) {
    const { data: newWallet } = await supabaseAdmin.from('wallets').insert([{ user_id: driverId, balance: 0 }]).select().single();
    wallet = newWallet;
  }
  if (!wallet) return;

  // Credit $50 welcome bonus
  await supabaseAdmin.rpc('wallet_credit', {
    p_wallet_id: wallet.id,
    p_user_id: driverId,
    p_amount: 50,
    p_type: 'bonus',
    p_reference_type: 'welcome_bonus',
    p_reference_id: driverId,
    p_payment_method: 'system',
    p_description: '$50 Welcome Bonus — completed 5 deliveries',
    p_metadata: {},
  });

  await supabaseAdmin.from('express_users').update({ welcome_bonus_claimed: true }).eq('id', driverId);

  await notify(driverId, {
    type: 'wallet', category: 'account_alerts',
    title: '🎉 Welcome Bonus Credited!',
    message: 'Congratulations! $50 Welcome Bonus has been added to your wallet for completing 5 deliveries!',
    url: '/driver/wallet',
  });
}

// ── Referral Reward ──
// Drivers (trigger first_delivery, 30 Sep 2026): the referred driver gets referred_amount at their
// 1st completed delivery; the referrer gets referrer_amount once the referred driver has completed
// REFERRAL_DRIVER_JOBS deliveries. Clients (trigger first_order): both parties on the first order.
const REFERRAL_DRIVER_JOBS = 3;

// Credit one side of a referral once. The ledger (user + reward id) is the idempotency key,
// so the confirmed → completed double run and repeated completions can't pay twice.
async function creditReferralOnce(userId, amount, reward, description, metadata) {
  if (!(amount > 0)) return false;
  const { data: existing } = await supabaseAdmin
    .from('wallet_transactions')
    .select('id')
    .eq('user_id', userId)
    .eq('reference_type', 'referral_reward')
    .eq('reference_id', reward.id)
    .limit(1);
  if (existing && existing.length > 0) return false;

  let { data: wallet } = await supabaseAdmin.from('wallets').select('id').eq('user_id', userId).single();
  if (!wallet) {
    const { data: nw } = await supabaseAdmin.from('wallets').insert([{ user_id: userId, balance: 0 }]).select().single();
    wallet = nw;
  }
  if (!wallet) return false;

  const { error } = await supabaseAdmin.rpc('wallet_credit', {
    p_wallet_id: wallet.id,
    p_user_id: userId,
    p_amount: amount,
    p_type: 'bonus',
    p_reference_type: 'referral_reward',
    p_reference_id: reward.id,
    p_payment_method: 'system',
    p_description: description,
    p_metadata: metadata,
  });
  if (error) {
    console.error('[REFERRAL] wallet_credit failed:', error.message);
    return false;
  }
  return true;
}

async function markBonusBalance(userId, amount) {
  // Client-side referral credits are not withdrawable
  const { data: w } = await supabaseAdmin.from('wallets').select('id, bonus_balance').eq('user_id', userId).single();
  if (!w) return;
  await supabaseAdmin.from('wallets').update({ bonus_balance: Number(w.bonus_balance || 0) + amount }).eq('id', w.id);
}

async function processReferralReward(userId, triggerEvent) {
  // Check if user has a pending referral reward
  const { data: reward } = await supabaseAdmin
    .from('referral_rewards')
    .select('*')
    .eq('referred_id', userId)
    .eq('trigger_event', triggerEvent)
    .eq('status', 'pending')
    .single();

  if (!reward) return;

  const column = triggerEvent === 'first_delivery' ? 'assigned_driver_id' : 'client_id';
  const { count } = await supabaseAdmin
    .from('express_jobs')
    .select('id', { count: 'exact', head: true })
    .eq(column, userId)
    .in('status', ['confirmed', 'completed']);
  const completed = count || 0;
  const referrerAmount = parseFloat(reward.referrer_amount) || 0;
  const referredAmount = parseFloat(reward.referred_amount) || 0;

  const { data: referred } = await supabaseAdmin.from('express_users').select('contact_name').eq('id', userId).single();
  const referredName = referred?.contact_name || 'Someone';

  if (triggerEvent === 'first_delivery') {
    // Step 1 — the referred driver's own bonus at their first completed delivery
    if (completed >= 1) {
      const paid = await creditReferralOnce(userId, referredAmount, reward,
        'Referral welcome bonus — first delivery completed', { referrer_id: reward.referrer_id });
      if (paid) {
        await notify(userId, {
          type: 'wallet', category: 'account_alerts',
          title: '🎉 Referral Bonus!',
          message: `S$${referredAmount} referral bonus credited to your wallet. Welcome to TCG Express!`,
          url: '/driver/wallet',
        });
      }
    }
    // Step 2 — the referrer's bonus once the referred driver has completed enough deliveries
    if (completed >= REFERRAL_DRIVER_JOBS) {
      const paid = await creditReferralOnce(reward.referrer_id, referrerAmount, reward,
        `Referral reward — ${referredName} completed ${REFERRAL_DRIVER_JOBS} deliveries`, { referred_id: userId });
      await supabaseAdmin.from('referral_rewards').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', reward.id);
      if (paid) {
        await notify(reward.referrer_id, {
          type: 'wallet', category: 'account_alerts',
          title: '🎉 Referral Reward!',
          message: `Your referral ${referredName} completed ${REFERRAL_DRIVER_JOBS} deliveries. S$${referrerAmount} credited to your wallet!`,
          url: '/driver/wallet',
        });
      }
    }
    return;
  }

  // Clients: only the first completed order counts
  if (completed > 1) {
    // Already had completed orders before — mark as missed
    await supabaseAdmin.from('referral_rewards').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', reward.id);
    return;
  }

  const referrerPaid = await creditReferralOnce(reward.referrer_id, referrerAmount, reward,
    'Referral reward — your referral completed their first order', { referred_id: userId });
  if (referrerPaid) {
    // Make non-withdrawable for client referrers
    const { data: referrerUser } = await supabaseAdmin.from('express_users').select('role').eq('id', reward.referrer_id).single();
    if (referrerUser?.role === 'client') await markBonusBalance(reward.referrer_id, referrerAmount);
  }

  const referredPaid = await creditReferralOnce(userId, referredAmount, reward,
    'Referral welcome bonus — thanks for joining via referral!', { referrer_id: reward.referrer_id });
  if (referredPaid) await markBonusBalance(userId, referredAmount);

  // Mark reward as completed
  await supabaseAdmin.from('referral_rewards').update({ status: 'completed', completed_at: new Date().toISOString() }).eq('id', reward.id);

  if (referrerPaid) {
    await notify(reward.referrer_id, {
      type: 'wallet', category: 'account_alerts',
      title: '🎉 Referral Reward!',
      message: `Your referral ${referredName} completed their first order! $${reward.referrer_amount} credited to your wallet!`,
      url: '/client/wallet',
    });
  }
  if (referredPaid) {
    await notify(userId, {
      type: 'wallet', category: 'account_alerts',
      title: '🎉 Referral Bonus!',
      message: `$${reward.referred_amount} referral bonus credited to your wallet! Welcome to TCG Express!`,
      url: '/client/wallet',
    });
  }
}

// ── TCG launch top-up ──
// Platform-funded bonus credited to the driver's wallet (withdrawable) when the
// customer confirms delivery. Amount by vehicle (lib/fares DRIVER_LAUNCH_TOPUP);
// override or switch off via express_settings key 'driver_launch_topup' (JSON, same shape).
async function creditLaunchTopup(job, driverId, jobId) {
  if (!driverId) return;

  let config = DRIVER_LAUNCH_TOPUP;
  try {
    const { data: s } = await supabaseAdmin.from('express_settings').select('value').eq('key', 'driver_launch_topup').maybeSingle();
    if (s?.value) {
      const override = typeof s.value === 'string' ? JSON.parse(s.value) : s.value;
      config = { ...DRIVER_LAUNCH_TOPUP, ...override, amounts: { ...DRIVER_LAUNCH_TOPUP.amounts, ...(override.amounts || {}) } };
    }
  } catch {}
  if (!config.enabled) return;

  let vehicleKey = job.vehicle_required && job.vehicle_required !== 'any' ? job.vehicle_required : null;
  if (!vehicleKey) {
    const { data: drv } = await supabaseAdmin.from('express_users').select('vehicle_type').eq('id', driverId).single();
    vehicleKey = drv?.vehicle_type || null;
  }
  const amount = getLaunchTopup(vehicleKey, config);
  if (amount <= 0) return;

  // Cap: at most N subsidised jobs per driver–customer pair (default 3) — blunts collusion
  const pairCap = Number(config.per_customer_cap ?? 3);
  if (pairCap > 0 && job.client_id) {
    const { data: prior } = await supabaseAdmin
      .from('wallet_transactions')
      .select('reference_id')
      .eq('user_id', driverId)
      .eq('reference_type', 'launch_topup');
    const priorIds = (prior || []).map((t) => t.reference_id).filter(Boolean);
    if (priorIds.length >= pairCap) {
      const { count } = await supabaseAdmin
        .from('express_jobs')
        .select('id', { count: 'exact', head: true })
        .in('id', priorIds)
        .eq('client_id', job.client_id);
      if ((count || 0) >= pairCap) {
        console.log(`[launch-topup] pair cap reached driver=${driverId} client=${job.client_id}`);
        return;
      }
    }
  }

  // One top-up per job — the confirmed → completed transition runs this block twice
  const { data: existing } = await supabaseAdmin
    .from('wallet_transactions')
    .select('id')
    .eq('reference_type', 'launch_topup')
    .eq('reference_id', jobId)
    .limit(1);
  if (existing && existing.length > 0) return;

  let { data: wallet } = await supabaseAdmin.from('wallets').select('id').eq('user_id', driverId).single();
  if (!wallet) {
    const { data: nw } = await supabaseAdmin.from('wallets').insert([{ user_id: driverId, balance: 0 }]).select().single();
    wallet = nw;
  }
  if (!wallet) return;

  const { error } = await supabaseAdmin.rpc('wallet_credit', {
    p_wallet_id: wallet.id,
    p_user_id: driverId,
    p_amount: amount,
    p_type: 'bonus',
    p_reference_type: 'launch_topup',
    p_reference_id: jobId,
    p_payment_method: 'system',
    p_description: `TCG launch bonus +$${amount.toFixed(2)} — job ${job.job_number || ''}`.trim(),
    p_metadata: { vehicle: vehicleKey, withdrawable: true },
  });
  if (error) throw new Error(error.message);

  await notify(driverId, {
    type: 'wallet', category: 'earnings',
    title: `🎁 +$${amount.toFixed(2)} TCG launch bonus`,
    message: `Thanks for delivering ${job.job_number || 'this job'} — we added $${amount.toFixed(2)} on top of your fare.`,
    referenceId: jobId,
    url: '/driver/wallet',
  });
}

// ── Abuse screen for completed jobs ──
// Cheap heuristics for fake / collusive deliveries. Any hit: TCG bonus is held,
// a row goes to job_review_flags (if the table exists) and admins are notified.
// The fare itself still releases — withdrawals are approved manually, so a flagged
// driver can be reviewed before cash leaves.
function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function screenCompletedJob(job, driverId, jobId) {
  const flags = [];
  if (!driverId) return flags;

  // 1. Pickup and drop-off practically the same place
  let km = parseFloat(job.distance_km) || 0;
  if (!km && job.pickup_lat && job.pickup_lng && job.delivery_lat && job.delivery_lng) {
    km = haversineKm(+job.pickup_lat, +job.pickup_lng, +job.delivery_lat, +job.delivery_lng);
  }
  if (km > 0 && km < 1) flags.push(`short_distance:${km.toFixed(2)}km`);
  if (job.pickup_address && job.delivery_address && job.pickup_address.trim().toLowerCase() === job.delivery_address.trim().toLowerCase()) flags.push('same_address');

  // 2. No proof of delivery at all
  if (!job.delivery_photo && !job.signature_image && !job.customer_signature_url && !job.pickup_photo) flags.push('no_proof');

  // 3. Posted-to-confirmed in under 20 minutes
  const ageMin = (Date.now() - new Date(job.created_at).getTime()) / 60000;
  if (ageMin < 20) flags.push(`too_fast:${Math.round(ageMin)}min`);

  // 4. Driver and customer are the same person (phone / email)
  try {
    const [{ data: drv }, { data: cli }] = await Promise.all([
      supabaseAdmin.from('express_users').select('phone, email').eq('id', driverId).single(),
      supabaseAdmin.from('express_users').select('phone, email').eq('id', job.client_id).single(),
    ]);
    const dp = normalizePhone(drv?.phone), cp = normalizePhone(cli?.phone);
    if (dp && cp && dp === cp) flags.push('same_phone');
    const de = String(drv?.email || '').toLowerCase().split('+')[0], ce = String(cli?.email || '').toLowerCase().split('+')[0];
    if (de && ce && de === ce) flags.push('same_email');
  } catch {}

  // 5. Same driver–customer pair keeps completing jobs (4th+ job)
  try {
    const { count } = await supabaseAdmin
      .from('express_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('assigned_driver_id', driverId)
      .eq('client_id', job.client_id)
      .in('status', ['confirmed', 'completed']);
    if ((count || 0) >= 4) flags.push(`pair_repeat:${count}`);
  } catch {}

  if (flags.length === 0) return flags;

  // Record (table optional — see sql/2026-09-24-job-review-flags.sql)
  try {
    await supabaseAdmin.from('job_review_flags').insert([{
      job_id: jobId,
      driver_id: driverId,
      client_id: job.client_id,
      reasons: flags,
      bonus_held: true,
      coupon_discount: parseFloat(job.coupon_discount) || 0,
    }]);
  } catch (e) {
    console.warn('[abuse-screen] job_review_flags insert skipped:', e?.message);
  }

  // Alert admins
  try {
    const { data: admins } = await supabaseAdmin.from('express_users').select('id').eq('role', 'admin').eq('is_active', true);
    for (const a of admins || []) {
      await notify(a.id, {
        type: 'system', category: 'account_alerts',
        title: `⚠️ Review job ${job.job_number || ''}`,
        message: `Flagged on completion: ${flags.join(', ')}. TCG bonus held; check before approving the driver's withdrawal.`,
        referenceId: jobId,
        url: `/admin/jobs`,
      });
    }
  } catch {}

  console.warn(`[abuse-screen] job ${job.job_number} flagged: ${flags.join(', ')}`);
  return flags;
}

// Geofence miss (log mode, or a block-mode miss an admin later overrides): record + tell the admins.
async function flagGeofence(job, stage, geo, driverId) {
  const tag = geo.reason === 'too_far' ? `${stage}_far:${geo.distance_m}m` : `${stage}_no_location`;
  try {
    await supabaseAdmin.from('job_review_flags').insert([{
      job_id: job.id,
      driver_id: driverId,
      client_id: job.client_id,
      reasons: [tag, `source:${geo.source || 'none'}`, ...(geo.accuracy_m != null ? [`accuracy:${Math.round(geo.accuracy_m)}m`] : [])],
      bonus_held: false,
      coupon_discount: parseFloat(job.coupon_discount) || 0,
    }]);
  } catch (e) {
    console.warn('[geofence] job_review_flags insert skipped:', e?.message);
  }
  console.warn(`[geofence] ${job.job_number} ${tag}`);
  // Only a real distance miss is worth a push/email; a missing fix (older app build) is just recorded
  if (geo.reason === 'too_far') {
    await alertAdmins({
      type: 'geofence',
      title: `📍 ${job.job_number}: ${stage} confirmed ${formatDistance(geo.distance_m)} from the pin`,
      message: `Driver confirmed ${stage} ${formatDistance(geo.distance_m)} away from the ${stage} address (allowed ${geo.allowed_m} m${geo.accuracy_m != null ? `, GPS accuracy ${Math.round(geo.accuracy_m)} m` : ''}). Check with the driver.`,
      referenceId: job.id,
      url: '/admin/jobs',
    });
  }
}
