/**
 * Default facility definitions and IRS tax year constants (2026 & 2027).
 * All rates and hours match Oviedo FSER, Osceola FSER, and VA Fee Basis W-2 schedules.
 */

export const DEFAULT_FACILITIES = [
  {
    id: 'oviedo',
    name: 'Oviedo Free Standing ER',
    shortName: 'Oviedo FSER',
    hourlyRate: 202.5,
    shiftHours: 12,
    color: '#2B628A',
    bgTint: 'rgba(43, 98, 138, 0.10)',
    employerGroup: 'oviedo', // Used to estimate excess Social Security withholding across distinct EINs
    taxNote: 'W-2 · 12h shift ($2,430 gross)',
  },
  {
    id: 'osceola',
    name: 'Osceola Free Standing ER',
    shortName: 'Osceola FSER',
    hourlyRate: 235.0,
    shiftHours: 12,
    color: '#0F6A52',
    bgTint: 'rgba(15, 106, 82, 0.10)',
    employerGroup: 'osceola',
    taxNote: 'W-2 · 12h shift ($2,820 gross)',
  },
  {
    id: 'va',
    name: 'VA Fee Basis',
    shortName: 'VA Fee Basis',
    hourlyRate: 265.0,
    shiftHours: 10,
    color: '#A36216',
    bgTint: 'rgba(163, 98, 22, 0.11)',
    employerGroup: 'va',
    taxNote: 'Federal W-2 · 10h shift ($2,650 gross)',
  },
];

export const DEFAULT_TAX_SETTINGS = {
  filingStatus: 'mfj', // Married Filing Jointly
  spouseGrossW2: 0,
  spousePreTax: 0,
  otherHouseholdIncome: 0, // Interest, short-term capital gains (no FICA/SE tax)
  qualifiedDividends: 0, // Qualified brokerage dividends (0%/15%/20% LTCG brackets)
  nonQualifiedDividends: 0, // Non-qualified / ordinary dividends (ordinary brackets)
  dividendsReinvested: true, // Legacy compat: true => 0% cash, false => 100% cash
  dividendCashPct: 0, // 0..100% of dividends used as cash living income (rest reinvested via DRIP)
  useStandardDeduction: true,
  itemizedDeduction: 0,
  preTax401k: 0,
  preTaxHsa: 0,
  preTaxHealth: 0, // Health / Dental / Vision premiums (Section 125 - also FICA exempt)
  preTaxFsa: 0, // Medical/Dep Care FSA (Section 125 - also FICA exempt)
  preTaxOther: 0, // Other pre-tax federal deductions (e.g., 457b / traditional TSP)
  postTaxRoth: 0, // Roth 401(k)/TSP or post-tax IRA (reduces cash take-home, NOT taxable income)
  postTaxOther: 0, // Disability, life insurance, union dues, parking, etc.
  numKids: 0, // Qualifying children under 17 (auto-computes IRS Child Tax Credit + phase-out)
  taxCredits: 0, // Additional other federal tax credits ($)
  additionalWithholding: 0, // Extra annual Form W-4 Step 4(c) withholding (informational cash check)
  oviedoOsceolaSameEin: true, // Oviedo & Osceola share the same W-2 employer EIN (different facility rates)
  extraVaW2: 0, // Optional additional VA W-2 pay / accrued leave / final payout not in Shift Log ($)
};

export const DEFAULT_W4_SETTINGS = {
  hcaFiling: 'mfj', // 'mfj' | 'single' (Step 2c multiple jobs)
  hcaPayFreq: 26, // 26 biweekly | 24 semi-monthly | 12 monthly | 52 weekly
  hcaRemainingPaychecks: 26,
  hcaWithheldOverride: null, // Optional exact/projected Box 2 ($)
  // VA W-2 #1: Regular W-2 employment through resignation (~Feb 20)
  vaEmpFiling: 'mfj',
  vaEmpPayFreq: 26,
  vaEmpPaychecks: 4, // ~Jan 1 – Feb 20 biweekly
  vaEmpWithheldOverride: null,
  // VA W-2 #2: Fee Basis W-2 after resigning and returning
  vaFiling: 'mfj',
  vaPayFreq: 26,
  vaPaychecks: 20, // Post-Feb 20 part-year Fee Basis estimate
  vaWithheldOverride: null,
  vaFeeSeparateEin: true, // Treat Fee Basis as a separate W-2 EIN from regular VA employment
  shelbyFiling: 'mfj',
  shelbyPayFreq: 26,
  shelbyWithheldOverride: null,
  shelbyLabel: 'Shelby (Spouse)',
};

