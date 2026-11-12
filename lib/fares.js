// Fare system configuration (SGD)
// Admin-configurable via /api/admin/settings key: "fare_table"

export const SIZE_TIERS = [
  { key: 'envelope', label: 'Envelope / Document', baseFare: 6, maxWeight: 1, icon: '✉️' },
  { key: 'small', label: 'Small (< 5kg)', baseFare: 10, maxWeight: 5, icon: '📦' },
  { key: 'medium', label: 'Medium (5–20kg)', baseFare: 20, maxWeight: 20, icon: '📦' },
  { key: 'large', label: 'Large (20–50kg)', baseFare: 40, maxWeight: 50, icon: '🏋️' },
  { key: 'bulky', label: 'Bulky / Heavy (50kg+)', baseFare: 80, maxWeight: Infinity, icon: '🚛' },
];

export const WEIGHT_RANGES = [
  { key: '0-5', label: '~5kg', midWeight: 3, sizeTier: 'small' },
  { key: '5-10', label: '5~10kg', midWeight: 7.5, sizeTier: 'medium' },
  { key: '10-20', label: '10~20kg', midWeight: 15, sizeTier: 'medium' },
  { key: '20-40', label: '20~40kg', midWeight: 30, sizeTier: 'large' },
  { key: '40-70', label: '40~70kg', midWeight: 55, sizeTier: 'bulky' },
  { key: '70-100', label: '70~100kg', midWeight: 85, sizeTier: 'bulky' },
  { key: '100+', label: '100kg+', midWeight: 120, sizeTier: 'bulky' },
];

export const VOLUME_TIERS = [
  { maxVolume: 10000, sizeTier: 'small', label: 'Small' },
  { maxVolume: 50000, sizeTier: 'medium', label: 'Medium' },
  { maxVolume: 200000, sizeTier: 'large', label: 'Large' },
  { maxVolume: Infinity, sizeTier: 'bulky', label: 'XL' },
];

export const URGENCY_MULTIPLIERS = {
  standard: { label: 'Standard', multiplier: 1.0, desc: 'Within 24 hours' },
  express: { label: 'Express', multiplier: 1.3, desc: 'Within 4 hours' },
  urgent: { label: 'Urgent', multiplier: 1.6, desc: 'Within 1 hour' },
};

export const ADDON_OPTIONS = [
  { key: 'extra_manpower', label: 'Extra Manpower', price: 25, unit: 'person', icon: '👷', hasQty: true },
  { key: 'white_glove', label: 'White Glove Service', price: 40, unit: 'flat', icon: '🧤', hasQty: false },
  { key: 'stairs', label: 'Stairs Surcharge', price: 10, unit: 'floor', icon: '🪜', hasQty: true },
];

export const BASIC_EQUIPMENT = [
  { key: 'trolley', label: 'Trolley', price: 0, icon: '🛒' },
  { key: 'wrapping', label: 'Wrapping', price: 15, icon: '📦' },
  { key: 'dismantlement', label: 'Dismantlement', price: 0, icon: '🔧' },
  { key: 'installation', label: 'Installation', price: 0, icon: '🔩' },
];

export const SPECIAL_EQUIPMENT = [
  { key: 'pallet_jack', label: 'Pallet Jack', price: 50, icon: '🏗️' },
  { key: 'lift_truck', label: 'Lift Truck', price: 100, icon: '🚛' },
  { key: 'crane', label: 'Crane', price: 150, icon: '🏗️' },
  { key: 'other_request', label: 'Other Request', icon: '📝', hasComment: true },
];

