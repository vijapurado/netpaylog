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
    qualDivBracketsMfj: { zeroUpTo: 98900, fifteenUpTo: 613700 },
    niitRate: 0.038,
    niitThresholdMfj: 250000,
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
    qualDivBracketsMfj: { zeroUpTo: 102100, fifteenUpTo: 633600 },
    niitRate: 0.038,
    niitThresholdMfj: 250000,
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
 * Computes tax on qualified dividends stacked on top of ordinary taxable income
 * per the IRS Qualified Dividends and Capital Gain Tax Worksheet (0% / 15% / 20%).
 */
function computeStackedQualDivTax(ordinaryTaxable, qualTaxed, caps) {
  const ord = clampNonNeg(ordinaryTaxable);
  const q = clampNonNeg(qualTaxed);
  if (q <= 0) return { tax: 0, zeroSlice: 0, fifteenSlice: 0, twentySlice: 0, topRate: 0 };

  const top = ord + q;
  const zeroSlice = Math.max(0, Math.min(top, caps.zeroUpTo) - Math.min(ord, caps.zeroUpTo));
  const fifteenStart = Math.max(ord, caps.zeroUpTo);
  const fifteenSlice = Math.max(0, Math.min(top, caps.fifteenUpTo) - Math.min(fifteenStart, caps.fifteenUpTo));
  const twentyStart = Math.max(ord, caps.fifteenUpTo);
  const twentySlice = Math.max(0, top - twentyStart);

  const tax = fifteenSlice * 0.15 + twentySlice * 0.2;
  const topRate = twentySlice > 0 ? 0.2 : fifteenSlice > 0 ? 0.15 : 0;
  return { tax, zeroSlice, fifteenSlice, twentySlice, topRate };
}

/**
 * Helper to compute Federal Income Tax + CTC + Qualified Dividend Tax + NIIT
 * for a given set of taxable income inputs.
 */
function computeFederalAndNiit({
  baseOrdinaryWages,
  otherIncome,
  qualifiedDividends,
  nonQualifiedDividends,
  standardOrItemized,
  numKids,
  otherCredits,
  cfg,
}) {
  const totalDividends = qualifiedDividends + nonQualifiedDividends;
  const agi = baseOrdinaryWages + otherIncome + totalDividends;
  const taxableIncome = Math.max(0, agi - standardOrItemized);

  // Per IRS worksheet, qualified dividends sit on top of ordinary taxable income
  const ordinaryTaxable = Math.max(0, taxableIncome - qualifiedDividends);
  const qualTaxedAmount = taxableIncome - ordinaryTaxable;

  const fedResult = computeFederalBrackets(ordinaryTaxable, cfg.bracketsMfj);
  const qualResult = computeStackedQualDivTax(
    ordinaryTaxable,
    qualTaxedAmount,
    cfg.qualDivBracketsMfj || { zeroUpTo: 98900, fifteenUpTo: 613700 }
  );

  const ctcPerChild = cfg.childTaxCreditPerChild || 2200;
  const ctcPhaseoutStart = cfg.ctcPhaseoutStartMfj || 400000;
  const ctcBase = numKids * ctcPerChild;
  const ctcPhaseoutReduction =
    numKids > 0 && agi > ctcPhaseoutStart
      ? Math.ceil((agi - ctcPhaseoutStart) / 1000) * 50
      : 0;
  const childTaxCredit = Math.max(0, ctcBase - ctcPhaseoutReduction);

  const federalTaxBeforeCredits = fedResult.totalTax + qualResult.tax;
  const rawCredits = childTaxCredit + otherCredits;
  const creditsApplied = Math.min(federalTaxBeforeCredits, rawCredits);
  const federalTax = Math.max(0, federalTaxBeforeCredits - creditsApplied);

  // Form 8960: 3.8% Net Investment Income Tax (threshold fixed at $250,000 MFJ)
  const niitThreshold = cfg.niitThresholdMfj || 250000;
  const niitRate = cfg.niitRate || 0.038;
  const netInvestmentIncome = qualifiedDividends + nonQualifiedDividends + otherIncome;
  const niitBase = Math.min(netInvestmentIncome, Math.max(0, agi - niitThreshold));
  const niitTax = niitBase * niitRate;

  return {
    agi,
    taxableIncome,
    ordinaryTaxable,
    qualTaxedAmount,
    ordinaryIncomeTax: fedResult.totalTax,
    marginalRate: fedResult.marginalRate,
    brackets: fedResult.breakdown,
    qualifiedDivTax: qualResult.tax,
    qualDivTopRate: qualResult.topRate,
    qualDivSlices: qualResult,
    ctcPerChild,
    ctcBase,
    ctcPhaseoutReduction,
    childTaxCredit,
    federalTaxBeforeCredits,
    creditsApplied,
    federalTax,
    niitBase,
    niitTax,
  };
}