export const DEFAULT_GOAL_SETTINGS = {
  targetNet: 200000,
  mode: 'total_year', // 'total_year' | 'remaining_after_completed' | 'remaining_after_all'
  balancerId: 'osceola', // Facility whose slider auto-compensates
  lockedIds: [], // Facilities excluded from spillover adjustments
  planShifts: {
    oviedo: 35,
    osceola: 40,
    va: 25,
  },
};

export function createDefaultSettings(taxYear) {
  return {
    taxYear,
    facilities: DEFAULT_FACILITIES.map((f) => ({ ...f })),
    tax: { ...DEFAULT_TAX_SETTINGS },
    goal: {
      ...DEFAULT_GOAL_SETTINGS,
      planShifts: { ...DEFAULT_GOAL_SETTINGS.planShifts },
      lockedIds: [],
    },
    w4: { ...DEFAULT_W4_SETTINGS },
  };
}

/**
 * Generates realistic example shifts for first-time exploration (clearly labeled as sample data
 * and removable in one click). Returns shifts spanning the selected calendar year.
 */
export function buildSampleShifts(taxYear) {
  const mk = (id, facilityId, date, status, diff = 0, notes = '') => {
    const f = DEFAULT_FACILITIES.find((x) => x.id === facilityId);
    return {
      id,
      taxYear,
      facilityId,
      shiftDate: date,
      hours: f.shiftHours,
      hourlyRate: f.hourlyRate,
      status,
      differential: diff,
      notes,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  };

  // Sample pattern representing a realistic partial year of ER + VA shifts
  const y = taxYear;
  return [
    mk(`sample-${y}-01`, 'oviedo', `${y}-01-06`, 'completed', 0, 'Day shift 7a–7p'),
    mk(`sample-${y}-02`, 'osceola', `${y}-01-12`, 'completed', 0, 'Mid shift'),
    mk(`sample-${y}-03`, 'va', `${y}-01-19`, 'completed', 0, 'VA clinic/ED block'),
    mk(`sample-${y}-04`, 'oviedo', `${y}-02-03`, 'completed', 0, ''),
    mk(`sample-${y}-05`, 'osceola', `${y}-02-14`, 'completed', 0, 'Holiday coverage'),
    mk(`sample-${y}-06`, 'va', `${y}-02-22`, 'completed', 0, ''),
    mk(`sample-${y}-07`, 'osceola', `${y}-03-08`, 'completed', 0, ''),
    mk(`sample-${y}-08`, 'oviedo', `${y}-03-17`, 'completed', 0, ''),
    mk(`sample-${y}-09`, 'va', `${y}-03-26`, 'completed', 0, ''),
    mk(`sample-${y}-10`, 'osceola', `${y}-04-05`, 'completed', 0, ''),
    mk(`sample-${y}-11`, 'oviedo', `${y}-04-16`, 'completed', 0, ''),
    mk(`sample-${y}-12`, 'va', `${y}-04-28`, 'completed', 0, ''),
    mk(`sample-${y}-13`, 'osceola', `${y}-05-10`, 'scheduled', 0, 'Confirmed'),
    mk(`sample-${y}-14`, 'oviedo', `${y}-05-18`, 'scheduled', 0, 'Confirmed'),
    mk(`sample-${y}-15`, 'va', `${y}-05-24`, 'scheduled', 0, 'Pending badge renewal'),
    mk(`sample-${y}-16`, 'osceola', `${y}-06-07`, 'scheduled', 0, ''),
    mk(`sample-${y}-17`, 'oviedo', `${y}-06-15`, 'scheduled', 0, ''),
    mk(`sample-${y}-18`, 'va', `${y}-06-27`, 'scheduled', 0, ''),
  ];
}