// ── Dimension Presets (quick-fill) ──
export const DIMENSION_PRESETS = [
  { key: 'envelope', label: 'Envelope', icon: '✉️', l: 35, w: 25, h: 3, weightKey: '0-5' },
  { key: 'shoebox', label: 'Shoebox', icon: '👟', l: 35, w: 25, h: 15, weightKey: '0-5' },
  { key: 'small_box', label: 'Small Box', icon: '📦', l: 40, w: 30, h: 30, weightKey: '5-10' },
  { key: 'medium_box', label: 'Medium Box', icon: '📦', l: 60, w: 40, h: 40, weightKey: '10-20' },
  { key: 'large_box', label: 'Large Box', icon: '📦', l: 80, w: 60, h: 60, weightKey: '20-40' },
  { key: 'pallet', label: 'Pallet', icon: '🏗️', l: 120, w: 100, h: 100, weightKey: '40-70' },
  { key: 'furniture', label: 'Furniture', icon: '🛋️', l: 200, w: 100, h: 120, weightKey: '70-100' },
  { key: 'xl_cargo', label: 'XL Cargo', icon: '🚛', l: 300, w: 150, h: 150, weightKey: '100+' },
];

/**
 * Get the index of a vehicle mode in the VEHICLE_MODES array.
 * Used for upgrade-only enforcement.
 */
export function getVehicleModeIndex(key) {
  if (!key || key === 'any') return -1;
  return VEHICLE_MODES.findIndex(v => v.key === key);
}

// ── Vehicle Modes (11 types) ──
// 12 Nov 2026 (Scott): vans raised so the driver share (85%) matches Lalamove — 1.7m 30→40, 2.4m 42→47; lorries unchanged.
// Launch pricing (24 Sep 2026): base fares lowered ~30%; bicycle / e-bike removed
// (B2B tech-equipment focus — motorcycle covers small parcels).
export const VEHICLE_MODES = [
  { key: 'motorcycle', label: 'Motorcycle', maxWeight: 8, maxL: 40, maxW: 30, maxH: 30, baseFare: 6, icon: '🏍️' },
  { key: 'car', label: 'Car', maxWeight: 20, maxL: 70, maxW: 50, maxH: 50, baseFare: 11, icon: '🚗' },
  { key: 'mpv', label: 'MPV', maxWeight: 50, maxL: 110, maxW: 80, maxH: 50, baseFare: 16, icon: '🚙' },
  { key: 'van_1_7m', label: '1.7m Van', maxWeight: 400, maxL: 160, maxW: 120, maxH: 100, baseFare: 40, icon: '🚐' },
  { key: 'van_2_4m', label: '2.4m Van', maxWeight: 800, maxL: 230, maxW: 120, maxH: 120, baseFare: 47, icon: '🚐' },
  { key: 'lorry_10ft', label: '10ft Lorry', maxWeight: 1200, maxL: 290, maxW: 140, maxH: 170, baseFare: 65, icon: '🚚' },
  { key: 'lorry_14ft', label: '14ft Lorry', maxWeight: 2000, maxL: 420, maxW: 170, maxH: 190, baseFare: 95, icon: '🚚' },
  { key: 'lorry_24ft', label: '24ft Lorry', maxWeight: 4000, maxL: 720, maxW: 220, maxH: 220, baseFare: 190, icon: '🚛' },
  { key: 'trailer_20ft', label: '20ft Trailer', maxWeight: 10000, maxL: 600, maxW: 240, maxH: 260, baseFare: 150, icon: '🚛' },
  { key: 'trailer_40ft', label: '40ft Trailer', maxWeight: 20000, maxL: 1200, maxW: 240, maxH: 260, baseFare: 280, icon: '🚛' },
  { key: 'special', label: 'Special', maxWeight: Infinity, maxL: Infinity, maxW: Infinity, maxH: Infinity, baseFare: 0, icon: '🏗️' },
];

export const VALID_VEHICLE_KEYS = VEHICLE_MODES.map(v => v.key);