/**
 * Calculates full W-2 Married Filing Jointly take-home pay and taxes.
 *
 * @param {object} params
 * @param {number} params.grossIncome - Primary earner gross W-2 shift earnings ($)
 * @param {number} params.taxYear - Calendar tax year (2020-2040)
 * @param {object} params.taxSettings - Deduction/income/dividend settings object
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

  const extraVaW2 = clampNonNeg(taxSettings.extraVaW2);
  const primaryGross = clampNonNeg(grossIncome) + extraVaW2;
  const spouseGross = clampNonNeg(taxSettings.spouseGrossW2);
  const spousePreTax = Math.min(spouseGross, clampNonNeg(taxSettings.spousePreTax));
  const otherIncome = clampNonNeg(taxSettings.otherHouseholdIncome);
  const qualifiedDividends = clampNonNeg(taxSettings.qualifiedDividends);
  const nonQualifiedDividends = clampNonNeg(taxSettings.nonQualifiedDividends);
  const totalDividends = qualifiedDividends + nonQualifiedDividends;
  const rawCashPct = taxSettings.dividendCashPct;
  const dividendCashPct =
    rawCashPct !== null && rawCashPct !== undefined && rawCashPct !== '' && Number.isFinite(Number(rawCashPct))
      ? Math.min(100, Math.max(0, Number(rawCashPct)))
      : taxSettings.dividendsReinvested === false
        ? 100
        : 0;
  const cashDividends = totalDividends * (dividendCashPct / 100);
  const reinvestedDividends = totalDividends - cashDividends;
  const dividendsReinvested = totalDividends > 0 ? dividendCashPct === 0 : taxSettings.dividendsReinvested !== false;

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

  const householdGross = primaryGross + spouseGross + otherIncome + totalDividends;
  const cashGross = primaryGross + spouseGross + otherIncome + cashDividends;

  const primaryFederalWages = Math.max(0, primaryGross - primaryPreTaxTotal);
  const spouseFederalWages = Math.max(0, spouseGross - spousePreTax);
  const baseOrdinaryWages = primaryFederalWages + spouseFederalWages;

  const useStandard = taxSettings.useStandardDeduction !== false;
  const standardOrItemized = useStandard
    ? cfg.standardDeductionMfj
    : Math.max(0, clampNonNeg(taxSettings.itemizedDeduction));

  const numKids = Math.min(20, Math.floor(clampNonNeg(taxSettings.numKids)));
  const otherCredits = clampNonNeg(taxSettings.taxCredits);

  const fed = computeFederalAndNiit({
    baseOrdinaryWages,
    otherIncome,
    qualifiedDividends,
    nonQualifiedDividends,
    standardOrItemized,
    numKids,
    otherCredits,
    cfg,
  });

  // Compute exact incremental tax bill caused by dividends (for brokerage DRIP planning)
  let dividendTaxBill = 0;
  let nonQualifiedDivTax = 0;
  let niitOnDividends = 0;
  if (totalDividends > 0) {
    const withoutDivs = computeFederalAndNiit({
      baseOrdinaryWages,
      otherIncome,
      qualifiedDividends: 0,
      nonQualifiedDividends: 0,
      standardOrItemized,
      numKids,
      otherCredits,
      cfg,
    });
    dividendTaxBill = Math.max(0, fed.federalTax + fed.niitTax - (withoutDivs.federalTax + withoutDivs.niitTax));
    nonQualifiedDivTax = Math.max(0, fed.ordinaryIncomeTax - withoutDivs.ordinaryIncomeTax);
    niitOnDividends = Math.max(0, fed.niitTax - withoutDivs.niitTax);
  }

  // FICA Taxes (evaluated per individual for Social Security wage base; dividends are exempt from FICA)
  const primaryFicaWages = Math.max(0, primaryGross - primarySection125Capped);
  const spouseFicaWages = spouseGross;

  const primarySsWages = Math.min(primaryFicaWages, cfg.ssWageBase);
  const primarySocialSecurity = primarySsWages * cfg.ssRate;

  const spouseSsWages = Math.min(spouseFicaWages, cfg.ssWageBase);
  const spouseSocialSecurity = spouseSsWages * cfg.ssRate;

  const totalSocialSecurity = primarySocialSecurity + spouseSocialSecurity;

  // Estimate excess Social Security withholding if primary works across multiple W-2 EINs
  let estimatedSsWithheldByEmployers = primarySocialSecurity;
  let excessSsCredit = 0;
  if (grossByEmployer && primaryGross > 0) {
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

  const totalFica = totalSocialSecurity + totalMedicare;

  // Federal + NIIT + FICA only (Florida has no state income tax)
  const totalTaxes = fed.federalTax + fed.niitTax + totalFica;

  // Net cash take-home after ALL taxes (including reinvested dividend tax bill!) and payroll deductions
  const netTakeHome =
    cashGross - totalTaxes - primaryPreTaxTotal - spousePreTax - postTaxTotal;

  const effectiveTaxRate = householdGross > 0 ? totalTaxes / householdGross : 0;
  const effectiveFederalRate = householdGross > 0 ? fed.federalTax / householdGross : 0;
  const effectiveTotalKeepRate = cashGross > 0 ? netTakeHome / cashGross : 0;

  return {
    taxYear: cfg.year,
    isEstimated: Boolean(cfg.isEstimated),
    basedOnYear: cfg.basedOnYear || cfg.year,
    config: cfg,
    // Gross
    primaryGross,
    spouseGross,
    otherIncome,
    qualifiedDividends,
    nonQualifiedDividends,
    totalDividends,
    dividendCashPct,
    cashDividends,
    reinvestedDividends,
    dividendsReinvested,
    cashGross,
    householdGross,
    // Deductions
    primaryPreTaxTotal,
    spousePreTax,
    primarySection125: primarySection125Capped,
    retirementPreTax,
    postTaxTotal,
    standardOrItemized,
    useStandardDeduction: useStandard,
    agi: fed.agi,
    taxableIncome: fed.taxableIncome,
    ordinaryTaxable: fed.ordinaryTaxable,
    // Taxes
    federalTaxBeforeCredits: fed.federalTaxBeforeCredits,
    ordinaryIncomeTax: fed.ordinaryIncomeTax,
    qualifiedDivTax: fed.qualifiedDivTax,
    qualDivTopRate: fed.qualDivTopRate,
    qualTaxedAmount: fed.qualTaxedAmount,
    qualDivSlices: fed.qualDivSlices,
    qualDivBracketsMfj: cfg.qualDivBracketsMfj || { zeroUpTo: 98900, fifteenUpTo: 613700 },
    nonQualifiedDivTax,
    niitBase: fed.niitBase,
    niitTax: fed.niitTax,
    niitOnDividends,
    dividendTaxBill,
    numKids,
    ctcPerChild: fed.ctcPerChild,
    ctcBase: fed.ctcBase,
    ctcPhaseoutReduction: fed.ctcPhaseoutReduction,
    childTaxCredit: fed.childTaxCredit,
    otherCredits,
    creditsApplied: fed.creditsApplied,
    federalTax: fed.federalTax,
    marginalRate: fed.marginalRate,
    brackets: fed.brackets,
    socialSecurity: totalSocialSecurity,
    primarySocialSecurity,
    spouseSocialSecurity,
    primaryFicaWages,
    primarySsCapped: primaryFicaWages >= cfg.ssWageBase,
    ssWageBase: cfg.ssWageBase,
    estimatedSsWithheldByEmployers,
    excessSsCredit,
    baseMedicare: baseMedicareTax,
    additionalMedicare: additionalMedicareTax,
    totalMedicare,
    totalFica,
    totalTaxes,
    // Net Take-Home
    netTakeHome,
    netMonthly: netTakeHome / 12,
    netBiweekly: netTakeHome / 26,
    effectiveTaxRate,
    effectiveFederalRate,
    effectiveTotalKeepRate,
    // Wealth kept includes retirement contributions + reinvested dividends
    extraVaW2,
    retirementSavingsTotal: preTax401k + preTaxHsa + preTaxOther + postTaxRoth,
    totalKeepIncludingSavings:
      netTakeHome + preTax401k + preTaxHsa + preTaxOther + postTaxRoth + reinvestedDividends,
  };
}

/**
 * Estimates baseline federal income tax withholding for a single W-2 job using
 * IRS Publication 15-T percentage-method annualization (no Step 4(c) extra withholding).
 *
 * When `filing === 'single'` (or W-4 Step 2(c) Multiple Jobs checkbox), Single brackets
 * and standard deduction are half of the MFJ amounts (exact for 2026 & 2027 brackets through 35%).
 *
 * @param {object} params
 * @param {number} params.taxableWages - Annual/YTD federal taxable W-2 wages (Box 1, after pre-tax deductions)
 * @param {'mfj'|'single'} [params.filing='mfj'] - W-4 Step 1(c) filing status / Step 2(c) check
 * @param {number} [params.payFreq=26] - Annual pay periods per year (26 biweekly, 24 semi-monthly, 12 monthly, 52 weekly)
 * @param {number|null} [params.paychecks=null] - Paychecks actually received this year (defaults to payFreq; use e.g. 4 for part-year VA through Feb 20)
 * @param {number} [params.taxYear=2026]
 * @returns {number} Estimated annual/YTD federal income tax withheld ($)
 */
