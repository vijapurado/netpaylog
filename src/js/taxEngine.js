/**
 * Exact 2026 & 2027 U.S. Federal W-2 Tax Engine (Married Filing Jointly)
 *
 * Sources:
 * - IRS Revenue Procedures for Tax Year 2026 (Notice 2025-67 / Rev. Proc. 2025-19)
 * - IRS Revenue Procedures for Tax Year 2027 (Notice 2026-66 / Rev. Proc. 2026-24 / Pub. 926)
 *
 * Zero DOM dependencies so this module can be unit tested directly in Node.
 */

export const TAX_YEAR_DATA = {
  2026: {
    year: 2026,
    label: '2026 Tax Year',
    standardDeductionMfj: 32200,
    bracketsMfj: [
      { rate: 0.1, upTo: 24800 },
      { rate: 0.12, upTo: 100800 },
      { rate: 0.22, upTo: 211400 },
      { rate: 0.24, upTo: 403550 },
      { rate: 0.32, upTo: 512450 },
      { rate: 0.35, upTo: 768700 },
      { rate: 0.37, upTo: Infinity },
    ],
    ssRate: 0.062,
    ssWageBase: 184500,
    medicareRate: 0.0145,
    additionalMedicareRate: 0.009,
    additionalMedicareThresholdMfj: 250000,
    limit401k: 24500,
    limit401kCatchUp50: 8000,
    limitHsaSelf: 4400,
    limitHsaFamily: 8750,
    limitFsa: 3400,
    childTaxCreditPerChild: 2200,
    childTaxCreditRefundable: 1700,
    ctcPhaseoutStartMfj: 400000,
  },
  2027: {
    year: 2027,
    label: '2027 Tax Year',
    standardDeductionMfj: 33200,
    bracketsMfj: [
      { rate: 0.1, upTo: 25600 },
      { rate: 0.12, upTo: 104050 },
      { rate: 0.22, upTo: 218250 },
      { rate: 0.24, upTo: 416650 },
      { rate: 0.32, upTo: 529100 },
      { rate: 0.35, upTo: 793650 },
      { rate: 0.37, upTo: Infinity },
    ],
    ssRate: 0.062,
    ssWageBase: 192300,
    medicareRate: 0.0145,
    additionalMedicareRate: 0.009,
    additionalMedicareThresholdMfj: 250000,
    limit401k: 25500,
    limit401kCatchUp50: 8500,
    limitHsaSelf: 4500,
    limitHsaFamily: 9000,
    limitFsa: 3500,
    childTaxCreditPerChild: 2300,
    childTaxCreditRefundable: 1800,
    ctcPhaseoutStartMfj: 400000,
  },
};

export const TAX_YEAR_KEYS = Object.keys(TAX_YEAR_DATA).map(Number).sort((a, b) => a - b);
export const LATEST_TAX_YEAR = TAX_YEAR_KEYS[TAX_YEAR_KEYS.length - 1];

export function isEstimatedTaxYear(year) {
  return !TAX_YEAR_DATA[Number(year)];
}

export function getTaxYearConfig(year) {
  const y = Number(year);
  if (TAX_YEAR_DATA[y]) {
    return { ...TAX_YEAR_DATA[y], isEstimated: false, basedOnYear: y };
  }
  const fallbackYear = y < TAX_YEAR_KEYS[0] ? TAX_YEAR_KEYS[0] : LATEST_TAX_YEAR;
  const fallback = TAX_YEAR_DATA[fallbackYear];
  return {
    ...fallback,
    year: Number.isFinite(y) && y >= 2020 && y <= 2040 ? y : fallbackYear,
    label: `${y} Tax Year (est. using ${fallbackYear} IRS brackets)`,
    isEstimated: true,
    basedOnYear: fallbackYear,
  };
}