// Strategy change (24 Oct 2026): TCG Express no longer takes small-parcel jobs.
// Customers can only book a van or larger; motorcycle / car / MPV stay in
// VEHICLE_MODES so existing drivers and old jobs still resolve.
export const SMALL_VEHICLE_KEYS = ['motorcycle', 'car', 'mpv'];
export const CUSTOMER_VEHICLE_MODES = VEHICLE_MODES.filter(v => !SMALL_VEHICLE_KEYS.includes(v.key));
export const MIN_CUSTOMER_VEHICLE = 'van_1_7m';
export function autoSelectCustomerVehicle(weightKg, lengthCm, widthCm, heightCm) {
  const key = autoSelectVehicle(weightKg, lengthCm, widthCm, heightCm);
  return SMALL_VEHICLE_KEYS.includes(key) ? MIN_CUSTOMER_VEHICLE : key;
}

/**
 * Auto-select the smallest vehicle that fits all constraints.
 * Returns 'special' if nothing fits.
 */
export function autoSelectVehicle(weightKg, lengthCm, widthCm, heightCm) {
  const w = parseFloat(weightKg) || 0;
  const l = parseFloat(lengthCm) || 0;
  const wi = parseFloat(widthCm) || 0;
  const h = parseFloat(heightCm) || 0;

  for (const mode of VEHICLE_MODES) {
    if (mode.key === 'special') continue;
    if (w <= mode.maxWeight && l <= mode.maxL && wi <= mode.maxW && h <= mode.maxH) {
      return mode.key;
    }
  }
  return 'special';
}

/**
 * Map legacy vehicle type keys to new vehicle mode keys for backward compat.
 */
export function legacyVehicleLabel(key) {
  const map = {
    van: 'van_1_7m',
    truck: 'lorry_10ft',
    lorry: 'lorry_14ft',
  };
  const mapped = map[key] || key;
  const mode = VEHICLE_MODES.find(v => v.key === mapped);
  return mode ? mode.label : key;
}

// Map legacy vehicle keys to current VEHICLE_MODES keys
const LEGACY_VEHICLE_MAP = {
  van: 'van_1_7m',
  truck: 'lorry_10ft',
  lorry: 'lorry_14ft',
  'e-bike': 'motorcycle',
  ebike: 'motorcycle',
  e_bike: 'motorcycle',
  bicycle: 'motorcycle',
  '1.7m_van': 'van_1_7m',
  '2.4m_van': 'van_2_4m',
  '10ft_lorry': 'lorry_10ft',
  '14ft_lorry': 'lorry_14ft',
  '24ft_lorry': 'lorry_24ft',
  '20ft_trailer': 'trailer_20ft',
  '40ft_trailer': 'trailer_40ft',
  '20ft_lorry': 'trailer_20ft',
};

/** Normalize a vehicle key to a current VEHICLE_MODES key */
export function normalizeVehicleKey(key) {
  if (!key) return null;
  const lower = key.toLowerCase();
  return LEGACY_VEHICLE_MAP[lower] || lower;
}

/**
 * Check if a driver's vehicle can handle a job's required vehicle.
 * Uses the VEHICLE_MODES index (size hierarchy) — driver's vehicle must be
 * equal or larger than the job's required vehicle.
 * Returns { ok: true } or { ok: false, required: 'label', driverVehicle: 'label' }
 */
/**
 * Vehicle fit for a specific job row (12 Oct 2026).
 * - TCG fleet drivers (salaried, driver.tcg_fleet) can take every job, whatever its vehicle (Scott, 12 Oct).
 * - The "motorcycle jobs are small-vehicle exclusive" rule protects riders on the open marketplace;
 *   it doesn't apply when the customer booked the TCG fleet or a named driver.
 * (Shi Yi's Sim Lim motorcycle trips were stuck: fleet-only, and the fleet has no riders.)
 */
export function checkVehicleFitForJob(driverVehicleKey, job, driver = null) {
  if (driver?.tcg_fleet === true) return { ok: true };
  const fit = checkVehicleFit(driverVehicleKey, job?.vehicle_required);
  if (!fit.ok && fit.reason === 'exclusive' && (job?.driver_pool === 'tcg' || job?.target_driver_id)) {
    return { ok: true };
  }
  return fit;
}

