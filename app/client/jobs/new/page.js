'use client';
import { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '../../../components/AuthContext';
import Sidebar from '../../../components/Sidebar';
import { useToast } from '../../../components/Toast';
import { supabase } from '../../../../lib/supabase';
import useMobile from '../../../components/useMobile';
import { JOB_CATEGORIES } from '../../../../lib/constants';
import {
  SIZE_TIERS, WEIGHT_RANGES, URGENCY_MULTIPLIERS, ADDON_OPTIONS,
  BASIC_EQUIPMENT, SPECIAL_EQUIPMENT, VEHICLE_MODES, CUSTOMER_VEHICLE_MODES, autoSelectCustomerVehicle, getVehicleModeIndex,
  calculateFare, getSizeTierFromWeight, getSizeTierFromVolume, getHigherSizeTier, getAutoManpower,
  EV_EMISSION_FACTORS, EV_DISCOUNT_RATE, calculateCO2Saved, calculateGreenPoints, calculateEvDiscount,
  SAVE_MODE_WINDOWS, SAVE_MODE_GREEN_POINTS, DIMENSION_PRESETS,
} from '../../../../lib/fares';
import { findMatchingZones, calculateZoneSurcharge, isInRestrictedZone } from '../../../../lib/geo';
import { toLocalDatetime } from '../../../../lib/job-helpers';
import { defaultPickupDate, pickupTooSoon, minPickupMessage, PICKUP_LEAD_NOTE, NO_UNIT_LABEL, composeAddress } from '../../../../lib/job-rules';
import { isQuoteJob, MY_CITIES, CUSTOMS_AGENT_OPTIONS } from '../../../../lib/pricing-mode';
import useLocale from '../../../components/useLocale';

function AddressAutocomplete({ value, onChange, onSelect, placeholder, inputStyle }) {
  const [suggestions, setSuggestions] = useState([]);
  const [show, setShow] = useState(false);
  const debounceRef = useRef(null);

  const search = useCallback(async (q) => {
    if (!q || q.trim().length < 3) { setSuggestions([]); setShow(false); return; }
    try {
      const res = await fetch(`/api/address/search?q=${encodeURIComponent(q.trim())}`);
      const data = await res.json();
      setSuggestions(data.results || []);
      setShow((data.results || []).length > 0);
    } catch { setSuggestions([]); }
  }, []);

  const handleChange = (e) => {
    const val = e.target.value;
    onChange(val);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => search(val), 400);
  };

  return (
    <div style={{ position: 'relative' }}>
      <input
        style={inputStyle}
        value={value}
        onChange={handleChange}
        onFocus={() => { if (suggestions.length > 0) setShow(true); }}
        onBlur={() => setTimeout(() => setShow(false), 200)}
        placeholder={placeholder}
      />
      {show && suggestions.length > 0 && (
        <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: 'white', borderRadius: '10px', boxShadow: '0 4px 12px rgba(0,0,0,0.12)', border: '1px solid #e2e8f0', zIndex: 50, maxHeight: '240px', overflow: 'auto', marginTop: '4px' }}>
          {suggestions.map((s, i) => (
            <div key={i} onClick={() => { onChange(s.address); onSelect?.({ lat: s.lat, lng: s.lng }); setShow(false); }}
              style={{ padding: '10px 14px', cursor: 'pointer', borderBottom: i < suggestions.length - 1 ? '1px solid #f1f5f9' : 'none', fontSize: '13px', color: '#1e293b' }}
              onMouseEnter={e => e.target.style.background = '#f8fafc'}
              onMouseLeave={e => e.target.style.background = 'white'}>
              <div style={{ fontWeight: '500' }}>{s.address}</div>
              {(s.building || s.postal) && <div style={{ fontSize: '11px', color: '#94a3b8', marginTop: '2px' }}>{[s.building, s.postal ? `S(${s.postal})` : ''].filter(Boolean).join(' · ')}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function calculateFirstRun(form) {
  if (form.schedule_mode === 'once') {
    return new Date(form.schedule_date).toISOString();
  }
  const now = new Date();
  const [hours, minutes] = (form.recurrence_time || '09:00').split(':').map(Number);

  if (form.recurrence === 'monthly') {
    const dayOfMonth = parseInt(form.recurrence_day) || 1;
    let next = new Date(now.getFullYear(), now.getMonth(), dayOfMonth, hours, minutes, 0, 0);
    if (next <= now) next.setMonth(next.getMonth() + 1);
    return next.toISOString();
  }

  const targetDay = parseInt(form.recurrence_day) || 1;
  let next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  const currentDay = next.getDay();
  let daysUntil = (targetDay - currentDay + 7) % 7;
  if (daysUntil === 0 && next <= now) daysUntil = 7;
  next.setDate(next.getDate() + daysUntil);
  return next.toISOString();
}

export default function NewJob() {
  const { user, loading } = useAuth();
  const router = useRouter();
  const toast = useToast();
  const m = useMobile();
  const { config } = useLocale();
  const [jobType, setJobType] = useState('spot');
  const [step, setStep] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(null);
  const [successType, setSuccessType] = useState('job');
  const [isEvSelected, setIsEvSelected] = useState(false);
  const [deliveryMode, setDeliveryMode] = useState('express');
  const [saveModeWindow, setSaveModeWindow] = useState(null);
  const [balanceModal, setBalanceModal] = useState(null); // { available, required, shortfall }
  const [draftRestored, setDraftRestored] = useState(false); // banner after restoring an unfinished job
  const draftLoadedRef = useRef(false);
  const DRAFT_KEY = 'tcg_job_draft_v1';
  const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
  const [pickupCoords, setPickupCoords] = useState(null);
  const [deliveryCoords, setDeliveryCoords] = useState(null);
  const [serviceZones, setServiceZones] = useState([]);
  const [zoneWarning, setZoneWarning] = useState(null); // { type: 'restricted' | 'surcharge', message, surcharge? }
  const [errors, setErrors] = useState({});
  const [voucherCode, setVoucherCode] = useState('');
  const [voucherResult, setVoucherResult] = useState(null); // { valid, coupon: { id, code, type, value, max_discount }, discount }
  const [voucherLoading, setVoucherLoading] = useState(false);
  const [voucherError, setVoucherError] = useState('');
  // Cross-border (Malaysia) destination — Phase 1, 30 Sep 2026: quote-only, verified drivers, customs by TCG's agent
  const [destination, setDestination] = useState('SG'); // 'SG' | 'MY'
  const [xb, setXb] = useState({ city: 'johor_bahru', city_other: '', postcode: '', consignee_company: '', goods_description: '', declared_value_sgd: '', packages: '', hs_code: '', customs_agent: 'tcg', customs_agent_name: '' });
  const crossBorder = destination === 'MY';
  const setXbField = (k, v) => { setXb(prev => ({ ...prev, [k]: v })); setErrors(prev => { const n = { ...prev }; delete n[`xb_${k}`]; return n; }); };
  const [form, setForm] = useState({
    driver_pool: 'open', driver_code: '', pickup_address: '', pickup_blk: '', pickup_unit: '', pickup_no_unit: false, pickup_contact_first: '', pickup_contact_last: '', pickup_phone: '', pickup_instructions: '',
    delivery_address: '', delivery_blk: '', delivery_unit: '', delivery_no_unit: false, delivery_contact_first: '', delivery_contact_last: '', delivery_phone: '', delivery_instructions: '',
    item_description: '', item_category: 'general',
    weight_range: '', dim_l: '', dim_w: '', dim_h: '',
    urgency: 'standard', budget_min: '', budget_max: '', vehicle_required: 'any', special_requirements: '',
    basic_equipment: [], special_equipment: [], special_equipment_comment: '', manpower_count: 1, manpower_auto: true,
    pickup_by: '', pickup_asap: true, deliver_by: '',
    size_tier: '',
    addons: {},
    schedule_mode: 'now',
    schedule_date: '',
    recurrence: 'weekly',
    recurrence_day: '1',
    recurrence_time: '09:00',
    recurrence_end: '',
  });

  // ── Draft persistence: never lose a half-written job (e.g. when sent to top up the wallet) ──
  const saveDraft = useCallback(() => {
    try {
      const hasContent = form.pickup_address.trim() || form.delivery_address.trim() || form.item_description.trim();
      if (!hasContent) return;
      localStorage.setItem(DRAFT_KEY, JSON.stringify({
        savedAt: Date.now(), userId: user?.id || null,
        form, jobType, step, deliveryMode, isEvSelected, pickupCoords, deliveryCoords, voucherCode, destination, xb,
      }));
    } catch {}
  }, [form, jobType, step, deliveryMode, isEvSelected, pickupCoords, deliveryCoords, voucherCode, destination, xb, user?.id]);

  const clearDraft = useCallback(() => { try { localStorage.removeItem(DRAFT_KEY); } catch {} }, []);

  // Restore once the user is known
  useEffect(() => {
    if (!user || draftLoadedRef.current) return;
    draftLoadedRef.current = true;
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (!d || !d.form || (Date.now() - (d.savedAt || 0)) > DRAFT_TTL_MS || (d.userId && d.userId !== user.id)) { localStorage.removeItem(DRAFT_KEY); return; }
      setForm(prev => ({ ...prev, ...d.form }));
      if (d.jobType) setJobType(d.jobType);
      if (d.deliveryMode) setDeliveryMode(d.deliveryMode);
      if (typeof d.isEvSelected === 'boolean') setIsEvSelected(d.isEvSelected);
      if (d.pickupCoords) setPickupCoords(d.pickupCoords);
      if (d.deliveryCoords) setDeliveryCoords(d.deliveryCoords);
      if (d.voucherCode) setVoucherCode(d.voucherCode);
      if (d.destination === 'MY') setDestination('MY');
      if (d.xb && typeof d.xb === 'object') setXb(prev => ({ ...prev, ...d.xb }));
      const resume = new URLSearchParams(window.location.search).get('resume') === '1';
      if (resume) { setStep(4); toast.success('Wallet topped up — review and tap Post Job'); }
      else if (d.step) setStep(d.step);
      setDraftRestored(true);
    } catch {}
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  // Autosave (debounced) while the user is typing
  useEffect(() => {
    if (!draftLoadedRef.current || success) return;
    const t = setTimeout(saveDraft, 600);
    return () => clearTimeout(t);
  }, [saveDraft, success]);

  // Unit numbers are required (2 Oct 2026); "no unit" must be ticked explicitly.
  const pickupUnitValue = form.pickup_no_unit ? NO_UNIT_LABEL : form.pickup_unit;
  const deliveryUnitValue = form.delivery_no_unit ? NO_UNIT_LABEL : form.delivery_unit;
  // Contract customers (rate card + monthly invoice) get a shortcut to the multi-drop order page
  const [contractCard, setContractCard] = useState(null);
  useEffect(() => {
    if (!user || user.role !== 'client') return;
    fetch('/api/jobs/trip').then(r => r.json()).then(r => setContractCard(r.data || null)).catch(() => {});
  }, [user]);

  // Who delivers (2 Oct 2026): any on-call driver, TCG Express fleet, or one driver by code
  const [driverLookup, setDriverLookup] = useState({ status: 'idle' }); // idle | checking | ok | error
  useEffect(() => {
    if (form.driver_pool !== 'direct') return;
    const code = (form.driver_code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 4) { setDriverLookup({ status: 'idle' }); return; }
    setDriverLookup({ status: 'checking' });
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/drivers/lookup?code=${encodeURIComponent(code)}`);
        const r = await res.json().catch(() => ({}));
        setDriverLookup(res.ok ? { status: 'ok', ...r.data } : { status: 'error', error: r.error || 'Driver not found' });
      } catch { setDriverLookup({ status: 'error', error: 'Could not check the code' }); }
    }, 450);
    return () => clearTimeout(t);
  }, [form.driver_pool, form.driver_code]);

  const unitErrors = () => {
    const e = {};
    if (!form.pickup_no_unit && !form.pickup_unit.trim()) e.pickup_unit = 'Pickup unit no. is required (e.g. #05-01) — or tick "No unit"';
    if (!crossBorder && !form.delivery_no_unit && !form.delivery_unit.trim()) e.delivery_unit = 'Delivery unit no. is required (e.g. #05-01) — or tick "No unit"';
    return e;
  };

  useEffect(() => {
    if (!loading && !user) router.push('/login');
    if (!loading && user && user.role !== 'client') router.push('/');
  }, [user, loading]);

  // Fetch active service zones on mount
  useEffect(() => {
    fetch('/api/geo-zones')
      .then(res => res.json())
      .then(result => { if (result.data) setServiceZones(result.data); })
      .catch(() => {});
  }, []);

  // Check geo-fencing when coordinates change
  useEffect(() => {
    if (serviceZones.length === 0) { setZoneWarning(null); return; }
    // Check pickup
    if (pickupCoords) {
      if (isInRestrictedZone(pickupCoords.lat, pickupCoords.lng, serviceZones)) {
        setZoneWarning({ type: 'restricted', message: 'Pickup address is in a restricted zone. Delivery not available in this area.' });
        return;
      }
    }
    // Check delivery
    if (deliveryCoords) {
      if (isInRestrictedZone(deliveryCoords.lat, deliveryCoords.lng, serviceZones)) {
        setZoneWarning({ type: 'restricted', message: 'Delivery address is in a restricted zone. Delivery not available in this area.' });
        return;
      }
    }
    // Check surcharge zones
    const pickupZones = pickupCoords ? findMatchingZones(pickupCoords.lat, pickupCoords.lng, serviceZones).filter(z => z.zone_type === 'surcharge') : [];
    const deliveryZones = deliveryCoords ? findMatchingZones(deliveryCoords.lat, deliveryCoords.lng, serviceZones).filter(z => z.zone_type === 'surcharge') : [];
    const allSurchargeZones = [...pickupZones, ...deliveryZones];
    // Deduplicate by id
    const unique = allSurchargeZones.filter((z, i, arr) => arr.findIndex(x => x.id === z.id) === i);
    if (unique.length > 0) {
      const names = unique.map(z => z.name).join(', ');
      setZoneWarning({ type: 'surcharge', message: `Zone surcharge applies: ${names}`, zones: unique });
    } else {
      setZoneWarning(null);
    }
  }, [pickupCoords, deliveryCoords, serviceZones]);

  const set = (k, v) => { setForm(prev => ({ ...prev, [k]: v })); setErrors(prev => { const n = { ...prev }; delete n[k]; return n; }); };
  const setAddon = (key, qty) => setForm(prev => {
    const next = { ...prev.addons };
    if (qty > 0) next[key] = qty; else delete next[key];
    return { ...prev, addons: next };
  });

  // Weight range logic
  const weightRange = useMemo(() => WEIGHT_RANGES.find(r => r.key === form.weight_range), [form.weight_range]);
  const midWeight = weightRange?.midWeight || 0;
  const weightSizeTier = weightRange?.sizeTier || null;

  // Volume logic
  const volumeSizeTier = useMemo(() => getSizeTierFromVolume(form.dim_l, form.dim_w, form.dim_h), [form.dim_l, form.dim_w, form.dim_h]);
  const volumeCm3 = (parseFloat(form.dim_l) || 0) * (parseFloat(form.dim_w) || 0) * (parseFloat(form.dim_h) || 0);

  // Use higher of weight vs volume tier
  const autoSizeTier = useMemo(() => getHigherSizeTier(weightSizeTier, volumeSizeTier), [weightSizeTier, volumeSizeTier]);
  const effectiveSize = form.size_tier || autoSizeTier || '';

  // Auto vehicle mode from weight + dimensions
  const autoVehicleMode = useMemo(
    () => autoSelectCustomerVehicle(midWeight, form.dim_l, form.dim_w, form.dim_h),
    [midWeight, form.dim_l, form.dim_w, form.dim_h]
  );
  const effectiveVehicleMode = form.vehicle_required !== 'any' ? form.vehicle_required : autoVehicleMode;
  // Fixed price (first driver to accept gets it) unless the job needs a driver's quote (27 Sep 2026)
  const quoteMode = isQuoteJob({
    vehicle_required: effectiveVehicleMode,
    equipment_needed: [...(form.basic_equipment || []), ...(form.special_equipment || [])],
    budget_min: 1,
    cross_border: crossBorder,
  });

  // Switching destination: Malaysia addresses aren't geocoded (OneMap is Singapore-only) and take no voucher
  useEffect(() => {
    if (crossBorder) {
      setDeliveryCoords(null);
      setVoucherResult(null); setVoucherCode(''); setVoucherError('');
      setDeliveryMode('express'); setSaveModeWindow(null); setIsEvSelected(false);
      if (form.vehicle_required === 'motorcycle') set('vehicle_required', 'any');
    }
  }, [crossBorder]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset manual vehicle selection if it's now below auto-selected (upgrade only)
  useEffect(() => {
    if (form.vehicle_required !== 'any' && autoVehicleMode && autoVehicleMode !== 'special') {
      const autoIdx = getVehicleModeIndex(autoVehicleMode);
      const manualIdx = getVehicleModeIndex(form.vehicle_required);
      if (manualIdx >= 0 && manualIdx < autoIdx) {
        set('vehicle_required', 'any');
      }
    }
  }, [autoVehicleMode]);

  // Auto-manpower
  useEffect(() => {
    if (form.manpower_auto && midWeight > 0) {
      const auto = getAutoManpower(midWeight);
      const next = { ...form, manpower_count: auto };
      if (auto > 1) next.addons = { ...form.addons, extra_manpower: auto - 1 };
      else { const a = { ...form.addons }; delete a.extra_manpower; next.addons = a; }
      setForm(prev => ({ ...prev, manpower_count: auto, addons: next.addons }));
    }
  }, [midWeight, form.manpower_auto]);

  // EV CO2 estimates (using 15km average Singapore delivery distance)
  const estimatedDistanceKm = 15;
  const evCo2Saved = useMemo(
    () => isEvSelected ? calculateCO2Saved(effectiveVehicleMode, estimatedDistanceKm) : 0,
    [isEvSelected, effectiveVehicleMode]
  );
  const evGreenPoints = useMemo(() => calculateGreenPoints(evCo2Saved), [evCo2Saved]);

  // SaveMode discount
  const activeSaveModeDiscount = useMemo(() => {
    if (deliveryMode !== 'save_mode' || !saveModeWindow) return 0;
    const w = SAVE_MODE_WINDOWS.find(sw => sw.hours === saveModeWindow);
    return w ? w.discount : 0;
  }, [deliveryMode, saveModeWindow]);

  // Zone surcharge calculation
  const computedZoneSurcharge = useMemo(() => {
    if (!zoneWarning || zoneWarning.type !== 'surcharge' || !zoneWarning.zones) return 0;
    // Use effective vehicle base fare for rate calculation
    const vm = VEHICLE_MODES.find(v => v.key === effectiveVehicleMode);
    const base = vm && vm.key !== 'special' ? vm.baseFare : (SIZE_TIERS.find(t => t.key === effectiveSize)?.baseFare || 0);
    return calculateZoneSurcharge(base, zoneWarning.zones);
  }, [zoneWarning, effectiveVehicleMode, effectiveSize]);

  // Real-time fare calculation
  const fare = useMemo(
    () => calculateFare({ sizeTier: effectiveSize, vehicleMode: effectiveVehicleMode, urgency: form.urgency, addons: form.addons, basicEquipment: form.basic_equipment, isEvSelected, saveModeDiscount: activeSaveModeDiscount, zoneSurcharge: computedZoneSurcharge }),
    [effectiveSize, effectiveVehicleMode, form.urgency, form.addons, form.basic_equipment, isEvSelected, activeSaveModeDiscount, computedZoneSurcharge]
  );

  // Styles
  const input = { width: '100%', padding: '12px 16px', borderRadius: '10px', fontSize: '14px', background: '#f8fafc', border: '1px solid #e2e8f0', color: '#1e293b', outline: 'none', fontFamily: "'Inter', sans-serif", boxSizing: 'border-box' };
  const inputErr = (field) => ({ ...input, border: errors[field] ? '1.5px solid #ef4444' : '1px solid #e2e8f0' });
  const label = { fontSize: '13px', fontWeight: '600', color: '#374151', display: 'block', marginBottom: '6px' };
  const card = { background: 'white', borderRadius: '14px', padding: m ? '20px' : '28px', boxShadow: '0 1px 3px rgba(0,0,0,0.04)', border: '1px solid #f1f5f9', marginBottom: '20px' };
  const btnPrimary = { padding: '13px 32px', borderRadius: '10px', border: 'none', background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)', color: 'white', fontSize: '15px', fontWeight: '600', cursor: 'pointer', fontFamily: "'Inter', sans-serif" };
  const btnBack = { padding: '13px 24px', borderRadius: '10px', border: '1px solid #e2e8f0', background: 'white', color: '#64748b', fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: "'Inter', sans-serif" };
  const errText = (field) => errors[field] ? { fontSize: '11px', color: '#ef4444', marginTop: '4px' } : { display: 'none' };
  const req = { color: '#ef4444', marginLeft: '2px' };

  const handleSubmit = async () => {
    const errs = {};
    if (!form.pickup_address.trim()) errs.pickup_address = 'Pickup address is required';
    if (!form.delivery_address.trim()) errs.delivery_address = 'Delivery address is required';
    Object.assign(errs, unitErrors());
    if (form.driver_pool === 'direct' && !(form.driver_code || '').trim()) errs.driver_code = 'Enter the driver code, or choose another option';
    if (form.driver_pool === 'direct' && driverLookup.status === 'error') errs.driver_code = driverLookup.error;
    if (!form.item_description.trim()) errs.item_description = 'Item description is required';
    if (crossBorder) {
      if (xb.city === 'other' && !xb.city_other.trim()) errs.xb_city_other = 'City or town is required';
      if (!xb.consignee_company.trim()) errs.xb_consignee_company = 'Consignee company is required for customs';
      if (!xb.goods_description.trim()) errs.xb_goods_description = 'Goods description is required for customs';
      if (!(parseFloat(xb.declared_value_sgd) >= 0) || xb.declared_value_sgd === '') errs.xb_declared_value_sgd = 'Declared value is required for customs';
      if (xb.customs_agent === 'own' && !xb.customs_agent_name.trim()) errs.xb_customs_agent_name = 'Name your customs agent';
    }
    if (Object.keys(errs).length > 0) { setErrors(errs); toast.error(Object.values(errs)[0] || 'Please fill in all required fields'); if (Object.keys(errs).some(k => k.startsWith('xb_') || k.endsWith('_unit') || k.endsWith('_address'))) setStep(1); return; }
    if (!crossBorder && zoneWarning?.type === 'restricted') { toast.error(zoneWarning.message); return; }

    // Validate pickup time is at least MIN_PICKUP_LEAD_MIN (60) minutes from now (1 Oct 2026)
    if (!form.pickup_asap && form.pickup_by && pickupTooSoon(form.pickup_by)) {
      setErrors(prev => ({ ...prev, pickup_by: minPickupMessage() }));
      toast.error(minPickupMessage());
      return;
    }

    // Check wallet balance before creating job (cross-border: nothing is charged until you accept a quote)
    const minBudget = crossBorder ? 0 : (parseFloat(form.budget_min) || fare?.total || 0);
    if (minBudget > 0) {
      try {
        const { data: wallet } = await supabase.from('wallets').select('balance').eq('user_id', user.id).single();
        const balance = parseFloat(wallet?.balance) || 0;
        if (balance < minBudget) {
          const shortfall = Math.ceil((minBudget - balance) * 100) / 100;
          setBalanceModal({ available: balance.toFixed(2), required: minBudget.toFixed(2), shortfall: shortfall.toFixed(2) });
          return;
        }
      } catch {}
    }

    // Build fare info for special_requirements
    const fareInfo = {};
    if (effectiveSize) fareInfo.size_tier = effectiveSize;
    if (Object.keys(form.addons).length > 0) fareInfo.addons = form.addons;
    if (fare) fareInfo.estimated_fare = fare.total;

    if (form.special_equipment_comment) fareInfo.special_equipment_comment = form.special_equipment_comment;
    let specialReqs = form.special_requirements;
    if (Object.keys(fareInfo).length > 0) {
      specialReqs = JSON.stringify({
        ...(form.special_requirements ? { notes: form.special_requirements } : {}),
        ...fareInfo,
      });
    }

    const budgetMin = parseFloat(form.budget_min) || fare?.budgetMin || fare?.total || null;
    const budgetMax = parseFloat(form.budget_max) || fare?.budgetMax || fare?.total || null;
    const allEquipment = [...form.basic_equipment, ...form.special_equipment];
    const dimensions = (form.dim_l && form.dim_w && form.dim_h) ? `${form.dim_l}x${form.dim_w}x${form.dim_h}cm` : null;

    // Build common job fields
    const buildJobInsert = (overrides = {}) => {
      const base = {
        client_id: user.id,
        pickup_address: composeAddress(form.pickup_address, form.pickup_blk, pickupUnitValue), pickup_contact: (form.pickup_contact_first.trim() + ' ' + form.pickup_contact_last.trim()).trim(), pickup_phone: form.pickup_phone, pickup_instructions: form.pickup_instructions,
        delivery_address: composeAddress(form.delivery_address, form.delivery_blk, deliveryUnitValue), delivery_contact: (form.delivery_contact_first.trim() + ' ' + form.delivery_contact_last.trim()).trim(), delivery_phone: form.delivery_phone, delivery_instructions: form.delivery_instructions,
        pickup_unit: pickupUnitValue, delivery_unit: crossBorder ? undefined : deliveryUnitValue,
        driver_pool: form.driver_pool, driver_code: form.driver_pool === 'direct' ? (form.driver_code || '').trim() : undefined,
        item_description: form.item_description, item_category: form.item_category,
        item_weight: midWeight || null, item_dimensions: dimensions,
        urgency: form.urgency, budget_min: budgetMin, budget_max: budgetMax,
        vehicle_required: effectiveVehicleMode || 'any', special_requirements: specialReqs || null,
        equipment_needed: allEquipment, manpower_count: form.manpower_count,
        pickup_by: form.pickup_asap ? defaultPickupDate().toISOString() : (form.pickup_by ? new Date(form.pickup_by).toISOString() : null),
        deliver_by: form.deliver_by ? new Date(form.deliver_by).toISOString() : null,
        status: 'open',
        job_type: jobType,
        delivery_mode: deliveryMode,
      };
      if (pickupCoords) { base.pickup_lat = parseFloat(pickupCoords.lat); base.pickup_lng = parseFloat(pickupCoords.lng); }
      if (deliveryCoords) { base.delivery_lat = parseFloat(deliveryCoords.lat); base.delivery_lng = parseFloat(deliveryCoords.lng); }
      if (computedZoneSurcharge > 0) base.zone_surcharge = computedZoneSurcharge;
      if (deliveryMode === 'save_mode' && saveModeWindow) {
        const deadline = new Date();
        deadline.setHours(deadline.getHours() + saveModeWindow);
        base.save_mode_window = saveModeWindow;
        base.save_mode_deadline = deadline.toISOString();
      }
      if (isEvSelected) {
        base.is_ev_selected = true;
        base.co2_saved_kg = evCo2Saved || null;
        base.green_points_earned = evGreenPoints || null;
      }
      if (voucherResult && !crossBorder) {
        base.coupon_id = voucherResult.coupon.id;
        base.coupon_discount = parseFloat(voucherResult.discount);
      }
      if (crossBorder) {
        // Malaysia run: no formula fare, no voucher, no SG geocode; drivers quote the whole run
        base.cross_border = true;
        base.destination_country = 'MY';
        base.cross_border_details = {
          city: xb.city, city_other: xb.city === 'other' ? xb.city_other.trim() : null, postcode: xb.postcode.trim() || null,
          consignee_company: xb.consignee_company.trim(), goods_description: xb.goods_description.trim(),
          declared_value_sgd: parseFloat(xb.declared_value_sgd) || 0, packages: parseInt(xb.packages) || null, hs_code: xb.hs_code.trim() || null,
          customs_agent: xb.customs_agent, customs_agent_name: xb.customs_agent === 'own' ? xb.customs_agent_name.trim() : null,
        };
        base.delivery_address = [form.delivery_address.trim(), xb.postcode.trim(), MY_CITIES.find(c => c.key === xb.city)?.key === 'other' ? xb.city_other.trim() : MY_CITIES.find(c => c.key === xb.city)?.label, 'Malaysia'].filter(Boolean).join(', ');
        base.budget_min = null;
        base.budget_max = parseFloat(form.budget_max) > 0 ? parseFloat(form.budget_max) : null;
        base.special_requirements = form.special_requirements || null;
        base.delivery_mode = 'express';
        if (base.vehicle_required === 'motorcycle') base.vehicle_required = 'car'; // no motorcycles across the Causeway
        delete base.delivery_lat; delete base.delivery_lng; delete base.zone_surcharge;
        delete base.save_mode_window; delete base.save_mode_deadline;
        delete base.is_ev_selected; delete base.co2_saved_kg; delete base.green_points_earned;
      }
      return { ...base, ...overrides };
    };

    // Helper: create job via API (triggers push + in-app notifications)
    const createJobViaAPI = async (overrides = {}) => {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildJobInsert(overrides)),
      });
      const result = await res.json();
      if (!res.ok) {
        if (result.available != null) {
          const shortfall = Math.ceil((parseFloat(result.required) - parseFloat(result.available)) * 100) / 100;
          setBalanceModal({ available: result.available, required: result.required, shortfall: shortfall.toFixed(2) });
        } else {
          toast.error(result.error || 'Failed to create job');
        }
        return null;
      }
      return result.data;
    };

    if (form.schedule_mode === 'now') {
      // Immediate job
      setSubmitting(true);
      const job = await createJobViaAPI();
      setSubmitting(false);
      if (!job) return;
      setSuccessType('job');
      setSuccess(job);
      clearDraft();
    } else if (form.schedule_mode === 'once') {
      // One-time scheduled job
      if (!form.schedule_date) {
        toast.error('Please select a date and time for the scheduled delivery');
        return;
      }
      setSubmitting(true);
      const scheduledTime = new Date(form.schedule_date).toISOString();
      const job = await createJobViaAPI({ job_type: 'scheduled', pickup_by: scheduledTime });
      setSubmitting(false);
      if (!job) return;
      setSuccessType('job');
      setSuccess(job);
      clearDraft();
    } else {
      // Recurring — create schedule AND first job
      setSubmitting(true);
      try {
        const firstRunAt = calculateFirstRun(form);
        const scheduleBody = {
          schedule_type: form.recurrence,
          next_run_at: firstRunAt,
          pickup_address: composeAddress(form.pickup_address, form.pickup_blk, pickupUnitValue), pickup_contact: (form.pickup_contact_first.trim() + ' ' + form.pickup_contact_last.trim()).trim(), pickup_phone: form.pickup_phone, pickup_instructions: form.pickup_instructions,
          delivery_address: composeAddress(form.delivery_address, form.delivery_blk, deliveryUnitValue), delivery_contact: (form.delivery_contact_first.trim() + ' ' + form.delivery_contact_last.trim()).trim(), delivery_phone: form.delivery_phone, delivery_instructions: form.delivery_instructions,
          item_description: form.item_description, item_category: form.item_category,
          item_weight: midWeight || null, item_dimensions: dimensions,
          urgency: form.urgency, budget_min: budgetMin, budget_max: budgetMax,
          vehicle_required: effectiveVehicleMode || 'any', special_requirements: specialReqs || form.special_requirements,
          equipment_needed: allEquipment, manpower_count: form.manpower_count,
          run_time: form.recurrence_time,
          ends_at: form.recurrence_end || null,
        };
        if (form.recurrence === 'monthly') scheduleBody.day_of_month = parseInt(form.recurrence_day);
        else scheduleBody.day_of_week = parseInt(form.recurrence_day);

        // Create schedule record
        const res = await fetch('/api/schedules', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(scheduleBody) });
        const result = await res.json();
        if (!res.ok) { toast.error(result.error || 'Failed to create schedule'); setSubmitting(false); return; }

        // Also create the first job so drivers can see it immediately
        const firstJob = await createJobViaAPI({
          job_type: 'recurring',
          pickup_by: firstRunAt,
          schedule_id: result.data?.id || null,
        });

        setSubmitting(false);
        if (!firstJob) {
          // Schedule created but first job failed — still show success
          toast.info('Schedule created! First job will be posted at the scheduled time.');
          setSuccessType('schedule');
          setSuccess(result.data);
          clearDraft();
        } else {
          toast.success('Recurring schedule created with first job posted!');
          setSuccessType('job');
          setSuccess(firstJob);
          clearDraft();
        }
      } catch {
        setSubmitting(false);
        toast.error('Failed to create schedule');
      }
    }
  };

  const resetForm = () => {
    setSuccess(null);
    setSuccessType('job');
    setStep(1);
    setIsEvSelected(false);
    setDeliveryMode('express');
    setSaveModeWindow(null);
    setJobType('spot');
    setPickupCoords(null);
    setDeliveryCoords(null);
    setZoneWarning(null);
    setVoucherCode('');
    setVoucherResult(null);
    setVoucherError('');
    setDestination('SG');
    setXb({ city: 'johor_bahru', city_other: '', postcode: '', consignee_company: '', goods_description: '', declared_value_sgd: '', packages: '', hs_code: '', customs_agent: 'tcg', customs_agent_name: '' });
    setForm({
      driver_pool: 'open', driver_code: '', pickup_address: '', pickup_blk: '', pickup_unit: '', pickup_no_unit: false, pickup_contact_first: '', pickup_contact_last: '', pickup_phone: '', pickup_instructions: '',
      delivery_address: '', delivery_blk: '', delivery_unit: '', delivery_no_unit: false, delivery_contact_first: '', delivery_contact_last: '', delivery_phone: '', delivery_instructions: '',
      item_description: '', item_category: 'general',
      weight_range: '', dim_l: '', dim_w: '', dim_h: '',
      urgency: 'standard', budget_min: '', budget_max: '', vehicle_required: 'any', special_requirements: '',
      basic_equipment: [], special_equipment: [], special_equipment_comment: '', manpower_count: 1, manpower_auto: true,
      pickup_by: '', pickup_asap: true, deliver_by: '',
      size_tier: '', addons: {},
      schedule_mode: 'now', schedule_date: '', recurrence: 'weekly', recurrence_day: '1', recurrence_time: '09:00', recurrence_end: '',
    });
  };

  if (loading || !user) return null;

  if (success) {
    const isSchedule = successType === 'schedule';
    return (
      <div style={{ display: 'flex', minHeight: '100vh', background: '#f8fafc' }}>
        <Sidebar active="New Delivery" />
        <div style={{ flex: 1, padding: m ? '20px 16px' : '30px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ ...card, maxWidth: '480px', textAlign: 'center', padding: '40px' }}>
            <div style={{ fontSize: '48px', marginBottom: '16px' }}>{isSchedule ? '📅' : '🎉'}</div>
            <h2 style={{ fontSize: '22px', fontWeight: '700', color: '#1e293b', marginBottom: '8px' }}>{isSchedule ? 'Schedule Created!' : 'Job Posted!'}</h2>
            {!isSchedule && <p style={{ color: '#64748b', fontSize: '14px', marginBottom: '6px' }}>Job #{success.job_number}</p>}
            <p style={{ color: '#64748b', fontSize: '14px', marginBottom: '24px' }}>
              {isSchedule ? 'Your delivery schedule has been set up.' : "Drivers will start bidding shortly."}
            </p>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <a href={isSchedule ? '/client/schedules' : '/client/jobs'} style={{ padding: '12px 24px', borderRadius: '10px', background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)', color: 'white', textDecoration: 'none', fontWeight: '600', fontSize: '14px' }}>
                {isSchedule ? 'View Schedules' : 'View My Jobs'}
              </a>
              <a href="/client/jobs/new" onClick={(e) => { e.preventDefault(); resetForm(); }} style={{ padding: '12px 24px', borderRadius: '10px', border: '1px solid #e2e8f0', background: 'white', color: '#374151', textDecoration: 'none', fontWeight: '600', fontSize: '14px' }}>Post Another</a>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const steps = ['Pickup & Delivery', 'Item & Fare', 'Preferences', 'Schedule'];
  const submitLabel = form.schedule_mode === 'now' ? 'Post Job' : form.schedule_mode === 'once' ? 'Schedule Job' : 'Create Schedule';
  const submitIcon = form.schedule_mode === 'now' ? '✅' : '📅';

  // ── Fare Breakdown Component ──
  const FareBreakdown = () => {
    if (!fare) return (
      <div style={{ ...card, border: '2px dashed #e2e8f0', textAlign: 'center', padding: '20px' }}>
        <p style={{ color: '#94a3b8', fontSize: '14px' }}>Select a size tier to see fare estimate</p>
      </div>
    );
    return (
      <div style={{ ...card, border: '2px solid #3b82f6', background: '#fafcff' }}>
        <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#3b82f6', marginBottom: '14px' }}>💰 Fare Estimate</h3>
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
          <span style={{ color: '#64748b' }}>Base fare ({VEHICLE_MODES.find(v => v.key === effectiveVehicleMode)?.label || SIZE_TIERS.find(t => t.key === effectiveSize)?.label || '-'})</span>
          <span style={{ fontWeight: '600', color: '#1e293b' }}>${fare.baseFare.toFixed(2)}</span>
        </div>
        {fare.multiplier > 1 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#64748b' }}>Urgency ({URGENCY_MULTIPLIERS[form.urgency]?.label}) x{fare.multiplier}</span>
            <span style={{ fontWeight: '600', color: '#1e293b' }}>${fare.baseWithUrgency.toFixed(2)}</span>
          </div>
        )}
        {fare.addonLines.map(a => (
          <div key={a.key} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#64748b' }}>{a.label}{a.unit ? ` (${a.qty} ${a.unit}${a.qty > 1 ? 's' : ''})` : ''}</span>
            <span style={{ fontWeight: '600', color: a.cost > 0 ? '#1e293b' : '#16a34a' }}>{a.cost > 0 ? `+$${a.cost.toFixed(2)}` : 'Free'}</span>
          </div>
        ))}
        {fare.evDiscount > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#16a34a', fontWeight: '500' }}>⚡ EV Discount (8%)</span>
            <span style={{ fontWeight: '600', color: '#16a34a' }}>-${fare.evDiscount.toFixed(2)}</span>
          </div>
        )}
        {fare.saveModeDiscount > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#8b5cf6', fontWeight: '500' }}>SaveMode ({saveModeWindow}hr window)</span>
            <span style={{ fontWeight: '600', color: '#8b5cf6' }}>-${fare.saveModeDiscount.toFixed(2)}</span>
          </div>
        )}
        {fare.zoneSurcharge > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#f59e0b', fontWeight: '500' }}>Zone Surcharge</span>
            <span style={{ fontWeight: '600', color: '#f59e0b' }}>+${fare.zoneSurcharge.toFixed(2)}</span>
          </div>
        )}
        {voucherResult && parseFloat(voucherResult.discount) > 0 && (
          <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', fontSize: '14px' }}>
            <span style={{ color: '#d946ef', fontWeight: '500' }}>🎟️ Voucher ({voucherResult.coupon.code})</span>
            <span style={{ fontWeight: '600', color: '#d946ef' }}>-${parseFloat(voucherResult.discount).toFixed(2)}</span>
          </div>
        )}
        <div style={{ height: '1px', background: '#3b82f6', opacity: 0.2, margin: '10px 0' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0' }}>
          <span style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b' }}>{quoteMode ? 'Estimated Total' : 'Fixed Price'}</span>
          <span style={{ fontSize: '22px', fontWeight: '700', color: '#3b82f6' }}>
            ${voucherResult ? (Math.max(fare.total - parseFloat(voucherResult.discount), 0)).toFixed(2) : fare.total.toFixed(2)}
          </span>
        </div>
        <div style={{ background: '#eff6ff', borderRadius: '8px', padding: '10px', marginTop: '8px', textAlign: 'center' }}>
          <span style={{ fontSize: '12px', fontWeight: '600', color: '#3b82f6' }}>
            {quoteMode
              ? 'Drivers will send quotes based on this estimate — you choose one.'
              : 'Fixed price. The first available driver takes your job — charged from your wallet when they accept.'}
          </span>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: '#f8fafc' }}>
      <Sidebar active="New Delivery" />
      <div style={{ flex: 1, padding: m ? '20px 16px' : '30px', maxWidth: '720px' }}>
        <h1 style={{ fontSize: '24px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>➕ New Delivery Job</h1>
        {contractCard && (
          <div onClick={() => router.push('/client/jobs/contract')} style={{ cursor: 'pointer', marginBottom: '16px', padding: '12px 14px', borderRadius: '12px', background: '#ecfdf5', border: '1px solid #a7f3d0', fontSize: '13px', color: '#065f46' }}>
            <strong>Contract rate available:</strong> {contractCard.pricing_model === 'carton_bands' ? `${contractCard.company_name || 'Company'} carton rates, multi-drop with Excel upload` : `S$${Number(contractCard.first_drop_sgd).toFixed(2)} first drop, S$${Number(contractCard.next_drop_sgd).toFixed(2)} each additional`} — {contractCard.period || 'monthly'} invoice. <span style={{ textDecoration: 'underline' }}>Post a contract order →</span>
          </div>
        )}
        {draftRestored && !success && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '10px 14px', borderRadius: '10px', background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af', fontSize: '13px', marginBottom: '14px' }}>
            <span>We restored your unfinished job.</span>
            <button onClick={() => { clearDraft(); setDraftRestored(false); resetForm(); }} style={{ border: 'none', background: 'none', color: '#1d4ed8', fontWeight: '600', cursor: 'pointer', fontFamily: "'Inter', sans-serif", fontSize: '13px' }}>Start over</button>
          </div>
        )}

        {/* Job Type Tabs */}
        <div style={{ display: 'flex', gap: '4px', marginBottom: '20px', background: '#f1f5f9', borderRadius: '12px', padding: '4px' }}>
          {[
            { key: 'spot', label: 'Spot Delivery', icon: '🚚' },
            { key: 'regular', label: 'Scheduled', icon: '📅' },
            { key: 'rfq', label: 'RFQ', icon: '📋' },
          ].map(tab => (
            <div key={tab.key} onClick={() => {
              if (tab.key === 'rfq') { router.push('/client/rfq'); return; }
              setJobType(tab.key);
              if (tab.key === 'regular') { setStep(1); }
            }} style={{
              flex: 1, padding: '10px 8px', borderRadius: '10px', textAlign: 'center', cursor: 'pointer',
              background: jobType === tab.key ? 'white' : 'transparent',
              boxShadow: jobType === tab.key ? '0 1px 3px rgba(0,0,0,0.08)' : 'none',
            }}>
              <span style={{ fontSize: '16px' }}>{tab.icon}</span>
              <div style={{ fontSize: '12px', fontWeight: '600', color: jobType === tab.key ? '#1e293b' : '#64748b', marginTop: '2px' }}>{tab.label}</div>
            </div>
          ))}
        </div>

        {/* Steps indicator */}
        <div style={{ display: 'flex', gap: '8px', marginBottom: '25px' }}>
          {steps.map((s, i) => (
            <div key={i} style={{ flex: 1, textAlign: 'center' }}>
              <div style={{ height: '4px', borderRadius: '2px', background: step > i ? '#3b82f6' : '#e2e8f0', marginBottom: '6px' }} />
              <span style={{ fontSize: '12px', fontWeight: '600', color: step > i ? '#3b82f6' : '#94a3b8' }}>{s}</span>
            </div>
          ))}
        </div>

        {/* ── Step 1: Addresses ── */}
        {step === 1 && (
          <div>
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>📍 Pickup Location</h3>
              <div style={{ marginBottom: '14px' }}><label style={label}>Pickup Address<span style={req}>*</span></label><AddressAutocomplete inputStyle={inputErr('pickup_address')} value={form.pickup_address} onChange={v => set('pickup_address', v)} onSelect={c => setPickupCoords(c)} placeholder="Search address or postal code" /><div style={errText('pickup_address')}>{errors.pickup_address}</div></div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                <div><label style={label}>Blk/Block No.</label><input style={input} value={form.pickup_blk} onChange={e => set('pickup_blk', e.target.value)} placeholder="e.g. Blk 123" /></div>
                <div><label style={label}>Unit No.<span style={req}>*</span></label><input style={{ ...inputErr('pickup_unit'), ...(form.pickup_no_unit ? { opacity: 0.5 } : {}) }} disabled={form.pickup_no_unit} value={form.pickup_no_unit ? '' : form.pickup_unit} onChange={e => { set('pickup_unit', e.target.value); setErrors(p => { const { pickup_unit, ...r } = p; return r; }); }} placeholder="e.g. #05-01 or Shop 12" />
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#64748b', marginTop: '6px', cursor: 'pointer' }}><input type="checkbox" checked={!!form.pickup_no_unit} onChange={e => { set('pickup_no_unit', e.target.checked); setErrors(p => { const { pickup_unit, ...r } = p; return r; }); }} />No unit (landed / whole building)</label>
                  <div style={errText('pickup_unit')}>{errors.pickup_unit}</div></div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '14px' }}>
                <div><label style={label}>First Name</label><input style={input} value={form.pickup_contact_first} onChange={e => set('pickup_contact_first', e.target.value)} placeholder="First name" /></div>
                <div><label style={label}>Last Name</label><input style={input} value={form.pickup_contact_last} onChange={e => set('pickup_contact_last', e.target.value)} placeholder="Last name" /></div>
                <div><label style={label}>Phone</label><input style={input} value={form.pickup_phone} onChange={e => set('pickup_phone', e.target.value)} placeholder={`${config.phonePrefix} xxxx xxxx`} /></div>
              </div>
              <div style={{ marginTop: '14px' }}><label style={label}>Instructions</label><textarea style={{ ...input, height: '60px', resize: 'vertical' }} value={form.pickup_instructions} onChange={e => set('pickup_instructions', e.target.value)} placeholder="Loading dock, gate code, etc." /></div>
            </div>
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>📦 Delivery Location</h3>
              {/* Destination: Singapore (fixed price) or Malaysia (cross-border, quotes) */}
              <div style={{ display: 'flex', gap: '8px', marginBottom: '14px' }}>
                {[{ key: 'SG', label: '🇸🇬 Singapore' }, { key: 'MY', label: '🇲🇾 Malaysia (JB / KL)' }].map(o => (
                  <button key={o.key} type="button" onClick={() => setDestination(o.key)} style={{
                    flex: 1, padding: '10px 12px', borderRadius: '10px', cursor: 'pointer', fontFamily: "'Inter', sans-serif", fontSize: '13px', fontWeight: '700',
                    border: destination === o.key ? '2px solid #3b82f6' : '2px solid #e2e8f0', background: destination === o.key ? '#eff6ff' : 'white', color: destination === o.key ? '#1d4ed8' : '#64748b',
                  }}>{o.label}</button>
                ))}
              </div>
              {crossBorder && (
                <div style={{ padding: '12px 14px', borderRadius: '10px', background: '#fefce8', border: '1px solid #fde68a', fontSize: '12px', color: '#854d0e', marginBottom: '14px', lineHeight: 1.5 }}>
                  <strong>Cross-border delivery (pilot).</strong> Verified cross-border drivers quote the full run (fuel, tolls, road charge, levy) and you pick a quote — nothing is charged until you accept one. TCG's declaring agent files the Singapore export permit and the Malaysian K1; agent and customs fees (plus any Malaysian duty/SST) are invoiced separately. Give at least 24 hours' notice.
                </div>
              )}
              {crossBorder ? (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                    <div><label style={label}>City<span style={req}>*</span></label>
                      <select style={input} value={xb.city} onChange={e => setXbField('city', e.target.value)}>
                        {MY_CITIES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                      </select>
                    </div>
                    {xb.city === 'other' ? (
                      <div><label style={label}>City / town<span style={req}>*</span></label><input style={inputErr('xb_city_other')} value={xb.city_other} onChange={e => setXbField('city_other', e.target.value)} placeholder="e.g. Senai, Johor" /><div style={errText('xb_city_other')}>{errors.xb_city_other}</div></div>
                    ) : (
                      <div><label style={label}>Postcode</label><input style={input} value={xb.postcode} onChange={e => setXbField('postcode', e.target.value)} placeholder="e.g. 80000" maxLength={10} /></div>
                    )}
                  </div>
                  {xb.city === 'other' && (
                    <div style={{ marginBottom: '14px' }}><label style={label}>Postcode</label><input style={input} value={xb.postcode} onChange={e => setXbField('postcode', e.target.value)} placeholder="e.g. 81400" maxLength={10} /></div>
                  )}
                  <div style={{ marginBottom: '14px' }}><label style={label}>Delivery Address<span style={req}>*</span></label><input style={inputErr('delivery_address')} value={form.delivery_address} onChange={e => set('delivery_address', e.target.value)} placeholder="Street address, building, unit (Malaysia)" /><div style={errText('delivery_address')}>{errors.delivery_address}</div></div>
                  <div style={{ marginBottom: '14px' }}><label style={label}>Consignee company<span style={req}>*</span></label><input style={inputErr('xb_consignee_company')} value={xb.consignee_company} onChange={e => setXbField('consignee_company', e.target.value)} placeholder="Company receiving the goods (for customs)" /><div style={errText('xb_consignee_company')}>{errors.xb_consignee_company}</div></div>
                </>
              ) : (
                <>
                  <div style={{ marginBottom: '14px' }}><label style={label}>Delivery Address<span style={req}>*</span></label><AddressAutocomplete inputStyle={inputErr('delivery_address')} value={form.delivery_address} onChange={v => set('delivery_address', v)} onSelect={c => setDeliveryCoords(c)} placeholder="Search address or postal code" /><div style={errText('delivery_address')}>{errors.delivery_address}</div></div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                    <div><label style={label}>Blk/Block No.</label><input style={input} value={form.delivery_blk} onChange={e => set('delivery_blk', e.target.value)} placeholder="e.g. Blk 123" /></div>
                    <div><label style={label}>Unit No.<span style={req}>*</span></label><input style={{ ...inputErr('delivery_unit'), ...(form.delivery_no_unit ? { opacity: 0.5 } : {}) }} disabled={form.delivery_no_unit} value={form.delivery_no_unit ? '' : form.delivery_unit} onChange={e => { set('delivery_unit', e.target.value); setErrors(p => { const { delivery_unit, ...r } = p; return r; }); }} placeholder="e.g. #05-01 or Shop 12" />
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: '#64748b', marginTop: '6px', cursor: 'pointer' }}><input type="checkbox" checked={!!form.delivery_no_unit} onChange={e => { set('delivery_no_unit', e.target.checked); setErrors(p => { const { delivery_unit, ...r } = p; return r; }); }} />No unit (landed / whole building)</label>
                      <div style={errText('delivery_unit')}>{errors.delivery_unit}</div></div>
                  </div>
                </>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '14px' }}>
                <div><label style={label}>First Name</label><input style={input} value={form.delivery_contact_first} onChange={e => set('delivery_contact_first', e.target.value)} placeholder="First name" /></div>
                <div><label style={label}>Last Name</label><input style={input} value={form.delivery_contact_last} onChange={e => set('delivery_contact_last', e.target.value)} placeholder="Last name" /></div>
                <div><label style={label}>Phone</label><input style={input} value={form.delivery_phone} onChange={e => set('delivery_phone', e.target.value)} placeholder={`${config.phonePrefix} xxxx xxxx`} /></div>
              </div>
              <div style={{ marginTop: '14px' }}><label style={label}>Instructions</label><textarea style={{ ...input, height: '60px', resize: 'vertical' }} value={form.delivery_instructions} onChange={e => set('delivery_instructions', e.target.value)} placeholder="Leave at reception, call on arrival, etc." /></div>
            </div>
            {crossBorder && (
              <div style={card}>
                <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '6px' }}>🛂 Customs declaration</h3>
                <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '14px' }}>Needed for the Singapore export permit and the Malaysian import declaration (K1). The driver never files these.</p>
                <div style={{ marginBottom: '14px' }}><label style={label}>Goods description<span style={req}>*</span></label><textarea style={{ ...inputErr('xb_goods_description'), height: '60px', resize: 'vertical' }} value={xb.goods_description} onChange={e => setXbField('goods_description', e.target.value)} placeholder="e.g. 12 × Dell OptiPlex desktops, refurbished, in original cartons" /><div style={errText('xb_goods_description')}>{errors.xb_goods_description}</div></div>
                <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr 1fr' : '1fr 1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                  <div><label style={label}>Declared value (S$)<span style={req}>*</span></label><input type="number" min="0" step="0.01" style={inputErr('xb_declared_value_sgd')} value={xb.declared_value_sgd} onChange={e => setXbField('declared_value_sgd', e.target.value)} placeholder="e.g. 4800" /><div style={errText('xb_declared_value_sgd')}>{errors.xb_declared_value_sgd}</div></div>
                  <div><label style={label}>Packages / pallets</label><input type="number" min="1" style={input} value={xb.packages} onChange={e => setXbField('packages', e.target.value)} placeholder="e.g. 12" /></div>
                  <div><label style={label}>HS code (optional)</label><input style={input} value={xb.hs_code} onChange={e => setXbField('hs_code', e.target.value)} placeholder="e.g. 8471.41" maxLength={20} /></div>
                </div>
                <div style={{ marginBottom: xb.customs_agent === 'own' ? '14px' : 0 }}>
                  <label style={label}>Customs paperwork</label>
                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {CUSTOMS_AGENT_OPTIONS.map(o => (
                      <button key={o.key} type="button" onClick={() => setXbField('customs_agent', o.key)} style={{
                        padding: '9px 14px', borderRadius: '10px', cursor: 'pointer', fontFamily: "'Inter', sans-serif", fontSize: '13px', fontWeight: '600',
                        border: xb.customs_agent === o.key ? '2px solid #3b82f6' : '2px solid #e2e8f0', background: xb.customs_agent === o.key ? '#eff6ff' : 'white', color: xb.customs_agent === o.key ? '#1d4ed8' : '#64748b',
                      }}>{o.label}</button>
                    ))}
                  </div>
                </div>
                {xb.customs_agent === 'own' && (
                  <div><label style={label}>Your customs agent<span style={req}>*</span></label><input style={inputErr('xb_customs_agent_name')} value={xb.customs_agent_name} onChange={e => setXbField('customs_agent_name', e.target.value)} placeholder="Agent / forwarder company name" /><div style={errText('xb_customs_agent_name')}>{errors.xb_customs_agent_name}</div></div>
                )}
              </div>
            )}
            {zoneWarning && !crossBorder && (
              <div style={{ padding: '14px', borderRadius: '10px', background: zoneWarning.type === 'restricted' ? '#fef2f2' : '#fffbeb', border: `1px solid ${zoneWarning.type === 'restricted' ? '#fecaca' : '#fde68a'}`, marginBottom: '16px', display: 'flex', alignItems: 'flex-start', gap: '10px' }}>
                <span style={{ fontSize: '18px' }}>{zoneWarning.type === 'restricted' ? '🚫' : '⚠️'}</span>
                <div>
                  <div style={{ fontSize: '13px', fontWeight: '700', color: zoneWarning.type === 'restricted' ? '#dc2626' : '#92400e' }}>{zoneWarning.type === 'restricted' ? 'Restricted Zone' : 'Zone Surcharge'}</div>
                  <div style={{ fontSize: '12px', color: zoneWarning.type === 'restricted' ? '#991b1b' : '#78350f', marginTop: '2px' }}>{zoneWarning.message}</div>
                </div>
              </div>
            )}
            <button onClick={() => {
              const e = {};
              if (!form.pickup_address.trim()) e.pickup_address = 'Pickup address is required';
              if (!form.delivery_address.trim()) e.delivery_address = 'Delivery address is required';
              Object.assign(e, unitErrors());
              if (crossBorder) {
                if (xb.city === 'other' && !xb.city_other.trim()) e.xb_city_other = 'City or town is required';
                if (!xb.consignee_company.trim()) e.xb_consignee_company = 'Consignee company is required for customs';
                if (!xb.goods_description.trim()) e.xb_goods_description = 'Goods description is required for customs';
                if (xb.declared_value_sgd === '' || !(parseFloat(xb.declared_value_sgd) >= 0)) e.xb_declared_value_sgd = 'Declared value is required for customs';
                if (xb.customs_agent === 'own' && !xb.customs_agent_name.trim()) e.xb_customs_agent_name = 'Name your customs agent';
              }
              if (Object.keys(e).length > 0) { setErrors(e); toast.error(Object.values(e)[0] || 'Please fill in required addresses'); return; }
              if (crossBorder || zoneWarning?.type !== 'restricted') setStep(2);
            }} disabled={!crossBorder && zoneWarning?.type === 'restricted'} style={{ ...btnPrimary, opacity: !crossBorder && zoneWarning?.type === 'restricted' ? 0.5 : 1 }}>Next →</button>
          </div>
        )}

        {/* ── Step 2: Item Details & Fare ── */}
        {step === 2 && (
          <div>
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>📋 Item Details</h3>
              <div style={{ marginBottom: '14px' }}><label style={label}>Description<span style={req}>*</span></label><input style={inputErr('item_description')} value={form.item_description} onChange={e => set('item_description', e.target.value)} placeholder={['electronics', 'rack_server', 'white_glove', 'project', 'installation'].includes(form.item_category) ? 'e.g., Dell PowerEdge R740 Server, 25kg, fragile' : 'What are you sending?'} /><div style={errText('item_description')}>{errors.item_description}</div></div>
              <div style={{ marginBottom: '14px' }}>
                <label style={label}>Category</label>
                <select style={input} value={form.item_category} onChange={e => set('item_category', e.target.value)}>
                  <optgroup label="Standard">
                    {JOB_CATEGORIES.filter(c => c.group === 'standard').map(c => (
                      <option key={c.key} value={c.key}>{c.icon} {c.label}</option>
                    ))}
                  </optgroup>
                  <optgroup label="Premium">
                    {JOB_CATEGORIES.filter(c => c.group === 'premium').map(c => (
                      <option key={c.key} value={c.key}>{c.icon} {c.label}</option>
                    ))}
                  </optgroup>
                </select>
              </div>
            </div>

            {/* Weight Range Dropdown */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '14px' }}>⚖️ Weight Range</h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {WEIGHT_RANGES.map(range => {
                  const active = form.weight_range === range.key;
                  return (
                    <div key={range.key} onClick={() => { set('weight_range', active ? '' : range.key); set('manpower_auto', true); }} style={{
                      padding: '10px 18px', borderRadius: '10px', cursor: 'pointer', fontSize: '14px', fontWeight: '600',
                      border: active ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                      background: active ? '#eff6ff' : 'white',
                      color: active ? '#3b82f6' : '#1e293b',
                    }}>{range.label}</div>
                  );
                })}
              </div>
            </div>

            {/* Dimensions */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '6px' }}>📐 Dimensions (cm)</h3>
              <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '12px' }}>Pick a preset or enter L x W x H manually</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginBottom: '14px' }}>
                {DIMENSION_PRESETS.map(p => {
                  const active = form.dim_l === String(p.l) && form.dim_w === String(p.w) && form.dim_h === String(p.h);
                  return (
                    <div key={p.key} onClick={() => { set('dim_l', String(p.l)); set('dim_w', String(p.w)); set('dim_h', String(p.h)); if (p.weightKey && !form.weight_range) set('weight_range', p.weightKey); }} style={{
                      padding: '8px 12px', borderRadius: '8px', cursor: 'pointer', fontSize: '12px', fontWeight: '600',
                      border: active ? '2px solid #3b82f6' : '1px solid #e2e8f0',
                      background: active ? '#eff6ff' : 'white',
                      color: active ? '#3b82f6' : '#64748b',
                      display: 'flex', alignItems: 'center', gap: '4px',
                    }}>
                      <span>{p.icon}</span> {p.label}
                    </div>
                  );
                })}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr auto 1fr', gap: '8px', alignItems: 'center' }}>
                <input type="number" style={{ ...input, textAlign: 'center' }} value={form.dim_l} onChange={e => set('dim_l', e.target.value)} placeholder="L" />
                <span style={{ color: '#94a3b8', fontWeight: '700' }}>x</span>
                <input type="number" style={{ ...input, textAlign: 'center' }} value={form.dim_w} onChange={e => set('dim_w', e.target.value)} placeholder="W" />
                <span style={{ color: '#94a3b8', fontWeight: '700' }}>x</span>
                <input type="number" style={{ ...input, textAlign: 'center' }} value={form.dim_h} onChange={e => set('dim_h', e.target.value)} placeholder="H" />
              </div>
              {volumeCm3 > 0 && (
                <p style={{ fontSize: '13px', color: '#3b82f6', fontWeight: '500', marginTop: '8px' }}>
                  Volume: {(volumeCm3 / 1000).toFixed(1)}L {volumeSizeTier ? `→ ${SIZE_TIERS.find(s => s.key === volumeSizeTier)?.label}` : ''}
                </p>
              )}
            </div>

            {/* Auto Size Tier */}
            {autoSizeTier && (
              <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '12px 16px', marginBottom: '20px', textAlign: 'center' }}>
                <span style={{ fontSize: '14px', fontWeight: '600', color: '#16a34a' }}>
                  Auto size: {SIZE_TIERS.find(s => s.key === autoSizeTier)?.icon} {SIZE_TIERS.find(s => s.key === autoSizeTier)?.label}
                  {weightSizeTier && volumeSizeTier && weightSizeTier !== volumeSizeTier ? ' (higher of weight/volume)' : ''}
                </span>
              </div>
            )}

            {/* Vehicle Mode */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '6px' }}>🚛 Vehicle Type {autoVehicleMode ? '(Auto-selected)' : ''}</h3>
              {autoVehicleMode && autoVehicleMode !== 'special' && (
                <p style={{ fontSize: '13px', color: '#3b82f6', fontWeight: '500', marginBottom: '10px' }}>
                  Auto: {VEHICLE_MODES.find(v => v.key === autoVehicleMode)?.icon} {VEHICLE_MODES.find(v => v.key === autoVehicleMode)?.label} (based on weight & dimensions)
                </p>
              )}
              {autoVehicleMode === 'special' && (
                <p style={{ fontSize: '13px', color: '#f59e0b', fontWeight: '600', marginBottom: '10px' }}>
                  Exceeds standard vehicle capacity — custom quote required
                </p>
              )}
              {autoVehicleMode && autoVehicleMode !== 'special' && (
                <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '10px' }}>You can upgrade to a larger vehicle but not downgrade below the auto-selected size.</p>
              )}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {CUSTOMER_VEHICLE_MODES.filter(v => v.key !== 'special').map(mode => {
                  const autoIdx = getVehicleModeIndex(autoVehicleMode);
                  const modeIdx = getVehicleModeIndex(mode.key);
                  const isBelowAuto = autoVehicleMode && autoVehicleMode !== 'special' && modeIdx < autoIdx;
                  const isAuto = autoVehicleMode === mode.key && form.vehicle_required === 'any';
                  const isManual = form.vehicle_required === mode.key;
                  const active = isManual || isAuto;
                  return (
                    <div key={mode.key} onClick={() => { if (isBelowAuto) return; set('vehicle_required', form.vehicle_required === mode.key ? 'any' : mode.key); }} style={{
                      display: 'flex', alignItems: 'center', padding: '14px 16px', borderRadius: '10px',
                      cursor: isBelowAuto ? 'not-allowed' : 'pointer',
                      opacity: isBelowAuto ? 0.4 : 1,
                      border: active ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                      background: active ? '#eff6ff' : isBelowAuto ? '#f8fafc' : 'white',
                    }}>
                      <span style={{ fontSize: '22px', marginRight: '12px' }}>{mode.icon}</span>
                      <div style={{ flex: 1 }}>
                        <span style={{ fontSize: '14px', fontWeight: '600', color: active ? '#3b82f6' : '#1e293b' }}>{mode.label}</span>
                        <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: '8px' }}>{mode.maxWeight}kg · {mode.maxL}x{mode.maxW}x{mode.maxH}cm</span>
                      </div>
                      <span style={{ fontSize: '16px', fontWeight: '700', color: active ? '#3b82f6' : '#64748b' }}>${mode.baseFare}</span>
                      {isAuto && !isManual && <span style={{ fontSize: '10px', color: '#3b82f6', fontWeight: '600', marginLeft: '6px' }}>AUTO</span>}
                      {isBelowAuto && <span style={{ fontSize: '10px', color: '#ef4444', fontWeight: '600', marginLeft: '6px' }}>TOO SMALL</span>}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* EV Option (Singapore only) */}
            {!crossBorder && effectiveVehicleMode && effectiveVehicleMode !== 'special' && EV_EMISSION_FACTORS[effectiveVehicleMode] && (
              <div style={{ ...card, border: isEvSelected ? '2px solid #16a34a' : '2px solid #e2e8f0', background: isEvSelected ? '#f0fdf4' : 'white' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: isEvSelected ? '14px' : '0' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '22px' }}>⚡</span>
                    <div>
                      <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', margin: 0 }}>EV Delivery</h3>
                      <p style={{ fontSize: '12px', color: '#64748b', margin: '2px 0 0' }}>Request an electric vehicle for greener delivery</p>
                    </div>
                  </div>
                  <div onClick={() => setIsEvSelected(!isEvSelected)} style={{
                    width: '48px', height: '26px', borderRadius: '13px', cursor: 'pointer', position: 'relative', transition: 'background 0.2s',
                    background: isEvSelected ? '#16a34a' : '#cbd5e1',
                  }}>
                    <div style={{
                      width: '22px', height: '22px', borderRadius: '11px', background: 'white', position: 'absolute', top: '2px',
                      left: isEvSelected ? '24px' : '2px', transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                    }} />
                  </div>
                </div>
                {isEvSelected && (
                  <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                    <div style={{ flex: 1, minWidth: '120px', background: '#dcfce7', borderRadius: '10px', padding: '12px', textAlign: 'center' }}>
                      <div style={{ fontSize: '20px', fontWeight: '700', color: '#16a34a' }}>{evCo2Saved.toFixed(1)}kg</div>
                      <div style={{ fontSize: '11px', color: '#15803d', fontWeight: '600' }}>CO2 Saved</div>
                    </div>
                    <div style={{ flex: 1, minWidth: '120px', background: '#dcfce7', borderRadius: '10px', padding: '12px', textAlign: 'center' }}>
                      <div style={{ fontSize: '20px', fontWeight: '700', color: '#16a34a' }}>{evGreenPoints}</div>
                      <div style={{ fontSize: '11px', color: '#15803d', fontWeight: '600' }}>Green Points</div>
                    </div>
                    <div style={{ flex: 1, minWidth: '120px', background: '#dcfce7', borderRadius: '10px', padding: '12px', textAlign: 'center' }}>
                      <div style={{ fontSize: '20px', fontWeight: '700', color: '#16a34a' }}>8%</div>
                      <div style={{ fontSize: '11px', color: '#15803d', fontWeight: '600' }}>Fare Discount</div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Delivery Mode: Express vs SaveMode (Singapore only) */}
            {!crossBorder && (
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '6px' }}>🚀 Delivery Mode</h3>
              <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '14px' }}>SaveMode groups deliveries to save you money</p>
              <div style={{ display: 'flex', gap: '10px', marginBottom: deliveryMode === 'save_mode' ? '16px' : '0' }}>
                <div onClick={() => { setDeliveryMode('express'); setSaveModeWindow(null); }} style={{
                  flex: 1, padding: '16px', borderRadius: '12px', cursor: 'pointer', textAlign: 'center',
                  border: deliveryMode === 'express' ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                  background: deliveryMode === 'express' ? '#eff6ff' : 'white',
                }}>
                  <div style={{ fontSize: '22px', marginBottom: '4px' }}>⚡</div>
                  <div style={{ fontSize: '14px', fontWeight: '700', color: deliveryMode === 'express' ? '#3b82f6' : '#1e293b' }}>Express</div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>Direct delivery</div>
                </div>
                <div onClick={() => { setDeliveryMode('save_mode'); if (!saveModeWindow) setSaveModeWindow(4); }} style={{
                  flex: 1, padding: '16px', borderRadius: '12px', cursor: 'pointer', textAlign: 'center',
                  border: deliveryMode === 'save_mode' ? '2px solid #8b5cf6' : '2px solid #e2e8f0',
                  background: deliveryMode === 'save_mode' ? '#f5f3ff' : 'white',
                }}>
                  <div style={{ fontSize: '22px', marginBottom: '4px' }}>💜</div>
                  <div style={{ fontSize: '14px', fontWeight: '700', color: deliveryMode === 'save_mode' ? '#8b5cf6' : '#1e293b' }}>SaveMode</div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>Up to 30% off</div>
                </div>
              </div>
              {deliveryMode === 'save_mode' && (
                <div>
                  <label style={{ ...label, marginTop: '4px' }}>Delivery Window</label>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                    {SAVE_MODE_WINDOWS.map(w => {
                      const active = saveModeWindow === w.hours;
                      return (
                        <div key={w.hours} onClick={() => setSaveModeWindow(w.hours)} style={{
                          padding: '12px 6px', borderRadius: '10px', cursor: 'pointer', textAlign: 'center',
                          border: active ? '2px solid #8b5cf6' : '2px solid #e2e8f0',
                          background: active ? '#f5f3ff' : 'white',
                        }}>
                          <div style={{ fontSize: '15px', fontWeight: '700', color: active ? '#8b5cf6' : '#1e293b' }}>{w.label}</div>
                          <div style={{ fontSize: '13px', fontWeight: '700', color: '#8b5cf6', marginTop: '2px' }}>{w.desc}</div>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{ background: '#f5f3ff', border: '1px solid #ddd6fe', borderRadius: '10px', padding: '12px', marginTop: '12px', display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontSize: '18px' }}>🌱</span>
                    <div style={{ fontSize: '13px', color: '#6d28d9' }}>
                      <span style={{ fontWeight: '600' }}>+{SAVE_MODE_GREEN_POINTS} Green Points</span> for choosing consolidated delivery
                    </div>
                  </div>
                </div>
              )}
            </div>
            )}

            {/* Urgency */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '14px' }}>⚡ Urgency</h3>
              <div style={{ display: 'flex', gap: '10px' }}>
                {Object.entries(URGENCY_MULTIPLIERS).map(([key, u]) => {
                  const active = form.urgency === key;
                  return (
                    <div key={key} onClick={() => set('urgency', key)} style={{
                      flex: 1, padding: '14px', borderRadius: '10px', cursor: 'pointer', textAlign: 'center',
                      border: active ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                      background: active ? '#eff6ff' : 'white',
                    }}>
                      <div style={{ fontSize: '14px', fontWeight: '700', color: active ? '#3b82f6' : '#1e293b' }}>{u.label}</div>
                      <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{u.desc}</div>
                      <div style={{ fontSize: '16px', fontWeight: '700', color: active ? '#3b82f6' : '#94a3b8', marginTop: '6px' }}>x{u.multiplier.toFixed(1)}</div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Manpower */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '14px' }}>👷 Manpower</h3>
              {form.manpower_auto && midWeight > 0 && (
                <p style={{ fontSize: '13px', color: '#22c55e', fontWeight: '500', marginBottom: '10px' }}>
                  Auto-assigned: {form.manpower_count} worker{form.manpower_count > 1 ? 's' : ''} (based on {weightRange?.label} weight)
                </p>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <button type="button" onClick={() => { const n = Math.max(1, form.manpower_count - 1); set('manpower_count', n); set('manpower_auto', false); if (n > 1) setAddon('extra_manpower', n - 1); else setAddon('extra_manpower', 0); }} style={{ width: '36px', height: '36px', borderRadius: '8px', border: '1px solid #e2e8f0', background: 'white', fontSize: '18px', cursor: 'pointer', color: '#374151' }}>−</button>
                <span style={{ fontSize: '24px', fontWeight: '700', color: '#1e293b', minWidth: '40px', textAlign: 'center' }}>{form.manpower_count}</span>
                <button type="button" onClick={() => { const n = Math.min(20, form.manpower_count + 1); set('manpower_count', n); set('manpower_auto', false); if (n > 1) setAddon('extra_manpower', n - 1); else setAddon('extra_manpower', 0); }} style={{ width: '36px', height: '36px', borderRadius: '8px', border: '1px solid #e2e8f0', background: 'white', fontSize: '18px', cursor: 'pointer', color: '#374151' }}>+</button>
                <span style={{ fontSize: '13px', color: '#64748b' }}>worker{form.manpower_count > 1 ? 's' : ''}</span>
                {form.manpower_count > 1 && <span style={{ fontSize: '12px', color: '#3b82f6' }}>+${(form.manpower_count - 1) * 30}</span>}
              </div>
            </div>

            {/* Basic Service */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '14px' }}>🔧 Basic Service</h3>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {BASIC_EQUIPMENT.map(eq => {
                  const selected = form.basic_equipment.includes(eq.key);
                  return (
                    <div key={eq.key} onClick={() => {
                      const next = selected ? form.basic_equipment.filter(k => k !== eq.key) : [...form.basic_equipment, eq.key];
                      set('basic_equipment', next);
                    }} style={{
                      padding: '10px 16px', borderRadius: '10px', cursor: 'pointer', fontSize: '13px', fontWeight: '600',
                      border: selected ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                      background: selected ? '#eff6ff' : 'white',
                      color: selected ? '#3b82f6' : '#64748b',
                      display: 'flex', alignItems: 'center', gap: '6px',
                    }}>
                      <span>{eq.icon}</span> {eq.label} <span style={{ fontSize: '11px' }}>{eq.price > 0 ? `+$${eq.price}` : 'Free'}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Special Equipment (Admin quote) */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '6px' }}>🏗️ Special Equipment</h3>
              <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '12px' }}>Special equipment pricing will be confirmed by TCG team.</p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                {SPECIAL_EQUIPMENT.map(eq => {
                  const selected = form.special_equipment.includes(eq.key);
                  return (
                    <div key={eq.key} onClick={() => {
                      const next = selected ? form.special_equipment.filter(k => k !== eq.key) : [...form.special_equipment, eq.key];
                      set('special_equipment', next);
                    }} style={{
                      padding: '10px 16px', borderRadius: '10px', cursor: 'pointer', fontSize: '13px', fontWeight: '600',
                      border: selected ? '2px solid #f59e0b' : '2px solid #e2e8f0',
                      background: selected ? '#fef3c7' : 'white',
                      color: selected ? '#92400e' : '#64748b',
                      display: 'flex', alignItems: 'center', gap: '6px',
                    }}>
                      <span>{eq.icon}</span> {eq.label}
                    </div>
                  );
                })}
              </div>
              {form.special_equipment.includes('other_request') && (
                <div style={{ marginTop: '10px' }}>
                  <label style={label}>Describe your equipment needs</label>
                  <textarea style={{ ...input, height: '60px', resize: 'vertical' }} value={form.special_equipment_comment} onChange={e => set('special_equipment_comment', e.target.value)} placeholder="Describe the special equipment or service you need..." />
                </div>
              )}
              {form.special_equipment.length > 0 && (
                <div style={{ background: '#fef3c7', border: '1px solid #f59e0b', borderRadius: '8px', padding: '10px', marginTop: '10px', textAlign: 'center' }}>
                  <span style={{ fontSize: '13px', color: '#92400e', fontWeight: '500' }}>Special equipment pricing will be confirmed by TCG team.</span>
                </div>
              )}
            </div>

            {/* Other Add-ons (excluding extra_manpower which is handled by manpower section) */}
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '14px' }}>🛠️ Add-ons</h3>
              {ADDON_OPTIONS.filter(opt => opt.key !== 'extra_manpower').map(opt => {
                const qty = form.addons[opt.key] || 0;
                const active = qty > 0;
                return (
                  <div key={opt.key} style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '12px 16px', borderRadius: '10px', marginBottom: '8px',
                    border: active ? '2px solid #3b82f6' : '1px solid #e2e8f0',
                    background: active ? '#eff6ff' : 'white',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ fontSize: '20px' }}>{opt.icon}</span>
                      <div>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#1e293b' }}>{opt.label}</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>+${opt.price}/{opt.unit}</div>
                      </div>
                    </div>
                    {opt.hasQty ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <button type="button" onClick={() => setAddon(opt.key, Math.max(0, qty - 1))} style={{ width: '32px', height: '32px', borderRadius: '8px', border: '1px solid #e2e8f0', background: 'white', fontSize: '16px', cursor: 'pointer', color: '#374151' }}>−</button>
                        <span style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', minWidth: '20px', textAlign: 'center' }}>{qty}</span>
                        <button type="button" onClick={() => setAddon(opt.key, qty + 1)} style={{ width: '32px', height: '32px', borderRadius: '8px', border: '1px solid #e2e8f0', background: 'white', fontSize: '16px', cursor: 'pointer', color: '#374151' }}>+</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setAddon(opt.key, active ? 0 : 1)} style={{
                        padding: '8px 16px', borderRadius: '8px', border: 'none', fontSize: '13px', fontWeight: '600', cursor: 'pointer',
                        background: active ? '#3b82f6' : '#e2e8f0',
                        color: active ? 'white' : '#64748b',
                      }}>{active ? '✓ Added' : 'Add'}</button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Fare Breakdown */}
            <FareBreakdown />

            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setStep(1)} style={btnBack}>← Back</button>
              <button onClick={() => {
                const desc = form.item_description.trim();
                const equipCats = ['electronics', 'rack_server', 'white_glove', 'project', 'installation'];
                if (!desc) { setErrors({ item_description: 'Item description is required' }); toast.error('Please describe the item'); return; }
                if (equipCats.includes(form.item_category) && desc.length < 10) { setErrors({ item_description: 'Please provide equipment details (model, specs, weight)' }); toast.error('Equipment description needs more detail (model, specs)'); return; }
                setStep(3);
              }} style={btnPrimary}>Next →</button>
            </div>
          </div>
        )}

        {/* ── Step 3: Preferences & Budget ── */}
        {step === 3 && (
          <div>
            {crossBorder ? (
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '12px' }}>💲 Quotes from cross-border drivers</h3>
              <div style={{ background: '#fefce8', border: '1px solid #fde68a', borderRadius: '10px', padding: '12px 16px', fontSize: '13px', color: '#854d0e', marginBottom: '14px', lineHeight: 1.5 }}>
                Verified drivers (VEP RFID, Malaysia insurance cover, passport) quote one price for the whole run — fuel, tolls, road charge and levy included. You compare quotes and accept one; the amount is then held from your wallet. Customs agent fees, Malaysian duty and SST are invoiced separately. Typical pilot range: 1.7 m van to Johor Bahru S$120–200, 3 t lorry S$300–500; Kuala Lumpur roughly three times that.
              </div>
              <div style={{ maxWidth: '260px' }}><label style={label}>Max budget (S$, optional)</label><input type="number" min="0" style={input} value={form.budget_max} onChange={e => set('budget_max', e.target.value)} placeholder="e.g. 250" /><p style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>Drivers can't quote above this. Leave empty for open quotes.</p></div>
            </div>
            ) : (
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>💲 {quoteMode ? 'Quote range' : 'Price'}</h3>
              {fare && !quoteMode && (
                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '12px 16px', fontSize: '13px', color: '#065f46' }}>
                  <strong>Fixed price: ${(voucherResult ? Math.max(fare.total - parseFloat(voucherResult.discount), 0) : fare.total).toFixed(2)}</strong>
                  <div style={{ marginTop: '4px', color: '#047857' }}>No bidding — the first available driver takes the job. If nobody has taken it after 10 minutes you can add $3–$8 to find one faster.</div>
                </div>
              )}
              {fare && quoteMode && (
                <div style={{ background: '#eff6ff', borderRadius: '10px', padding: '12px 16px', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '13px', color: '#3b82f6', fontWeight: '600' }}>Estimated fare: ${fare.total.toFixed(2)}</span>
                  <span style={{ fontSize: '12px', color: '#64748b' }}>Recommended: ${fare.budgetMin} – ${fare.budgetMax}</span>
                </div>
              )}
              {(quoteMode || !fare) && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                <div><label style={label}>Budget Min ($)</label><input type="number" style={{ ...input, ...(fare && parseFloat(form.budget_min) > 0 && parseFloat(form.budget_min) < fare.budgetMin ? { borderColor: '#f59e0b', borderWidth: '2px' } : {}) }} value={form.budget_min} onChange={e => set('budget_min', e.target.value)} placeholder={fare ? String(fare.budgetMin) : '10'} /></div>
                <div><label style={label}>Budget Max ($)</label><input type="number" style={input} value={form.budget_max} onChange={e => set('budget_max', e.target.value)} placeholder={fare ? String(fare.budgetMax) : '50'} /></div>
              </div>
              )}
              {quoteMode && fare && parseFloat(form.budget_min) > 0 && parseFloat(form.budget_min) < fare.budgetMin && (
                <p style={{ fontSize: '12px', color: '#f59e0b', fontWeight: '500', margin: '0 0 10px' }}>⚠️ Below recommended minimum. Drivers may not accept.</p>
              )}
              {quoteMode && fare && !form.budget_min && !form.budget_max && (
                <button type="button" onClick={() => setForm(prev => ({ ...prev, budget_min: String(fare.budgetMin), budget_max: String(fare.budgetMax) }))} style={{ padding: '8px 20px', borderRadius: '8px', border: '1px solid #3b82f6', background: '#eff6ff', color: '#3b82f6', fontSize: '13px', fontWeight: '600', cursor: 'pointer', fontFamily: "'Inter', sans-serif" }}>
                  Use recommended: ${fare.budgetMin} – ${fare.budgetMax}
                </button>
              )}
            </div>
            )}

            {/* Voucher Code (Singapore jobs only) */}
            {!crossBorder && (
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '12px' }}>🎟️ Have a voucher code?</h3>
              {voucherResult ? (
                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: '10px', padding: '14px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <div>
                    <span style={{ fontSize: '14px', fontWeight: '700', color: '#16a34a' }}>
                      {voucherResult.coupon.code} applied!{' '}
                      {voucherResult.coupon.type === 'fixed_price'
                        ? `Flat S$${voucherResult.coupon.value}`
                        : voucherResult.coupon.type === 'percentage'
                        ? `${voucherResult.coupon.value}% off`
                        : `$${voucherResult.coupon.value} off`}
                    </span>
                    <span style={{ fontSize: '13px', color: '#16a34a', marginLeft: '6px' }}>
                      (save ${parseFloat(voucherResult.discount).toFixed(2)})
                    </span>
                  </div>
                  <button onClick={() => { setVoucherResult(null); setVoucherCode(''); setVoucherError(''); }} style={{ background: 'none', border: 'none', color: '#ef4444', fontSize: '18px', cursor: 'pointer', padding: '0 4px', fontWeight: '700' }}>✕</button>
                </div>
              ) : (
                <div>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <input
                      style={{ ...input, flex: 1, marginBottom: 0, textTransform: 'uppercase' }}
                      value={voucherCode}
                      onChange={e => { setVoucherCode(e.target.value.toUpperCase()); setVoucherError(''); }}
                      placeholder="Enter voucher code"
                      onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
                    />
                    <button
                      onClick={async () => {
                        if (!voucherCode.trim()) return;
                        setVoucherLoading(true); setVoucherError('');
                        try {
                          const orderAmt = parseFloat(form.budget_min) || fare?.total || 0;
                          const res = await fetch('/api/coupons/validate', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ code: voucherCode.trim(), orderAmount: orderAmt, driver_pool: form.driver_pool, weight: midWeight || null, dimensions: (form.dim_l && form.dim_w && form.dim_h) ? `${form.dim_l}x${form.dim_w}x${form.dim_h}cm` : null }),
                          });
                          const data = await res.json();
                          if (res.ok && data.valid) { setVoucherResult(data); setVoucherError(''); }
                          else setVoucherError((data.error || 'Invalid voucher code') + (data.code === 'profile_incomplete' ? ' |settings' : ''));
                        } catch { setVoucherError('Failed to validate voucher'); }
                        setVoucherLoading(false);
                      }}
                      disabled={voucherLoading || !voucherCode.trim()}
                      style={{ padding: '10px 20px', borderRadius: '8px', border: 'none', background: voucherLoading ? '#94a3b8' : '#3b82f6', color: 'white', fontSize: '13px', fontWeight: '600', cursor: voucherLoading ? 'default' : 'pointer', fontFamily: "'Inter', sans-serif", whiteSpace: 'nowrap' }}
                    >
                      {voucherLoading ? '...' : 'Apply'}
                    </button>
                  </div>
                  {voucherError && (
                    <p style={{ fontSize: '12px', color: '#ef4444', fontWeight: '500', marginTop: '8px', marginBottom: 0 }}>
                      {voucherError.replace(' |settings', '')}
                      {voucherError.endsWith('|settings') && <> <a href="/client/settings" style={{ color: '#1d4ed8', fontWeight: '600' }}>Open Settings →</a></>}
                    </p>
                  )}
                </div>
              )}
            </div>
            )}

            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>⚙️ Other Preferences</h3>
              <div style={{ marginBottom: '14px' }}>
                <label style={label}>Vehicle Type</label>
                <div style={{ ...input, background: '#eff6ff', border: '1px solid #93c5fd', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>{VEHICLE_MODES.find(v => v.key === effectiveVehicleMode)?.icon || '🚛'}</span>
                  <span style={{ fontWeight: '600', color: '#1e293b' }}>
                    {effectiveVehicleMode === 'special' ? 'Custom quote required'
                      : VEHICLE_MODES.find(v => v.key === effectiveVehicleMode)?.label || effectiveVehicleMode || 'Any'}
                  </span>
                  {autoVehicleMode === effectiveVehicleMode && form.vehicle_required === 'any' && (
                    <span style={{ fontSize: '11px', color: '#3b82f6', fontWeight: '600' }}>(auto)</span>
                  )}
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '14px' }}>
                <div>
                  <label style={label}>Pickup By</label>
                  {/* 12 Oct 2026: Post Now — pickup ASAP, no date picking needed */}
                  <div style={{ display: 'flex', gap: '6px', marginBottom: '6px' }}>
                    {[{ k: true, t: '⚡ Now (ASAP)' }, { k: false, t: '🕒 Pick a time' }].map(o => (
                      <button key={String(o.k)} type="button" onClick={() => { set('pickup_asap', o.k); setErrors(prev => { const { pickup_by, ...rest } = prev; return rest; }); }} style={{
                        flex: 1, padding: '8px 10px', borderRadius: '8px', cursor: 'pointer', fontFamily: "'Inter', sans-serif", fontSize: '13px', fontWeight: '700',
                        border: form.pickup_asap === o.k ? '2px solid #3b82f6' : '2px solid #e2e8f0', background: form.pickup_asap === o.k ? '#eff6ff' : 'white', color: form.pickup_asap === o.k ? '#1d4ed8' : '#475569',
                      }}>{o.t}</button>
                    ))}
                  </div>
                  {form.pickup_asap
                    ? <div style={{ ...input, background: '#f0fdf4', border: '1px solid #86efac', color: '#166534', fontWeight: '600' }}>Pickup ASAP — posted the moment you submit</div>
                    : <input type="datetime-local" style={inputErr('pickup_by')} value={form.pickup_by} onChange={e => { set('pickup_by', e.target.value); setErrors(prev => { const { pickup_by, ...rest } = prev; return rest; }); }} min={toLocalDatetime(defaultPickupDate().getTime())} />}
                  <div style={errText('pickup_by')}>{errors.pickup_by}</div>
                </div>
                <div><label style={label}>Deliver By</label><div style={{ height: '38px' }} /><input type="datetime-local" style={input} value={form.deliver_by} onChange={e => set('deliver_by', e.target.value)} min={(!form.pickup_asap && form.pickup_by) || toLocalDatetime(defaultPickupDate().getTime())} /></div>
              </div>
              <p style={{ fontSize: '12px', color: '#475569', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '8px 10px', marginTop: '-4px', marginBottom: '14px' }}>{PICKUP_LEAD_NOTE}</p>
              {/* Who delivers — 2 Oct 2026 */}
              <div style={{ marginBottom: '14px' }}>
                <label style={label}>Who should deliver?</label>
                <div style={{ display: 'grid', gridTemplateColumns: m ? '1fr' : '1fr 1fr 1fr', gap: '8px' }}>
                  {[
                    { key: 'open', title: 'Any available driver', sub: 'On-call drivers near you — fastest' },
                    { key: 'tcg', title: 'TCG Express fleet', sub: 'Our own vetted fleet drivers only' },
                    { key: 'direct', title: 'Specific driver', sub: 'Enter your driver\'s code' },
                  ].map(o => (
                    <button key={o.key} type="button" onClick={() => { set('driver_pool', o.key); setErrors(p => { const { driver_code, ...r } = p; return r; }); }} style={{
                      textAlign: 'left', padding: '10px 12px', borderRadius: '10px', cursor: 'pointer', fontFamily: "'Inter', sans-serif",
                      border: form.driver_pool === o.key ? '2px solid #3b82f6' : '2px solid #e2e8f0', background: form.driver_pool === o.key ? '#eff6ff' : 'white',
                    }}>
                      <div style={{ fontSize: '13px', fontWeight: '700', color: form.driver_pool === o.key ? '#1d4ed8' : '#1e293b' }}>{o.title}</div>
                      <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{o.sub}</div>
                    </button>
                  ))}
                </div>
                {form.driver_pool === 'direct' && (
                  <div style={{ marginTop: '10px', maxWidth: '320px' }}>
                    <input style={{ ...inputErr('driver_code'), textTransform: 'uppercase', letterSpacing: '0.12em', fontWeight: '700' }} value={form.driver_code} onChange={e => { set('driver_code', e.target.value); setErrors(p => { const { driver_code, ...r } = p; return r; }); }} placeholder="Driver code, e.g. K7M3Q" maxLength={8} />
                    <div style={{ fontSize: '12px', marginTop: '6px', color: driverLookup.status === 'ok' ? '#166534' : driverLookup.status === 'error' ? '#b91c1c' : '#64748b' }}>
                      {driverLookup.status === 'checking' && 'Checking…'}
                      {driverLookup.status === 'ok' && `✓ ${driverLookup.name}${driverLookup.vehicle ? ` · ${driverLookup.vehicle}` : ''} — only this driver will see the job`}
                      {driverLookup.status === 'error' && driverLookup.error}
                      {driverLookup.status === 'idle' && 'Your driver finds the code in Settings → My driver code.'}
                    </div>
                    <div style={errText('driver_code')}>{errors.driver_code}</div>
                  </div>
                )}
                {form.driver_pool !== 'open' && (
                  <p style={{ fontSize: '11px', color: '#64748b', marginTop: '6px' }}>If nobody from {form.driver_pool === 'tcg' ? 'the fleet' : 'your choice'} accepts in time, you can open the job to all drivers from the job page.</p>
                )}
              </div>
              {crossBorder && (
                <p style={{ fontSize: '12px', color: '#854d0e', background: '#fefce8', border: '1px solid #fde68a', borderRadius: '8px', padding: '8px 10px', marginBottom: '14px' }}>
                  🛂 Cross-border: set the pickup at least 24 hours ahead so the customs permits can be filed. Motorcycles can't be used — the smallest vehicle is a car.
                </p>
              )}
              <div><label style={label}>Special Requirements</label><textarea style={{ ...input, height: '60px', resize: 'vertical' }} value={form.special_requirements} onChange={e => set('special_requirements', e.target.value)} placeholder="Handling instructions, insurance needs, etc." /></div>
            </div>

            {/* Fare summary (Singapore formula fare; cross-border runs are quoted) */}
            {!crossBorder && <FareBreakdown />}

            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setStep(2)} style={btnBack}>← Back</button>
              <button onClick={() => setStep(4)} style={btnPrimary}>Next →</button>
            </div>
          </div>
        )}

        {/* ── Step 4: Schedule ── */}
        {step === 4 && (
          <div>
            <div style={card}>
              <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#1e293b', marginBottom: '16px' }}>📅 Schedule</h3>
              <p style={{ fontSize: '13px', color: '#64748b', marginBottom: '16px' }}>Choose when this delivery should be posted</p>
              <div style={{ display: 'flex', gap: '10px', marginBottom: '20px', flexWrap: m ? 'wrap' : 'nowrap' }}>
                {[
                  { key: 'now', label: 'Post Now', desc: 'Create job immediately', icon: '⚡' },
                  { key: 'once', label: 'Schedule Later', desc: 'Post at a specific date/time', icon: '📆' },
                  { key: 'recurring', label: 'Recurring', desc: 'Auto-create on a regular schedule', icon: '🔄' },
                ].map(mode => (
                  <div key={mode.key} onClick={() => set('schedule_mode', mode.key)} style={{
                    flex: 1, minWidth: m ? '100%' : 0, padding: '16px', borderRadius: '12px', cursor: 'pointer', textAlign: 'center',
                    border: form.schedule_mode === mode.key ? '2px solid #3b82f6' : '2px solid #e2e8f0',
                    background: form.schedule_mode === mode.key ? '#eff6ff' : 'white',
                  }}>
                    <div style={{ fontSize: '24px', marginBottom: '6px' }}>{mode.icon}</div>
                    <div style={{ fontSize: '14px', fontWeight: '700', color: '#1e293b' }}>{mode.label}</div>
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>{mode.desc}</div>
                  </div>
                ))}
              </div>

              {form.schedule_mode === 'once' && (
                <div style={{ padding: '16px', background: '#f8fafc', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                  <label style={label}>Date & Time *</label>
                  <input type="datetime-local" style={input} value={form.schedule_date} onChange={e => set('schedule_date', e.target.value)} min={toLocalDatetime(Date.now())} />
                </div>
              )}

              {form.schedule_mode === 'recurring' && (
                <div style={{ padding: '16px', background: '#f8fafc', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                  <div style={{ marginBottom: '14px' }}>
                    <label style={label}>Frequency</label>
                    <select style={input} value={form.recurrence} onChange={e => { set('recurrence', e.target.value); set('recurrence_day', '1'); }}>
                      <option value="weekly">Weekly</option>
                      <option value="biweekly">Every 2 Weeks</option>
                      <option value="monthly">Monthly</option>
                    </select>
                  </div>
                  {form.recurrence === 'monthly' ? (
                    <div style={{ marginBottom: '14px' }}>
                      <label style={label}>Day of Month</label>
                      <select style={input} value={form.recurrence_day} onChange={e => set('recurrence_day', e.target.value)}>
                        {Array.from({ length: 28 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
                      </select>
                    </div>
                  ) : (
                    <div style={{ marginBottom: '14px' }}>
                      <label style={label}>Day of Week</label>
                      <select style={input} value={form.recurrence_day} onChange={e => set('recurrence_day', e.target.value)}>
                        {DAY_NAMES.map((name, i) => <option key={i} value={i}>{name}</option>)}
                      </select>
                    </div>
                  )}
                  <div style={{ marginBottom: '14px' }}>
                    <label style={label}>Time</label>
                    <input type="time" style={input} value={form.recurrence_time} onChange={e => set('recurrence_time', e.target.value)} />
                  </div>
                  <div>
                    <label style={label}>End Date (optional)</label>
                    <input type="date" style={input} value={form.recurrence_end} onChange={e => set('recurrence_end', e.target.value)} min={new Date().toISOString().slice(0, 10)} />
                    <p style={{ fontSize: '11px', color: '#94a3b8', marginTop: '4px' }}>Leave empty to run indefinitely</p>
                  </div>
                </div>
              )}
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setStep(3)} style={btnBack}>← Back</button>
              <button onClick={handleSubmit} disabled={submitting} style={{ ...btnPrimary, background: 'linear-gradient(135deg, #10b981, #059669)', opacity: submitting ? 0.7 : 1 }}>{submitting ? 'Creating...' : `${submitIcon} ${submitLabel}`}</button>
            </div>
          </div>
        )}
      </div>

      {/* Insufficient Balance Modal */}
      {balanceModal && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: m ? 'flex-end' : 'center', justifyContent: 'center', padding: m ? '0' : '20px' }}>
          <div style={{ background: 'white', borderRadius: m ? '20px 20px 0 0' : '20px', padding: '28px 24px', maxWidth: '420px', width: '100%', boxShadow: '0 4px 24px rgba(0,0,0,0.12)' }}>
            <div style={{ textAlign: 'center' }}>
              <div style={{ width: '56px', height: '56px', borderRadius: '50%', background: '#fef2f2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px', fontSize: '28px' }}>💰</div>
              <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#1e293b', marginBottom: '8px' }}>Insufficient Balance</h3>
              <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '20px' }}>
                You need at least <strong>${balanceModal.required}</strong> to post this job.
              </p>
              <p style={{ fontSize: '12px', color: '#0f766e', background: '#f0fdfa', borderRadius: '8px', padding: '8px 10px', marginBottom: '16px' }}>
                Your job details are saved. After topping up you'll come straight back here to post it.
              </p>
            </div>
            <div style={{ background: '#f8fafc', borderRadius: '12px', padding: '14px', marginBottom: '20px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                <span style={{ fontSize: '13px', color: '#64748b' }}>Required</span>
                <span style={{ fontSize: '13px', fontWeight: '700', color: '#1e293b' }}>${balanceModal.required}</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                <span style={{ fontSize: '13px', color: '#64748b' }}>Current Balance</span>
                <span style={{ fontSize: '13px', fontWeight: '700', color: '#ef4444' }}>${balanceModal.available}</span>
              </div>
              <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '8px', display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ fontSize: '13px', fontWeight: '600', color: '#64748b' }}>Shortfall</span>
                <span style={{ fontSize: '14px', fontWeight: '800', color: '#dc2626' }}>${balanceModal.shortfall}</span>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setBalanceModal(null)} style={{ flex: 1, padding: '13px', borderRadius: '12px', border: '1px solid #e2e8f0', background: 'white', color: '#64748b', fontSize: '14px', fontWeight: '600', cursor: 'pointer', fontFamily: "'Inter', sans-serif" }}>
                Cancel
              </button>
              <button onClick={() => { saveDraft(); setBalanceModal(null); router.push(`/client/wallet?topup=${balanceModal.shortfall}&returnTo=${encodeURIComponent('/client/jobs/new?resume=1')}`); }} style={{ flex: 1, padding: '13px', borderRadius: '12px', border: 'none', background: 'linear-gradient(135deg, #3b82f6, #1d4ed8)', color: 'white', fontSize: '14px', fontWeight: '700', cursor: 'pointer', fontFamily: "'Inter', sans-serif" }}>
                Top Up Now
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