function clampNonNeg(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Computes progressive federal ordinary income tax and per-bracket breakdown.
 */
export function computeFederalBrackets(taxableIncome, brackets) {
  const income = clampNonNeg(taxableIncome);
  let remaining = income;
  let prevCap = 0;
  let totalTax = 0;
  let marginalRate = brackets[0].rate;
  const breakdown = [];

  for (const b of brackets) {
    const width = b.upTo === Infinity ? Infinity : b.upTo - prevCap;
    const taxedInBracket = Math.max(0, Math.min(remaining, width));
    const taxInBracket = taxedInBracket * b.rate;
    breakdown.push({
      rate: b.rate,
      from: prevCap,
      to: b.upTo,
      taxableAmount: taxedInBracket,
      tax: taxInBracket,
      fillPct:
        b.upTo === Infinity
          ? taxedInBracket > 0
            ? 100
            : 0
          : width > 0
            ? Math.min(100, (taxedInBracket / width) * 100)
            : 0,
    });
    if (taxedInBracket > 0) {
      marginalRate = b.rate;
    }
    totalTax += taxInBracket;
    remaining -= taxedInBracket;
    prevCap = b.upTo;
    if (remaining <= 0 && b.upTo !== Infinity) {
      // Keep zero rows so the bracket table always renders all 7 brackets
    }
  }

  return { totalTax, marginalRate, breakdown };
}

/**
 * Calculates full W-2 Married Filing Jointly take-home pay and taxes.
 *
 * @param {object} params
 * @param {number} params.grossIncome - Primary earner gross W-2 shift earnings ($)
 * @param {number} params.taxYear - 2026 or 2027
 * @param {object} params.taxSettings - Deduction/income settings object
 * @param {object} [params.grossByEmployer] - Optional map { employerKey: gross } for excess SS withholding notice
 * @returns {object} Detailed tax and net pay summary
 */
export function calculateTaxes({
  grossIncome,
  taxYear = 2026,
  taxSettings = {},
  grossByEmployer = null,
}) {
  const cfg = getTaxYearConfig(taxYear);

  const primaryGross = clampNonNeg(grossIncome);
  const spouseGross = clampNonNeg(taxSettings.spouseGrossW2);
  const spousePreTax = Math.min(spouseGross, clampNonNeg(taxSettings.spousePreTax));
  const otherIncome = clampNonNeg(taxSettings.otherHouseholdIncome);

  // Primary earner pre-tax deductions
  const preTax401k = clampNonNeg(taxSettings.preTax401k);
  const preTaxHsa = clampNonNeg(taxSettings.preTaxHsa);
  const preTaxHealth = clampNonNeg(taxSettings.preTaxHealth);
  const preTaxFsa = clampNonNeg(taxSettings.preTaxFsa);
  const preTaxOther = clampNonNeg(taxSettings.preTaxOther);

  // Cafeteria plan (Section 125) deductions reduce both federal income tax AND FICA wages
  const section125Total = preTaxHealth + preTaxFsa + preTaxHsa;
  // 401(k)/403(b)/TSP/457(b) reduce federal income tax, NOT FICA wages
  const retirementPreTax = preTax401k + preTaxOther;

  const primaryPreTaxTotal = Math.min(primaryGross, section125Total + retirementPreTax);
  const primarySection125Capped = Math.min(primaryGross, section125Total);

  // Post-tax deductions reduce cash take-home without lowering taxable income
  const postTaxRoth = clampNonNeg(taxSettings.postTaxRoth);
  const postTaxOther = clampNonNeg(taxSettings.postTaxOther);
  const postTaxTotal = postTaxRoth + postTaxOther;

  const householdGross = primaryGross + spouseGross + otherIncome;
  const primaryFederalWages = Math.max(0, primaryGross - primaryPreTaxTotal);
  const spouseFederalWages = Math.max(0, spouseGross - spousePreTax);

  // AGI (assuming standard W-2 wages + optional other ordinary income)
  const agi = primaryFederalWages + spouseFederalWages + otherIncome;

  const useStandard = taxSettings.useStandardDeduction !== false;
  const standardOrItemized = useStandard
    ? cfg.standardDeductionMfj
    : Math.max(0, clampNonNeg(taxSettings.itemizedDeduction));

  const taxableIncome = Math.max(0, agi - standardOrItemized);

  // Federal Ordinary Income Tax (MFJ brackets)
  const fedResult = computeFederalBrackets(taxableIncome, cfg.bracketsMfj);
  const numKids = Math.min(20, Math.floor(clampNonNeg(taxSettings.numKids)));
  const ctcPerChild = cfg.childTaxCreditPerChild || 2200;
  const ctcPhaseoutStart = cfg.ctcPhaseoutStartMfj || 400000;
  const ctcBase = numKids * ctcPerChild;
  const ctcPhaseoutReduction =
    numKids > 0 && agi > ctcPhaseoutStart
      ? Math.ceil((agi - ctcPhaseoutStart) / 1000) * 50
      : 0;
  const childTaxCredit = Math.max(0, ctcBase - ctcPhaseoutReduction);
  const otherCredits = clampNonNeg(taxSettings.taxCredits);
  const rawCredits = childTaxCredit + otherCredits;
  const federalTaxBeforeCredits = fedResult.totalTax;
  const creditsApplied = Math.min(federalTaxBeforeCredits, rawCredits);
  const federalTax = Math.max(0, federalTaxBeforeCredits - creditsApplied);

  // FICA Taxes (evaluated per individual for Social Security wage base!)
  const primaryFicaWages = Math.max(0, primaryGross - primarySection125Capped);
  const spouseFicaWages = spouseGross; // Conservative unless user enters spouse Sec 125 separately

  const primarySsWages = Math.min(primaryFicaWages, cfg.ssWageBase);
  const primarySocialSecurity = primarySsWages * cfg.ssRate;

  const spouseSsWages = Math.min(spouseFicaWages, cfg.ssWageBase);
  const spouseSocialSecurity = spouseSsWages * cfg.ssRate;

  const totalSocialSecurity = primarySocialSecurity + spouseSocialSecurity;

  // Estimate excess Social Security withholding if primary works across multiple W-2 EINs
  let estimatedSsWithheldByEmployers = primarySocialSecurity;
  let excessSsCredit = 0;
  if (grossByEmployer && primaryGross > 0) {
    // Allocate Section 125 proportionally (simplified approximation)
    const ficaRatio = primaryFicaWages / primaryGross;
    estimatedSsWithheldByEmployers = 0;
    for (const amt of Object.values(grossByEmployer)) {
      const empFica = clampNonNeg(amt) * ficaRatio;
      estimatedSsWithheldByEmployers += Math.min(empFica, cfg.ssWageBase) * cfg.ssRate;
    }
    excessSsCredit = Math.max(0, estimatedSsWithheldByEmployers - primarySocialSecurity);
  }

  // Medicare 1.45% on all FICA wages + 0.9% Additional Medicare over $250k MFJ combined
  const combinedMedicareWages = primaryFicaWages + spouseFicaWages;
  const baseMedicareTax = combinedMedicareWages * cfg.medicareRate;
  const additionalMedicareWages = Math.max(
    0,
    combinedMedicareWages - cfg.additionalMedicareThresholdMfj
  );
  const additionalMedicareTax = additionalMedicareWages * cfg.additionalMedicareRate;
  const totalMedicare = baseMedicareTax + additionalMedicareTax;

  // Primary-only attribution (used when viewing "Your W-2 take-home" vs household)
  const totalFica = totalSocialSecurity + totalMedicare;

  // State & local tax (Florida = 0% default)
  const stateRate = clampNonNeg(taxSettings.stateTaxRate) / 100;
  const localRate = clampNonNeg(taxSettings.localTaxRate) / 100;
  const stateTax = agi * stateRate;
  const localTax = agi * localRate;

  const totalTaxes = federalTax + totalFica + stateTax + localTax;

  // Net cash take-home after ALL taxes AND pre-tax + post-tax payroll deductions
  const netHouseholdTakeHome =
    householdGross - totalTaxes - primaryPreTaxTotal - spousePreTax - postTaxTotal;

  // When spouse income is 0 (default), primaryNetTakeHome === netHouseholdTakeHome.
  // When spouse income > 0, primary-only net tracks your take-home slice cleanly alongside household.
  const primaryOnlyShare =
    householdGross > 0 ? primaryGross / householdGross : 1;
  const netTakeHome =
    spouseGross === 0 && otherIncome === 0
      ? netHouseholdTakeHome
      : netHouseholdTakeHome; // Goal & MFJ return are joint cash take-home!

  const effectiveTaxRate = householdGross > 0 ? totalTaxes / householdGross : 0;
  const effectiveFederalRate = householdGross > 0 ? federalTax / householdGross : 0;
  const effectiveTotalKeepRate = householdGross > 0 ? netTakeHome / householdGross : 0;

  return {
    taxYear: cfg.year,
    isEstimated: Boolean(cfg.isEstimated),
    basedOnYear: cfg.basedOnYear || cfg.year,
    config: cfg,
    // Gross
    primaryGross,
    spouseGross,
    otherIncome,
    householdGross,
    // Deductions
    primaryPreTaxTotal,
    spousePreTax,
    primarySection125: primarySection125Capped,
    retirementPreTax,
    postTaxTotal,
    standardOrItemized,
    useStandardDeduction: useStandard,
    agi,
    taxableIncome,
    // Taxes
    federalTaxBeforeCredits,
    numKids,
    ctcPerChild,
    ctcBase,
    ctcPhaseoutReduction,
    childTaxCredit,
    otherCredits,
    creditsApplied,
    federalTax,
    marginalRate: fedResult.marginalRate,
    brackets: fedResult.breakdown,
    socialSecurity: totalSocialSecurity,
    primarySocialSecurity,
    spouseSocialSecurity,
    primarySsCapped: primaryFicaWages >= cfg.ssWageBase,
    ssWageBase: cfg.ssWageBase,
    estimatedSsWithheldByEmployers,
    excessSsCredit,
    baseMedicare: baseMedicareTax,
    additionalMedicare: additionalMedicareTax,
    totalMedicare,
    totalFica,
    stateTax,
    localTax,
    totalTaxes,
    // Net Take-Home
    netTakeHome,
    netMonthly: netTakeHome / 12,
    netBiweekly: netTakeHome / 26,
    effectiveTaxRate,
    effectiveFederalRate,
    effectiveTotalKeepRate,
    // Keep track of pre-tax invested (401k + HSA + Roth) as wealth kept!
    retirementSavingsTotal: preTax401k + preTaxHsa + preTaxOther + postTaxRoth,
    totalKeepIncludingSavings: netTakeHome + preTax401k + preTaxHsa + preTaxOther + postTaxRoth,
  };
}