export function checkVehicleFit(driverVehicleKey, jobVehicleRequired) {
  // If job has no vehicle requirement or requires 'any', any driver can take it
  if (!jobVehicleRequired || jobVehicleRequired === 'any') return { ok: true };
  // If driver has no vehicle set, block
  if (!driverVehicleKey) return { ok: false, reason: 'no_vehicle', required: jobVehicleRequired, driverVehicle: 'none' };

  // Normalize legacy keys before comparison
  const driverKey = normalizeVehicleKey(driverVehicleKey);
  const jobKey = normalizeVehicleKey(jobVehicleRequired);

  const driverIdx = getVehicleModeIndex(driverKey);
  const jobIdx = getVehicleModeIndex(jobKey);

  // If either is unknown/special, allow (don't block on unrecognized types)
  if (driverIdx < 0 || jobIdx < 0) return { ok: true };

  // Motorcycle jobs are small-vehicle exclusive:
  // only bicycle, e_bike, and motorcycle may bid — larger vehicles are rejected
  if (jobKey === 'motorcycle') {
    const motorcycleIdx = getVehicleModeIndex('motorcycle');
    if (driverIdx > motorcycleIdx) {
      const driverMode = VEHICLE_MODES[driverIdx];
      return {
        ok: false,
        reason: 'exclusive',
        required: 'Motorcycle or smaller (small vehicle jobs are exclusive)',
        driverVehicle: driverMode?.label || driverVehicleKey,
      };
    }
    return { ok: true };
  }

  if (driverIdx >= jobIdx) return { ok: true };

  const jobMode = VEHICLE_MODES[jobIdx];
  const driverMode = VEHICLE_MODES[driverIdx];
  return {
    ok: false,
    reason: 'too_small',
    required: jobMode?.label || jobVehicleRequired,
    driverVehicle: driverMode?.label || driverVehicleKey,
  };
}

// ── EV (Electric Vehicle) Constants ──
export const EV_EMISSION_FACTORS = {
  motorcycle: 0.08,
  car: 0.17,
  mpv: 0.21,
  van_1_7m: 0.27,
  van_2_4m: 0.27,
  lorry_10ft: 0.45,
  lorry_14ft: 0.62,
  lorry_24ft: 0.85,
  trailer_20ft: 1.10,
  trailer_40ft: 1.50,
};

export const EV_DISCOUNT_RATE = 0.08; // 8% off base fare

/**
 * Calculate CO2 saved by using an EV instead of ICE vehicle.
 * Returns kg of CO2 saved.
 */
export function calculateCO2Saved(vehicleKey, distanceKm) {
  const factor = EV_EMISSION_FACTORS[vehicleKey];
  if (!factor || !distanceKm || distanceKm <= 0) return 0;
  return parseFloat((distanceKm * factor).toFixed(2));
}

/**
 * Calculate green points earned from CO2 savings.
 * 1 kg CO2 saved = 10 green points.
 */
export function calculateGreenPoints(co2SavedKg) {
  if (!co2SavedKg || co2SavedKg <= 0) return 0;
  return Math.round(co2SavedKg * 10);
}

/**
 * Calculate EV discount amount on base fare.
 */
export function calculateEvDiscount(baseFare) {
  if (!baseFare || baseFare <= 0) return 0;
  return parseFloat((baseFare * EV_DISCOUNT_RATE).toFixed(2));
}

// ── Commission Rates ──
export const COMMISSION_RATE = 0.15; // 15% standard
export const EV_COMMISSION_RATE = 0.10; // 10% for EV drivers

/**
 * Calculate driver earnings after commission.
 * EV drivers pay 10% commission vs 15% standard.
 */
