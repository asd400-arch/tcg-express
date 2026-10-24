import { NextResponse, after } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase-server';
import { checkPromoEligibility } from '../../../lib/promo-guard';
import { getSession, requireAuth } from '../../../lib/auth';
import {
  VALID_VEHICLE_KEYS,
  SMALL_VEHICLE_KEYS,
  getVehicleModeIndex,
  normalizeVehicleKey,
  calculateFare,
  getSizeTierFromWeight,
  getSizeTierFromVolume,
  getHigherSizeTier,
  SAVE_MODE_WINDOWS,
  BASIC_EQUIPMENT,
  SPECIAL_EQUIPMENT,
} from '../../../lib/fares';
import { findMatchingZones, calculateZoneSurcharge, isInRestrictedZone } from '../../../lib/geo';
import { sendPushToUser } from '../../../lib/web-push';
import { isQuoteJob, isCrossBorder, MY_CITIES, CUSTOMS_AGENT_OPTIONS, CROSS_BORDER_BLOCKED_VEHICLES } from '../../../lib/pricing-mode';
import { jobPriceLine, maybeRunDispatchSweep, listActiveDrivers, isSchemaMissing } from '../../../lib/dispatch';
import { getRouteLabel } from '../../../lib/job-helpers';
import { cleanString } from '../../../lib/validate';
import { alertNewJob } from '../../../lib/admin-alerts';
import { MIN_PICKUP_LEAD_MIN, minPickupMessage, extractUnit } from '../../../lib/job-rules';
import { driverCanTakeJob, resolveDriverCode, driverShortName, loadDriverPoolProfile } from '../../../lib/driver-pool';
import { collapseTrips } from '../../../lib/driver-pool-rules';
import { checkVehicleFit, checkVehicleFitForJob } from '../../../lib/fares';
import { isFixedPricePromo, fixedPriceEligibility, fixedPriceDiscount } from '../../../lib/fleet-promo';

/**
 * Cross-border (Malaysia) job details from the request body — Phase 1, 30 Sep 2026.
 * Returns { error } or { details } (null when the job is a normal Singapore delivery).
 */
function parseCrossBorder(body) {
  const country = String(body.destination_country || '').toUpperCase();
  const wanted = body.cross_border === true || country === 'MY';
  if (!wanted) return { details: null };
  if (country && country !== 'MY') return { error: 'Only deliveries to Malaysia are supported for now' };

  const d = body.cross_border_details && typeof body.cross_border_details === 'object' ? body.cross_border_details : {};
  const city = MY_CITIES.find((c) => c.key === d.city);
  if (!city) return { error: 'Choose the Malaysian city (Johor Bahru, Kuala Lumpur or Other)' };
  const cityOther = cleanString(d.city_other, 80);
  if (city.key === 'other' && !cityOther) return { error: 'Tell us the Malaysian city or town' };
  const consignee = cleanString(d.consignee_company, 120);
  if (!consignee) return { error: 'Consignee company name is required for customs' };
  const goods = cleanString(d.goods_description, 500);
  if (!goods) return { error: 'Describe the goods for the customs declaration' };
  const declared = parseFloat(d.declared_value_sgd);
  if (!Number.isFinite(declared) || declared < 0) return { error: 'Declared value (S$) is required for customs' };
  const agent = CUSTOMS_AGENT_OPTIONS.find((a) => a.key === d.customs_agent) ? d.customs_agent : 'tcg';
  const agentName = agent === 'own' ? cleanString(d.customs_agent_name, 120) : null;
  if (agent === 'own' && !agentName) return { error: 'Name your customs agent, or let TCG handle the paperwork' };
  const packages = parseInt(d.packages, 10);
  const postcode = cleanString(d.postcode, 10);
  const vehicle = String(body.vehicle_required || 'any');
  if (CROSS_BORDER_BLOCKED_VEHICLES.includes(vehicle)) return { error: 'Cross-border runs need a car, van or lorry' };

  return {
    details: {
      city: city.key,
      city_other: city.key === 'other' ? cityOther : null,
      state: city.key === 'other' ? (cleanString(d.state, 40) || null) : city.state,
      postcode: postcode || null,
      consignee_company: consignee,
      goods_description: goods,
      declared_value_sgd: Math.round(declared * 100) / 100,
      packages: Number.isFinite(packages) && packages > 0 ? packages : null,
      hs_code: cleanString(d.hs_code, 20) || null,
      customs_agent: agent,
      customs_agent_name: agentName,
    },
  };
}