export function estimatePayrollFedWithholding({
  taxableWages,
  filing = 'mfj',
  payFreq = 26,
  paychecks = null,
  taxYear = 2026,
}) {
  const wages = clampNonNeg(taxableWages);
  if (wages <= 0) return 0;

  const cfg = getTaxYearConfig(taxYear);
  const freq = Math.max(1, Math.min(52, Number(payFreq) || 26));
  const periods =
    paychecks !== null && paychecks !== undefined && Number(paychecks) > 0
      ? Math.min(freq, Number(paychecks))
      : freq;

  const annualizedWages = (wages / periods) * freq;
  const isSingle = filing === 'single';
  const stdDed = isSingle ? cfg.standardDeductionMfj / 2 : cfg.standardDeductionMfj;
  const brackets = isSingle
    ? cfg.bracketsMfj.map((b) => ({
        rate: b.rate,
        upTo: Number.isFinite(b.upTo) ? b.upTo / 2 : Infinity,
      }))
    : cfg.bracketsMfj;

  const annualizedTaxable = Math.max(0, annualizedWages - stdDed);
  const annualizedTax = computeFederalBrackets(annualizedTaxable, brackets).totalTax;
  return (annualizedTax / freq) * periods;
}

function parseOptionalMoney(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Calculates total multi-W-2 household federal withholding gap and the recommended
 * Form W-4 Step 4(c) extra withholding per HCA paycheck.
 */
export function calculateW4Plan({
  taxResult,
  hcaGross = 0,
  vaShiftGross = 0,
  extraVaW2 = 0,
  w4 = {},
  taxYear = 2026,
}) {
  const t = taxResult;
  const hcaGrossSafe = clampNonNeg(hcaGross);
  const vaEmpGrossSafe = clampNonNeg(extraVaW2); // Regular VA W-2 through Feb 20
  const vaFeeGrossSafe = clampNonNeg(vaShiftGross); // VA Fee Basis W-2 after Feb 20
  const shelbyGrossSafe = clampNonNeg(t.spouseGross);
  const totalPrimaryGross = hcaGrossSafe + vaEmpGrossSafe + vaFeeGrossSafe;
  const vaFeeSeparateEin = w4.vaFeeSeparateEin !== false;

  // Assign primary pre-tax deductions to HCA first (ongoing primary job), spillover to regular VA, then Fee Basis
  const hcaPreTax = Math.min(hcaGrossSafe, clampNonNeg(t.primaryPreTaxTotal));
  const remAfterHca = Math.max(0, clampNonNeg(t.primaryPreTaxTotal) - hcaPreTax);
  const vaEmpPreTax = Math.min(vaEmpGrossSafe, remAfterHca);
  const vaFeePreTax = Math.min(vaFeeGrossSafe, Math.max(0, remAfterHca - vaEmpPreTax));
  const shelbyPreTax = Math.min(shelbyGrossSafe, clampNonNeg(t.spousePreTax));

  const hcaTaxable = Math.max(0, hcaGrossSafe - hcaPreTax);
  const vaEmpTaxable = Math.max(0, vaEmpGrossSafe - vaEmpPreTax);
  const vaFeeTaxable = Math.max(0, vaFeeGrossSafe - vaFeePreTax);
  const shelbyTaxable = Math.max(0, shelbyGrossSafe - shelbyPreTax);

  const hcaPayFreq = Math.max(1, Number(w4.hcaPayFreq) || 26);
  const hcaRemaining = Math.max(1, Math.min(52, Math.round(Number(w4.hcaRemainingPaychecks) || hcaPayFreq)));
  const vaEmpPayFreq = Math.max(1, Number(w4.vaEmpPayFreq) || 26);
  const vaEmpPaychecks = Math.max(1, Math.min(vaEmpPayFreq, Number(w4.vaEmpPaychecks) || 4));
  const vaFeePayFreq = Math.max(1, Number(w4.vaPayFreq) || 26);
  const vaFeePaychecks = Math.max(1, Math.min(vaFeePayFreq, Number(w4.vaPaychecks) || 20));
  const shelbyPayFreq = Math.max(1, Number(w4.shelbyPayFreq) || 26);

  const hcaAutoWithheld = estimatePayrollFedWithholding({
    taxableWages: hcaTaxable,
    filing: w4.hcaFiling || 'mfj',
    payFreq: hcaPayFreq,
    paychecks: hcaPayFreq,
    taxYear,
  });
  const vaEmpAutoWithheld = estimatePayrollFedWithholding({
    taxableWages: vaEmpTaxable,
    filing: w4.vaEmpFiling || 'mfj',
    payFreq: vaEmpPayFreq,
    paychecks: vaEmpPaychecks,
    taxYear,
  });
  const vaFeeAutoWithheld = estimatePayrollFedWithholding({
    taxableWages: vaFeeTaxable,
    filing: w4.vaFiling || 'mfj',
    payFreq: vaFeePayFreq,
    paychecks: vaFeePaychecks,
    taxYear,
  });
  const shelbyAutoWithheld = estimatePayrollFedWithholding({
    taxableWages: shelbyTaxable,
    filing: w4.shelbyFiling || 'mfj',
    payFreq: shelbyPayFreq,
    paychecks: shelbyPayFreq,
    taxYear,
  });

  const hcaOverride = parseOptionalMoney(w4.hcaWithheldOverride);
  const vaEmpOverride = parseOptionalMoney(w4.vaEmpWithheldOverride);
  const vaFeeOverride = parseOptionalMoney(w4.vaWithheldOverride);
  const shelbyOverride = parseOptionalMoney(w4.shelbyWithheldOverride);

  const hcaWithheld = hcaOverride !== null ? hcaOverride : hcaAutoWithheld;
  const vaEmpWithheld = vaEmpOverride !== null ? vaEmpOverride : vaEmpAutoWithheld;
  const vaFeeWithheld = vaFeeOverride !== null ? vaFeeOverride : vaFeeAutoWithheld;
  const shelbyWithheld = shelbyOverride !== null ? shelbyOverride : shelbyAutoWithheld;

  // Each distinct employer EIN only auto-withholds 0.9% Additional Medicare above $200,000 individually
  const ficaRatio = totalPrimaryGross > 0 ? t.primaryFicaWages / totalPrimaryGross : 1;
  const empAddlMedWithheld = (ficaWages) => Math.max(0, ficaWages - 200000) * 0.009;
  const vaAddlMed = vaFeeSeparateEin
    ? empAddlMedWithheld(vaEmpGrossSafe * ficaRatio) + empAddlMedWithheld(vaFeeGrossSafe * ficaRatio)
    : empAddlMedWithheld((vaEmpGrossSafe + vaFeeGrossSafe) * ficaRatio);
  const estAddlMedWithheld =
    empAddlMedWithheld(hcaGrossSafe * ficaRatio) + vaAddlMed + empAddlMedWithheld(shelbyGrossSafe);
  const addlMedicareShortfall = Math.max(0, t.additionalMedicare - estAddlMedWithheld);

  const totalW2Gross = hcaGrossSafe + vaEmpGrossSafe + vaFeeGrossSafe + shelbyGrossSafe;
  const totalPreTax = hcaPreTax + vaEmpPreTax + vaFeePreTax + shelbyPreTax;
  const totalW2Taxable = hcaTaxable + vaEmpTaxable + vaFeeTaxable + shelbyTaxable;
  const nonW2Income = t.otherIncome + t.totalDividends;

  const totalJointFedNeeded = t.federalTax + t.niitTax + addlMedicareShortfall;
  const totalFedWithheld = hcaWithheld + vaEmpWithheld + vaFeeWithheld + shelbyWithheld;
  const annualGap = totalJointFedNeeded - totalFedWithheld;
  const extraPerHcaPaycheckExact = annualGap > 0 ? annualGap / hcaRemaining : 0;
  const extraPerHcaPaycheck = annualGap > 0 ? Math.ceil(extraPerHcaPaycheckExact) : 0;

  return {
    hca: {
      gross: hcaGrossSafe,
      preTax: hcaPreTax,
      taxable: hcaTaxable,
      payFreq: hcaPayFreq,
      remainingPaychecks: hcaRemaining,
      autoWithheld: hcaAutoWithheld,
      override: hcaOverride,
      withheld: hcaWithheld,
    },
    vaEmp: {
      gross: vaEmpGrossSafe,
      preTax: vaEmpPreTax,
      taxable: vaEmpTaxable,
      payFreq: vaEmpPayFreq,
      paychecks: vaEmpPaychecks,
      autoWithheld: vaEmpAutoWithheld,
      override: vaEmpOverride,
      withheld: vaEmpWithheld,
    },
    va: {
      shiftGross: vaFeeGrossSafe,
      extraGross: vaEmpGrossSafe,
      gross: vaFeeGrossSafe,
      preTax: vaFeePreTax,
      taxable: vaFeeTaxable,
      payFreq: vaFeePayFreq,
      paychecks: vaFeePaychecks,
      autoWithheld: vaFeeAutoWithheld,
      override: vaFeeOverride,
      withheld: vaFeeWithheld,
      separateEin: vaFeeSeparateEin,
    },
    shelby: {
      gross: shelbyGrossSafe,
      preTax: shelbyPreTax,
      taxable: shelbyTaxable,
      payFreq: shelbyPayFreq,
      autoWithheld: shelbyAutoWithheld,
      override: shelbyOverride,
      withheld: shelbyWithheld,
    },
    vaFeeSeparateEin,
    totalW2Gross,
    totalPreTax,
    totalW2Taxable,
    nonW2Income,
    estAddlMedWithheld,
    addlMedicareShortfall,
    totalJointFedNeeded,
    totalFedWithheld,
    annualGap,
    extraPerHcaPaycheckExact,
    extraPerHcaPaycheck,
    excessSsCredit: t.excessSsCredit,
  };
}