export function calculateDriverEarnings(fareAmount, isEvDriver = false) {
  const rate = isEvDriver ? EV_COMMISSION_RATE : COMMISSION_RATE;
  const commission = parseFloat((fareAmount * rate).toFixed(2));
  const earnings = parseFloat((fareAmount - commission).toFixed(2));
  return { earnings, commission, commissionRate: rate, commissionPercent: Math.round(rate * 100) };
}

// ── Launch driver top-up (TCG-funded) ──
// Credited to the driver's wallet (withdrawable) when the customer confirms delivery,
// on top of the full fare. Override / switch off without a deploy via express_settings
// key 'driver_launch_topup' (JSON with the same shape, e.g. {"enabled":false}).
export const DRIVER_LAUNCH_TOPUP = {
  enabled: true,
  until: '2026-10-31T23:59:59+08:00',
  amounts: {
    motorcycle: 2,
    car: 4, mpv: 4,
    van_1_7m: 6, van_2_4m: 6,
    lorry_10ft: 10, lorry_14ft: 10, lorry_24ft: 10, trailer_20ft: 10, trailer_40ft: 10,
  },
  default: 4, // unknown / free-text vehicle types
};

export function getLaunchTopup(vehicleKey, config = DRIVER_LAUNCH_TOPUP, now = Date.now()) {
  if (!config || !config.enabled) return 0;
  if (config.until && new Date(config.until).getTime() < now) return 0;
  if (!vehicleKey || vehicleKey === 'any') return 0;
  const key = normalizeVehicleKey(vehicleKey);
  const amounts = config.amounts || {};
  const amt = key && amounts[key] != null ? amounts[key] : config.default;
  return Number(amt) || 0;
}

// ── SaveMode Constants ──
export const SAVE_MODE_WINDOWS = [
  { hours: 4, discount: 0.20, label: '4 Hours', desc: '20% off' },
  { hours: 8, discount: 0.25, label: '8 Hours', desc: '25% off' },
  { hours: 12, discount: 0.28, label: '12 Hours', desc: '28% off' },
  { hours: 24, discount: 0.30, label: '24 Hours', desc: '30% off' },
];

export const SAVE_MODE_GREEN_POINTS = 5; // bonus points per SaveMode job

export const DISTANCE_FREE_KM = 10;
export const DISTANCE_PER_KM = 1.0;

// P6 manpower rules (weight kg + volume m³):
//   1 person : ≤20 kg AND <1 m³
//   2 persons: (≤20 kg AND ≥1 m³) OR 20–40 kg
//   3 persons: >40 kg
// Client may increase above minimum; decreasing below minimum is blocked.
export function getAutoManpower(weightKg, lengthCm = 0, widthCm = 0, heightCm = 0) {
  const w  = parseFloat(weightKg) || 0;
  const l  = parseFloat(lengthCm)  || 0;
  const wi = parseFloat(widthCm)   || 0;
  const h  = parseFloat(heightCm)  || 0;
  const volumeM3 = (l * wi * h) / 1_000_000;

  if (w > 40) return 3;
  if (w > 20) return 2;
  if (volumeM3 >= 1) return 2;
  return 1;
}

export function getSizeTierFromVolume(l, w, h) {
  const length = parseFloat(l);
  const width = parseFloat(w);
  const height = parseFloat(h);
  if (!length || !width || !height) return null;
  const volume = length * width * height;
  const tier = VOLUME_TIERS.find(t => volume <= t.maxVolume);
  return tier ? tier.sizeTier : 'bulky';
}

export function getHigherSizeTier(tier1, tier2) {
  if (!tier1) return tier2;
  if (!tier2) return tier1;
  const order = ['envelope', 'small', 'medium', 'large', 'bulky'];
  return order.indexOf(tier1) >= order.indexOf(tier2) ? tier1 : tier2;
}