function parseDimensions(dimStr) {
  if (!dimStr) return { l: 0, w: 0, h: 0 };
  const nums = String(dimStr).match(/[\d.]+/g);
  if (!nums || nums.length < 3) return { l: 0, w: 0, h: 0 };
  return { l: parseFloat(nums[0]), w: parseFloat(nums[1]), h: parseFloat(nums[2]) };
}

function getAreaFromAddress(addr) {
  if (!addr) return '';
  const parts = addr.split(',').map(p => p.trim());
  if (parts.length >= 3) return parts[parts.length - 2];
  if (parts.length === 2) return parts[0];
  return addr.length > 35 ? addr.slice(0, 32) + '...' : addr;
}

export async function GET(request) {
  try {
    const session = getSession(request);
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { searchParams } = new URL(request.url);
    const statuses = searchParams.getAll('status');
    const status = searchParams.get('status');
    const role = searchParams.get('role');
    const clientIdParam = searchParams.get('client_id');
    const limit = parseInt(searchParams.get('limit') || '0', 10);

    const ACTIVE_STATUSES = ['open', 'bidding', 'assigned', 'pickup_confirmed', 'in_transit', 'delivered'];
    const COMPLETED_STATUSES = ['confirmed', 'completed'];

    let query = supabaseAdmin.from('express_jobs').select('*');

    const browseStatuses = statuses.length > 0 ? statuses : (status ? [status] : []);
    const isJobBoard = browseStatuses.length > 0
      && browseStatuses.every((s) => ['open', 'bidding'].includes(s));

    if (isJobBoard) {
      // Available jobs listing (drivers browsing open / bidding)
      query = supabaseAdmin
        .from('express_jobs')
        .select('*')
        .in('status', browseStatuses);
      // Cross-border (Malaysia) jobs are shown only to verified cross-border drivers
      if (session.role === 'driver') {
        const { data: me, error: meErr } = await supabaseAdmin
          .from('express_users')
          .select('cross_border_ready')
          .eq('id', session.userId)
          .maybeSingle();
        if (!meErr && me && me.cross_border_ready !== true) {
          query = query.eq('cross_border', false);
        }
        // meErr = migration not run yet → no cross-border jobs exist, nothing to hide
      }
      query = query.order('created_at', { ascending: false });
    } else {
      const isClientUser = session.role === 'client' || clientIdParam === 'me';
      const selectFields = isClientUser
        ? '*, driver:assigned_driver_id(contact_name, phone, driver_rating, vehicle_type, vehicle_plate)'
        : '*';

      query = supabaseAdmin.from('express_jobs').select(selectFields);

      if (role === 'driver' || session.role === 'driver') {
        query = query.eq('assigned_driver_id', session.userId);
      } else if (isClientUser) {
        query = query.eq('client_id', session.userId);
      } else if (session.role === 'client') {
        query = query.eq('client_id', session.userId);
      }

      if (status === 'active') {
        query = query.in('status', ACTIVE_STATUSES);
      } else if (status === 'completed') {
        query = query.in('status', COMPLETED_STATUSES);
      } else if (status === 'open') {
        query = query.eq('status', 'open');
      } else if (status) {
        query = query.eq('status', status);
      }

      if (limit > 0) {
        query = query.limit(limit);
      }

      query = query.order('created_at', { ascending: false });
    }

    let { data, error } = await query;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    // Job board: hide jobs booked for the TCG fleet or for another driver (2 Oct 2026)
    if (isJobBoard && session.role === 'driver' && Array.isArray(data)) {
      const me = await loadDriverPoolProfile(session.userId);
      // …and jobs whose vehicle the driver can't take (12 Oct 2026 — a car driver could see a van job,
      // tap Accept and only then be told the vehicle is too small)
      const fitsVehicle = (j) => !j.vehicle_required || j.vehicle_required === 'any' || !me?.vehicle_type
        || checkVehicleFitForJob(me.vehicle_type, j, me).ok;
      data = collapseTrips(data.filter((j) => driverCanTakeJob(j, me) && fitsVehicle(j)));
    }
    // Drivers' job boards poll this every 30 s — piggyback the dispatch sweep (throttled, after the response)
    after(() => maybeRunDispatchSweep());
    return NextResponse.json({ data });
  } catch (err) {
    console.error('GET /api/jobs error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const session = getSession(request);
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (session.role !== 'client') return NextResponse.json({ error: 'Only clients can create jobs' }, { status: 403 });

    const body = await request.json();

    // Cross-border (Malaysia) delivery? Always a quote job; no voucher, no formula fare.
    const xb = parseCrossBorder(body);
    if (xb.error) return NextResponse.json({ error: xb.error }, { status: 400 });
    const crossBorderDetails = xb.details;

    // Unit numbers are required (2 Oct 2026): either sent as a field, or already inside the address,
    // or the customer ticked "No unit". Malaysia delivery addresses are free text and are exempt.
    const hasUnit = (unit, address) => Boolean(String(unit || '').trim()) || Boolean(extractUnit(address));
    if (!hasUnit(body.pickup_unit, body.pickup_address)) {
      return NextResponse.json({ error: 'Please add the pickup unit number (e.g. #05-01), or tick "No unit" for a landed house or whole building.', code: 'pickup_unit_required' }, { status: 400 });
    }
    if (!crossBorderDetails && !hasUnit(body.delivery_unit, body.delivery_address)) {
      return NextResponse.json({ error: 'Please add the delivery unit number (e.g. #05-01), or tick "No unit" for a landed house or whole building.', code: 'delivery_unit_required' }, { status: 400 });
    }

    // Who may take it (2 Oct 2026): any on-call driver, TCG Express fleet only, or one driver by code.
    const requestedPool = ['tcg', 'direct'].includes(body.driver_pool) ? body.driver_pool : (body.driver_code ? 'direct' : 'open');
    let targetDriver = null;
    if (requestedPool === 'direct') {
      const r = await resolveDriverCode(body.driver_code);
      if (r.error) return NextResponse.json({ error: r.error, code: 'driver_code_invalid' }, { status: r.status || 400 });
      targetDriver = r.driver;
      const wantVehicle = body.vehicle_required || body.vehicle_mode;
      if (wantVehicle && wantVehicle !== 'any' && !checkVehicleFitForJob(targetDriver.vehicle_type, { vehicle_required: wantVehicle, target_driver_id: targetDriver.id }, targetDriver).ok) {
        return NextResponse.json({ error: `${driverShortName(targetDriver.contact_name)} drives a ${targetDriver.vehicle_type || 'different vehicle'}, which doesn't fit this job. Pick a smaller vehicle or another option.`, code: 'driver_vehicle_mismatch' }, { status: 400 });
      }
      if (crossBorderDetails) {
        const { data: xbOk } = await supabaseAdmin.from('express_users').select('cross_border_ready').eq('id', targetDriver.id).maybeSingle();
        if (xbOk?.cross_border_ready !== true) {
          return NextResponse.json({ error: `${driverShortName(targetDriver.contact_name)} isn't verified for cross-border runs yet.`, code: 'driver_not_cross_border' }, { status: 400 });
        }
      }
    } else if (requestedPool === 'tcg') {
      const { count, error: fleetErr } = await supabaseAdmin
        .from('express_users')
        .select('id', { count: 'exact', head: true })
        .eq('role', 'driver').eq('tcg_fleet', true).eq('is_active', true);
      if (fleetErr && isSchemaMissing(fleetErr)) {
        return NextResponse.json({ error: 'TCG Express fleet booking is being switched on — please try again shortly.' }, { status: 503 });
      }
      if (!count) {
        return NextResponse.json({ error: 'No TCG Express fleet driver is available yet. Choose "Any available driver" for now.', code: 'tcg_fleet_empty' }, { status: 400 });
      }
    }

    // Validate and calculate voucher discount (if provided)
    let couponDiscount = 0;
    let validatedCouponId = null;
    let fixedPricePromo = null; // flat-rate voucher (e.g. FLEET15): discount is set from the final fare below
    if (body.coupon_id && !crossBorderDetails) {
      const { data: promo } = await supabaseAdmin
        .from('promo_codes')
        .select('*')
        .eq('id', body.coupon_id)
        .single();

      if (promo && promo.is_active) {
        const now = new Date();
        const notExpired = !promo.valid_until || new Date(promo.valid_until) >= now;
        const isStarted = !promo.valid_from || new Date(promo.valid_from) <= now;
        const withinUsageLimit = !promo.usage_limit || promo.usage_count < promo.usage_limit;

        if (notExpired && isStarted && withinUsageLimit) {
          // Business verification + cross-account cap — refuse loudly rather than silently dropping the discount
          const gate = await checkPromoEligibility(promo, session.userId);
          if (!gate.ok) {
            return NextResponse.json({ error: gate.error, code: gate.code }, { status: 400 });
          }

          // Per-user usage check
          let perUserOk = true;
          if (promo.per_user_limit) {
            const { count } = await supabaseAdmin
              .from('express_jobs')
              .select('id', { count: 'exact', head: true })
              .eq('coupon_id', promo.id)
              .eq('client_id', session.userId)
              .not('status', 'eq', 'cancelled');
            if (count >= promo.per_user_limit) perUserOk = false;
          }

          // New customers only check
          let newCustomerOk = true;
          if (promo.new_customers_only) {
            const { count } = await supabaseAdmin
              .from('express_jobs')
              .select('id', { count: 'exact', head: true })
              .eq('client_id', session.userId)
              .not('status', 'eq', 'cancelled');
            if (count > 0) newCustomerOk = false;
          }

          if (perUserOk && newCustomerOk && isFixedPricePromo(promo)) {
            const elig = fixedPriceEligibility({
              driverPool: requestedPool,
              weight: body.weight ?? body.item_weight,
              dimensions: body.dimensions || body.item_dimensions,
              crossBorder: Boolean(crossBorderDetails),
            });
            if (!elig.ok) return NextResponse.json({ error: elig.error, code: elig.code }, { status: 400 });
            fixedPricePromo = promo;
            validatedCouponId = promo.id;
          } else if (perUserOk && newCustomerOk) {
            // Cap the voucher against the job's upper budget, not the 80% floor — otherwise a
            // "S$10 off" voucher on a S$11 fare (budget_min 9) was silently cut to S$9.
            const orderAmount = Math.max(
              parseFloat(body.budget_max) || 0,
              parseFloat(body.budget_min) || 0,
              parseFloat(body.budget) || 0,
              parseFloat(body.estimated_fare) || 0,
            );
            const meetsMinOrder = !promo.min_order_amount || orderAmount >= parseFloat(promo.min_order_amount);

            if (meetsMinOrder) {
              if (promo.discount_type === 'percentage') {
                couponDiscount = orderAmount * (parseFloat(promo.discount_value) / 100);
                if (promo.max_discount) couponDiscount = Math.min(couponDiscount, parseFloat(promo.max_discount));
              } else {
                couponDiscount = parseFloat(promo.discount_value);
              }
              couponDiscount = Math.min(couponDiscount, orderAmount);
              validatedCouponId = promo.id;
            }
          }
        }
      }
      // If validation fails silently, job still creates without discount
    }

    // Server-side fare validation — recalculate and compare with client estimate
    let correctedBudgetMin = null;
    let correctedBudgetMax = null;
    let savedFare = null; // captured for fare_breakdown persistence
    if (!crossBorderDetails) try {
      const fareWeight = parseFloat(body.item_weight) || 0;
      const dims = parseDimensions(body.item_dimensions);
      const fareVehicle = normalizeVehicleKey(body.vehicle_required);
      const fareUrgency = ['express', 'urgent'].includes(body.urgency) ? body.urgency : 'standard';
      const fareIsEv = !!body.is_ev_selected;
      const saveModeWindowHours = parseInt(body.save_mode_window) || 0;
      let saveModeDiscount = 0;
      if (saveModeWindowHours > 0) {
        const win = SAVE_MODE_WINDOWS.find(w => w.hours === saveModeWindowHours);
        saveModeDiscount = win?.discount || 0;
      }
      const validEquipKeys = new Set(BASIC_EQUIPMENT.map(e => e.key));
      const basicEquipmentKeys = (body.equipment_needed || []).filter(k => validEquipKeys.has(k));
      const validSpecialKeys = new Set(SPECIAL_EQUIPMENT.filter(e => e.price > 0).map(e => e.key));
      const specialEquipmentKeys = (body.equipment_needed || []).filter(k => validSpecialKeys.has(k));
      const fareManpower = parseInt(body.manpower_count) || 1;
      const fareAddons = fareManpower > 1 ? { extra_manpower: fareManpower - 1 } : {};

      const sizeFromWeight = getSizeTierFromWeight(fareWeight);
      const sizeFromVolume = getSizeTierFromVolume(dims.l, dims.w, dims.h);
      const sizeTier = getHigherSizeTier(sizeFromWeight, sizeFromVolume) || 'small';

      const serverFare = savedFare = calculateFare({
        sizeTier,
        vehicleMode: fareVehicle || undefined,
        urgency: fareUrgency,
        isEvSelected: fareIsEv,
        saveModeDiscount,
        basicEquipment: basicEquipmentKeys,
        specialEquipment: specialEquipmentKeys,
        addons: fareAddons,
      });

      if (serverFare) {
        const clientEstimated = parseFloat(body.estimated_fare) || 0;
        if (clientEstimated > 0) {
          const diff = Math.abs(serverFare.total - clientEstimated);
          if (diff > 0.50) {
            console.warn(
              `[FARE-MISMATCH] user=${session.userId} client=$${clientEstimated.toFixed(2)} server=$${serverFare.total.toFixed(2)} diff=$${diff.toFixed(2)}`
            );
            correctedBudgetMin = Math.max(0, parseFloat((serverFare.total - couponDiscount).toFixed(2)));
            correctedBudgetMax = Math.round(serverFare.total * 1.5);
          }
        }
      } else {
        console.error('[FARE-VALIDATE] calculateFare returned null', {
          sizeTier, vehicleMode: fareVehicle || null,
          urgency: fareUrgency, user_id: session.userId,
        });
      }
    } catch (fareErr) {
      console.error('[FARE-VALIDATE] Error:', fareErr?.message);
    }

    // ── Fixed-price model (27 Sep 2026) ──────────────────────────────────────
    // The fare is what the driver gets (before commission). A voucher is TCG-funded and can't be
    // worth more than the fare; the customer pays fare − voucher, which is stored in budget_min.
    // budget_max is only the ceiling for driver quotes (quote jobs). Same rule for app and web.
    let fareForJob = 0;
    if (crossBorderDetails) {
      fareForJob = 0; // no formula price: drivers quote the whole run
    } else if (correctedBudgetMin != null && savedFare) {
      fareForJob = savedFare.total; // client estimate was off → server fare
    } else {
      let clientFare = parseFloat(body.estimated_fare) || 0;
      if (!clientFare && typeof body.special_requirements === 'string') {
        try { clientFare = parseFloat(JSON.parse(body.special_requirements)?.estimated_fare) || 0; } catch { /* plain text */ }
      }
      fareForJob = clientFare || savedFare?.total || 0;
    }
    let pricedBudgetMin = null;
    let pricedBudgetMax = null;
    if (crossBorderDetails) {
      // Open quote: budget_min 0 (nothing charged until a quote is accepted); optional ceiling from the customer
      pricedBudgetMin = 0;
      const ceiling = parseFloat(body.budget_max) || 0;
      pricedBudgetMax = ceiling > 0 ? Math.round(ceiling * 100) / 100 : null;
    } else if (fareForJob > 0) {
      const r2p = (v) => Math.round(v * 100) / 100;
      fareForJob = r2p(fareForJob);
      if (fixedPricePromo) couponDiscount = fixedPriceDiscount(fixedPricePromo, fareForJob);
      if (couponDiscount > 0) couponDiscount = r2p(Math.min(couponDiscount, fareForJob));
      pricedBudgetMin = r2p(Math.max(0, fareForJob - couponDiscount));
      const askedMax = correctedBudgetMax ?? (parseFloat(body.budget_max) || 0);
      pricedBudgetMax = askedMax > fareForJob ? r2p(askedMax) : Math.round(fareForJob * 1.3);
    }

    // Check wallet balance before allowing job creation (what the customer will pay)
    let minBudget = pricedBudgetMin ?? correctedBudgetMin ?? (parseFloat(body.budget_min) || parseFloat(body.budget) || parseFloat(body.estimated_fare) || 0);
    // Legacy path (no fare known): a validated voucher covers part of the budget
    if (pricedBudgetMin == null && correctedBudgetMin == null && couponDiscount > 0) {
      minBudget = Math.max(0, minBudget - couponDiscount);
    }
    if (minBudget > 0) {
      const { data: wallet } = await supabaseAdmin
        .from('wallets')
        .select('balance')
        .eq('user_id', session.userId)
        .single();

      const balance = parseFloat(wallet?.balance) || 0;
      if (balance < minBudget) {
        return NextResponse.json({
          error: 'Insufficient wallet balance to create this job',
          available: balance.toFixed(2),
          required: minBudget.toFixed(2),
        }, { status: 400 });
      }
    }

    // Validate pickup time: at least MIN_PICKUP_LEAD_MIN (60) minutes from now (1 Oct 2026 — the first
    // organic job gave drivers 31 minutes and nobody accepted in time).
    const pickupBy = body.pickup_date || body.pickup_by || null;
    if (pickupBy) {
      const pickupTime = new Date(pickupBy);
      const minPickup = new Date(Date.now() + (MIN_PICKUP_LEAD_MIN - 1) * 60000); // 1 min slack for clock drift
      if (Number.isNaN(pickupTime.getTime())) {
        return NextResponse.json({ error: 'Invalid pickup time' }, { status: 400 });
      }
      if (pickupTime < minPickup) {
        return NextResponse.json({ error: minPickupMessage(), code: 'pickup_too_soon', min_lead_min: MIN_PICKUP_LEAD_MIN }, { status: 400 });
      }
    }

    // Build special_requirements JSON: merge fare data + special instructions
    const fareInfo = {};
    if (body.size_tier) fareInfo.size_tier = body.size_tier;
    if (body.addons) fareInfo.addons = body.addons;
    if (body.estimated_fare != null) fareInfo.estimated_fare = parseFloat(body.estimated_fare);

    let specialReqs = body.special_instructions || body.special_requirements || '';
    if (Object.keys(fareInfo).length > 0) {
      // Store fare data as JSON alongside any text instructions
      specialReqs = JSON.stringify({
        ...(specialReqs ? { notes: specialReqs } : {}),
        ...fareInfo,
      });
    }

    // Build item description from title + description
    let itemDescription = body.title || body.item_description || '';
    if (body.title && body.description) {
      itemDescription = `${body.title} - ${body.description}`;
    }

    // Map mobile field names to database column names
    const jobData = {
      client_id: session.userId,
      status: 'open',
      item_category: body.category || body.item_category || 'general',
      item_description: itemDescription,
      pickup_address: body.pickup_address || '',
      delivery_address: body.delivery_address || '',
      pickup_contact: body.pickup_contact || '',
      pickup_phone: body.pickup_phone || '',
      pickup_instructions: body.pickup_instructions || null,
      delivery_contact: body.delivery_contact || '',
      delivery_phone: body.delivery_phone || '',
      delivery_instructions: body.delivery_instructions || null,
      item_weight: body.weight != null ? parseFloat(body.weight) : (body.item_weight != null ? parseFloat(body.item_weight) : null),
      item_dimensions: body.dimensions || body.item_dimensions || null,
      special_requirements: specialReqs || null,
      equipment_needed: body.equipment_needed || [],
      urgency: body.urgency || 'standard',
      budget_min: pricedBudgetMin ?? correctedBudgetMin ?? (body.budget != null ? parseFloat(body.budget) : (body.budget_min != null ? parseFloat(body.budget_min) : null)),
      budget_max: pricedBudgetMax ?? correctedBudgetMax ?? (body.budget != null ? parseFloat(body.budget) : (body.budget_max != null ? parseFloat(body.budget_max) : null)),
      pickup_by: body.pickup_date || body.pickup_by || null,
      deliver_by: body.deliver_by || null,
      manpower_count: body.manpower_count || 1,
      vehicle_required: body.vehicle_required || 'any',
      is_ev_selected: body.is_ev_selected || false,
      co2_saved_kg: body.co2_saved_kg != null ? parseFloat(body.co2_saved_kg) : null,
      green_points_earned: body.green_points_earned != null ? parseInt(body.green_points_earned) : null,
      job_type: body.job_type || 'spot',
      delivery_mode: body.delivery_mode || 'express',
      save_mode_window: body.save_mode_window != null ? parseInt(body.save_mode_window) : null,
      save_mode_deadline: body.save_mode_deadline || null,
      schedule_id: body.schedule_id || null,
      item_photos: Array.isArray(body.item_photos) ? body.item_photos : [],
    };

    // Apply validated voucher discount
    if (validatedCouponId) {
      jobData.coupon_id = validatedCouponId;
      jobData.coupon_discount = couponDiscount;
    }

    // Driver pool — only written when not 'open', so 'open' jobs keep working before the migration
    if (requestedPool !== 'open') {
      jobData.driver_pool = requestedPool;
      if (targetDriver) jobData.target_driver_id = targetDriver.id;
    }

    // Cross-border (Malaysia): quote-only, verified drivers, customs details kept with the job
    if (crossBorderDetails) {
      jobData.cross_border = true;
      jobData.destination_country = 'MY';
      jobData.cross_border_details = crossBorderDetails;
      jobData.cross_border_events = [];
      jobData.budget_min = 0;
      jobData.budget_max = pricedBudgetMax;
      jobData.delivery_mode = 'express';
      jobData.save_mode_window = null;
      jobData.save_mode_deadline = null;
      jobData.is_ev_selected = false;
    }

    // Geo-fencing validation
    const hasCoords = body.pickup_lat != null || body.delivery_lat != null;
    if (hasCoords) {
      try {
        const { data: zones } = await supabaseAdmin
          .from('service_zones')
          .select('*')
          .eq('is_active', true);

        if (zones && zones.length > 0) {
          if (body.pickup_lat != null && body.pickup_lng != null) {
            if (isInRestrictedZone(body.pickup_lat, body.pickup_lng, zones)) {
              return NextResponse.json({ error: 'Pickup address is in a restricted zone' }, { status: 400 });
            }
          }
          if (body.delivery_lat != null && body.delivery_lng != null) {
            if (isInRestrictedZone(body.delivery_lat, body.delivery_lng, zones)) {
              return NextResponse.json({ error: 'Delivery address is in a restricted zone' }, { status: 400 });
            }
          }
          // Recalculate zone surcharge server-side
          const pickupSurchargeZones = body.pickup_lat != null ? findMatchingZones(body.pickup_lat, body.pickup_lng, zones).filter(z => z.zone_type === 'surcharge') : [];
          const deliverySurchargeZones = body.delivery_lat != null ? findMatchingZones(body.delivery_lat, body.delivery_lng, zones).filter(z => z.zone_type === 'surcharge') : [];
          const allZones = [...pickupSurchargeZones, ...deliverySurchargeZones].filter((z, i, arr) => arr.findIndex(x => x.id === z.id) === i);
          if (allZones.length > 0) {
            const baseFare = parseFloat(body.estimated_fare) || parseFloat(body.budget_min) || 0;
            jobData.zone_surcharge = calculateZoneSurcharge(baseFare, allZones);
          }
        }
      } catch {
        // Don't fail job creation if geo-fencing check fails
      }
    }
    if (body.pickup_lat != null) jobData.pickup_lat = parseFloat(body.pickup_lat);
    if (body.pickup_lng != null) jobData.pickup_lng = parseFloat(body.pickup_lng);
    if (body.delivery_lat != null) jobData.delivery_lat = parseFloat(body.delivery_lat);
    if (body.delivery_lng != null) jobData.delivery_lng = parseFloat(body.delivery_lng);

    // Small-parcel vehicles are no longer offered (strategy change 24 Oct 2026)
    if (SMALL_VEHICLE_KEYS.includes(jobData.vehicle_required)) {
      return NextResponse.json({
        error: 'TCG Express now handles van, lorry and project cargo only. Please choose a van or larger vehicle, or request a quote.',
        code: 'small_vehicle_discontinued',
      }, { status: 400 });
    }

    // Validate vehicle_required against valid keys
    if (jobData.vehicle_required !== 'any' && !VALID_VEHICLE_KEYS.includes(jobData.vehicle_required)) {
      // Allow legacy keys for backward compat
      const legacyKeys = ['van', 'truck', 'lorry'];
      if (!legacyKeys.includes(jobData.vehicle_required)) {
        return NextResponse.json({ error: 'Invalid vehicle type' }, { status: 400 });
      }
    }

    // Persist fare breakdown so bid-acceptance can populate payments table
    const _r2 = v => Math.round((Number(v) || 0) * 100) / 100;
    if (savedFare) {
      jobData.fare_breakdown = {
        base_fare:          _r2(savedFare.baseFare),
        urgency_surcharge:  _r2((savedFare.baseWithUrgency || 0) - (savedFare.baseFare || 0)),
        distance_surcharge: _r2((jobData.zone_surcharge || 0) + (savedFare.distSurcharge || 0)),
        addon_total:        _r2(savedFare.addonTotal),
        save_mode_discount: _r2(savedFare.saveModeDiscount),
        ev_discount:        _r2(savedFare.evDiscount),
        promo_discount:     _r2(couponDiscount),
        total:              _r2(savedFare.total),
        source:             'server',
      };
    } else {
      const clientTotal = parseFloat(body.estimated_fare) || parseFloat(body.budget_min) || 0;
      if (clientTotal > 0) {
        jobData.fare_breakdown = {
          base_fare:          0,
          urgency_surcharge:  0,
          distance_surcharge: 0,
          addon_total:        0,
          save_mode_discount: 0,
          ev_discount:        0,
          promo_discount:     _r2(couponDiscount),
          total:              _r2(Math.max(0, clientTotal - couponDiscount)),
          source:             'client_estimate',
        };
      }
    }

    const { data, error } = await supabaseAdmin
      .from('express_jobs')
      .insert([jobData])
      .select()
      .single();

    if (error) {
      if (crossBorderDetails && isSchemaMissing(error)) {
        return NextResponse.json({ error: 'Cross-border deliveries are being switched on — please try again shortly.' }, { status: 503 });
      }
      if (requestedPool !== 'open' && isSchemaMissing(error)) {
        return NextResponse.json({ error: 'Choosing a driver is being switched on — please try again shortly, or choose "Any available driver".' }, { status: 503 });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    // Increment voucher usage count
    if (validatedCouponId) {
      try {
        await supabaseAdmin.rpc('increment_field', { table_name: 'promo_codes', field_name: 'usage_count', row_id: validatedCouponId });
      } catch {
        // Fallback: direct update if RPC not available
        try {
          const { data: current } = await supabaseAdmin.from('promo_codes').select('usage_count').eq('id', validatedCouponId).single();
          await supabaseAdmin.from('promo_codes').update({ usage_count: (current?.usage_count || 0) + 1 }).eq('id', validatedCouponId);
        } catch {
          // Don't fail job creation if usage count update fails
        }
      }
    }

    // Push notifications FIRST (time-critical — must run before anything that could timeout)
    const crossBorderJob = isCrossBorder(data);
    const pickupArea = getAreaFromAddress(jobData.pickup_address);
    const deliveryArea = getAreaFromAddress(jobData.delivery_address);
    const routeLine = crossBorderJob ? getRouteLabel(data) : `${pickupArea} → ${deliveryArea}`;
    const pushBody = `${data.job_number} | ${jobPriceLine(data)} | ${routeLine}`;
    const pushTitle = targetDriver
      ? '📌 Job booked for you — please accept'
      : crossBorderJob
        ? '🇲🇾 Cross-border job — send your quote'
        : isQuoteJob(data) ? '🚚 New job — send your quote' : '🚚 New job — first to accept gets it';

    // Who hears about it: active drivers allowed by the job's pool; Malaysia runs → verified cross-border drivers only
    const activeDrivers = await listActiveDrivers();
    const alertDrivers = activeDrivers
      .filter(d => !crossBorderJob || d.cross_border_ready === true)
      .filter(d => driverCanTakeJob(data, d));

    // Push notifications (Expo + Web via sendPushToUser) — drivers only
    let pushedDrivers = 0;
    try {
      const driverIdSet = new Set(alertDrivers.map(u => u.id));

      const { data: subs } = await supabaseAdmin
        .from('express_push_subscriptions')
        .select('user_id');

      if (subs && subs.length > 0) {
        const uniqueUserIds = [...new Set(subs.map(s => s.user_id))].filter(id => driverIdSet.has(id));
        pushedDrivers = uniqueUserIds.length;
        console.log(`[JOB-PUSH] Web push to ${uniqueUserIds.length} subscribed drivers`);

        const results = await Promise.allSettled(
          uniqueUserIds.map(userId =>
            sendPushToUser(userId, {
              title: pushTitle,
              body: pushBody,
              url: '/driver/jobs',
              data: { jobId: data.id, job_id: data.id, type: 'new_job', role: 'driver' },
            })
          )
        );
        const sent = results.filter(r => r.status === 'fulfilled').length;
        const failed = results.filter(r => r.status === 'rejected').length;
        console.log(`[JOB-PUSH] push to ${uniqueUserIds.length} drivers: ${sent} sent, ${failed} failed`);
        results.forEach((r, i) => {
          if (r.status === 'rejected') {
            console.error(`[JOB-PUSH] driver ${uniqueUserIds[i]} failed:`, r.reason?.message || r.reason);
          }
        });
      }
    } catch (pushError) {
      console.error('[JOB-PUSH] Web push error:', pushError?.message);
    }

    // In-app notifications for the same drivers
    try {
      if (alertDrivers.length > 0) {
        const notifications = alertDrivers.map(d => ({
          user_id: d.id,
          type: 'new_job',
          title: `${crossBorderJob ? 'Cross-border job' : 'New Job'}: ${itemDescription.substring(0, 60)}`,
          body: `${jobPriceLine(data)} · ${routeLine} · Job #${data.job_number}`,
          reference_id: String(data.id),
          is_read: false,
        }));
        await supabaseAdmin.from('express_notifications').insert(notifications);
      }
    } catch (notifErr) {
      console.error('[JOB-NOTIF] In-app notification error:', notifErr?.message);
    }

    // Admin safety net (1 Oct 2026): the humans hear about every live job — email + admin push.
    // Runs after the response; the dispatch sweep sends the "no driver after 5 min" follow-up.
    after(() => alertNewJob(data, { pushed: pushedDrivers, inApp: alertDrivers.length }));

    // Record green points for EV delivery
    if (jobData.is_ev_selected && jobData.green_points_earned > 0) {
      try {
        await supabaseAdmin.from('green_points_ledger').insert([{
          user_id: session.userId,
          user_type: 'client',
          job_id: data.id,
          points_earned: jobData.green_points_earned,
          points_type: 'ev_delivery',
          co2_saved_kg: jobData.co2_saved_kg,
        }]);
      } catch {
        // Don't fail job creation if green points recording fails
      }
    }

    return NextResponse.json({ data });
  } catch (err) {
    console.error('POST /api/jobs error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
