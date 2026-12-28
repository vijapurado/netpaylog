/**
 * Exact coupled-slider goal solver.
 *
 * Given a target annual net take-home (default $200,000), fixed shift counts for
 * two facilities, and a designated "balancer" facility, solves for the exact number
 * of shifts needed at the balancer facility using binary search against the real
 * MFJ federal + FICA + state tax engine.
 */

import { calculateTaxes } from './taxEngine.js';

export function buildGrossByEmployer(counts, facilities, baseGrossByEmployer = {}) {
  const map = { ...baseGrossByEmployer };
  for (const f of facilities) {
    const key = f.employerGroup || f.id;
    const shiftGross = (Number(counts[f.id]) || 0) * f.hourlyRate * f.shiftHours;
    map[key] = (map[key] || 0) + shiftGross;
  }
  return map;
}

export function sumShiftGross(counts, facilities, baseGross = 0) {
  let total = Number(baseGross) || 0;
  for (const f of facilities) {
    total += (Number(counts[f.id]) || 0) * f.hourlyRate * f.shiftHours;
  }
  return total;
}

/**
 * Finds exact fractional and ceiling integer shifts needed for `balancerId`
 * so total net take-home meets or exceeds `targetNet`.
 */
export function solveBalancerShifts({
  targetNet,
  counts,
  balancerId,
  facilities,
  taxYear,
  taxSettings,
  baseGross = 0,
  baseGrossByEmployer = {},
  baseByFacility = {},
  maxShifts = 300,
  combineSameEin = false,
}) {
  const balancer = facilities.find((f) => f.id === balancerId) || facilities[0];
  if (!balancer) return { exact: 0, ceil: 0, status: 'invalid' };

  const evalNet = (val) => {
    const testCounts = { ...counts, [balancer.id]: val };
    const totalCounts = {};
    for (const f of facilities) {
      totalCounts[f.id] = (Number(baseByFacility[f.id]) || 0) + (Number(testCounts[f.id]) || 0);
    }
    const gross = sumShiftGross(testCounts, facilities, baseGross);
    const grossByEmp = computeEmployerMap(totalCounts, facilities, combineSameEin);
    return calculateTaxes({
      grossIncome: gross,
      taxYear,
      taxSettings,
      grossByEmployer: grossByEmp,
    }).netTakeHome;
  };

  // Already exceeds or hits target with 0 balancer shifts?
  const netAtZero = evalNet(0);
  if (netAtZero >= targetNet) {
    return {
      exact: 0,
      ceil: 0,
      netAtZero,
      netAtCeil: netAtZero,
      surplus: netAtZero - targetNet,
      shortfall: 0,
      status: 'surplus',
    };
  }

  // Binary search for exact fractional shifts
  let lo = 0;
  let hi = maxShifts;
  while (evalNet(hi) < targetNet && hi < 2000) {
    hi *= 2;
  }
  if (evalNet(hi) < targetNet) {
    return {
      exact: hi,
      ceil: hi,
      netAtZero,
      netAtCeil: evalNet(hi),
      surplus: 0,
      shortfall: targetNet - evalNet(hi),
      status: 'unreachable',
    };
  }

  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (evalNet(mid) >= targetNet) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  const exact = hi;
  const ceil = Math.ceil(exact - 1e-6);
  const netAtCeil = evalNet(ceil);

  return {
    exact,
    ceil,
    netAtZero,
    netAtCeil,
    surplus: Math.max(0, netAtCeil - targetNet),
    shortfall: 0,
    status: 'met',
  };
}

/**
 * Helper to group gross earnings by employer EIN (merging Oviedo & Osceola if same EIN).
 */
export function computeEmployerMap(totalCountsByFacility, facilities, combineSameEin = false, extraByFacility = {}) {
  const map = {};
  for (const f of facilities) {
    const shiftCount = Number(totalCountsByFacility[f.id]) || 0;
    const extra = Number(extraByFacility[f.id]) || 0;
    const gross = shiftCount * f.hourlyRate * f.shiftHours + extra;
    const groupKey =
      combineSameEin && (f.id === 'oviedo' || f.id === 'osceola')
        ? 'fser_shared'
        : f.employerGroup || f.id;
    map[groupKey] = (map[groupKey] || 0) + gross;
  }
  return map;
}

/**
 * Computes how many shifts would be required at a single facility (100% solo)
 * to meet targetNet — great for side-by-side comparison cards.
 */
export function solveSoloFacilityShifts({
  targetNet,
  facilityId,
  facilities,
  taxYear,
  taxSettings,
  baseGross = 0,
  baseByFacility = {},
  combineSameEin = false,
}) {
  const zeroCounts = {};
  for (const f of facilities) {
    zeroCounts[f.id] = 0;
  }
  return solveBalancerShifts({
    targetNet,
    counts: zeroCounts,
    balancerId: facilityId,
    facilities,
    taxYear,
    taxSettings,
    baseGross,
    baseByFacility,
    combineSameEin,
  });
}