export function getSizeTierFromWeight(kg) {
  if (!kg || kg <= 0) return null;
  const w = parseFloat(kg);
  if (isNaN(w)) return null;
  if (w <= 1) return 'envelope';
  if (w <= 5) return 'small';
  if (w <= 20) return 'medium';
  if (w <= 50) return 'large';
  return 'bulky';
}

export function calculateFare({ sizeTier, vehicleMode, urgency = 'standard', addons = {}, distanceKm = 0, basicEquipment = [], basicEquipCount = 0, specialEquipment = [], isEvSelected = false, saveModeDiscount = 0, zoneSurcharge = 0 }) {
  // Prefer vehicleMode over sizeTier when available
  let baseFare;
  if (vehicleMode) {
    const vm = VEHICLE_MODES.find(v => v.key === vehicleMode);
    if (vm && vm.key !== 'special') baseFare = vm.baseFare;
  }
  const tier = SIZE_TIERS.find(t => t.key === sizeTier);
  const urg = URGENCY_MULTIPLIERS[urgency];
  if (baseFare == null) {
    if (!tier || !urg) return null;
    baseFare = tier.baseFare;
  }
  if (!urg) return null;
  const multiplier = urg.multiplier;
  const baseWithUrgency = baseFare * multiplier;

  let addonTotal = 0;
  const addonLines = [];
  for (const opt of ADDON_OPTIONS) {
    const qty = addons[opt.key];
    if (qty && qty > 0) {
      const cost = opt.price * qty;
      addonTotal += cost;
      addonLines.push({ ...opt, qty, cost });
    }
  }

  let equipmentTotal = 0;
  if (basicEquipment.length > 0) {
    for (const eq of BASIC_EQUIPMENT) {
      if (basicEquipment.includes(eq.key)) {
        equipmentTotal += eq.price;
        addonLines.push({ key: eq.key, label: eq.price > 0 ? eq.label : `${eq.label} (Free)`, qty: 1, cost: eq.price, unit: 'item', price: eq.price });
      }
    }
  } else if (basicEquipCount > 0) {
    // Legacy fallback
    equipmentTotal = basicEquipCount * 20;
    addonLines.push({ key: 'basic_equipment', label: 'Basic Service', qty: basicEquipCount, cost: equipmentTotal, unit: 'item', price: 20 });
  }

  let specialEquipmentTotal = 0;
  if (specialEquipment.length > 0) {
    for (const eq of SPECIAL_EQUIPMENT) {
      if (specialEquipment.includes(eq.key) && eq.price > 0) {
        specialEquipmentTotal += eq.price;
        addonLines.push({ key: eq.key, label: eq.label, qty: 1, cost: eq.price, unit: 'item', price: eq.price });
      }
    }
  }

  let distSurcharge = 0;
  if (distanceKm > DISTANCE_FREE_KM) {
    distSurcharge = (distanceKm - DISTANCE_FREE_KM) * DISTANCE_PER_KM;
  }

  let evDiscount = 0;
  if (isEvSelected && baseFare > 0) {
    evDiscount = calculateEvDiscount(baseFare);
  }

  // SaveMode is mutually exclusive with express/urgent — block server-side regardless of client input
  let saveModeAmount = 0;
  if (saveModeDiscount > 0 && urgency === 'standard') {
    saveModeAmount = parseFloat((baseFare * saveModeDiscount).toFixed(2));
  }

  const zs = parseFloat(zoneSurcharge) || 0;
  const total = baseWithUrgency + addonTotal + equipmentTotal + specialEquipmentTotal + distSurcharge + zs - evDiscount - saveModeAmount;
  return {
    baseFare,
    multiplier,
    baseWithUrgency,
    addonLines,
    addonTotal: addonTotal + equipmentTotal + specialEquipmentTotal,
    distSurcharge,
    zoneSurcharge: zs,
    evDiscount,
    saveModeDiscount: saveModeAmount,
    total,
    budgetMin: Math.round(total * 0.8),
    budgetMax: Math.round(total * 1.3),
  };
}
