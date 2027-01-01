import assert from 'node:assert/strict';
import {
  calculateTaxes,
  calculateW4Plan,
  estimatePayrollFedWithholding,
  getTaxYearConfig,
} from '../src/js/taxEngine.js';
import { solveBalancerShifts, solveSoloFacilityShifts } from '../src/js/goalSolver.js';
import { DEFAULT_FACILITIES } from '../src/js/constants.js';

function approx(actual, expected, tol = 1.0, label = '') {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected).toFixed(2)})`
  );
}

console.log('Running NetPayLog tax engine & goal solver tests...\n');

// 1. 2026 MFJ exact bracket test ($280,000 gross, standard deduction $32,200, FL 0% state)
{
  const res = calculateTaxes({ grossIncome: 280000, taxYear: 2026 });
  // Taxable income = 280,000 - 32,200 = 247,800
  // 10%: 24,800 * 0.10 = 2,480
  // 12%: (100,800 - 24,800) * 0.12 = 76,000 * 0.12 = 9,120 (cum 11,600)
  // 22%: (211,400 - 100,800) * 0.22 = 110,600 * 0.22 = 24,332 (cum 35,932)
  // 24%: (247,800 - 211,400) * 0.24 = 36,400 * 0.24 = 8,736 (total 44,668)
  approx(res.taxableIncome, 247800, 0.01, '2026 taxableIncome');
  approx(res.federalTax, 44668, 0.5, '2026 federalTax');
  // Social Security capped at $184,500 * 6.2% = $11,439
  approx(res.socialSecurity, 184500 * 0.062, 0.01, '2026 SS cap');
  // Medicare: 280,000 * 1.45% = 4,060 + (280,000 - 250,000) * 0.9% = 270 -> 4,330
  approx(res.baseMedicare, 4060, 0.01, '2026 baseMedicare');
  approx(res.additionalMedicare, 270, 0.01, '2026 additionalMedicare');
  approx(res.totalTaxes, 44668 + 11439 + 4330, 0.5, '2026 totalTaxes');
  approx(res.netTakeHome, 280000 - (44668 + 11439 + 4330), 0.5, '2026 netTakeHome');
  assert.equal(res.marginalRate, 0.24);
  console.log('✓ 2026 MFJ brackets, SS cap ($184.5k), & Add’l Medicare verified');
}

// 2. 2027 MFJ exact bracket test ($280,000 gross, standard deduction $33,200, SS cap $192,300)
{
  const res = calculateTaxes({ grossIncome: 280000, taxYear: 2027 });
  const cfg = getTaxYearConfig(2027);
  assert.equal(cfg.standardDeductionMfj, 33200);
  assert.equal(cfg.ssWageBase, 192300);
  // Taxable = 280,000 - 33,200 = 246,800
  // 10%: 25,600 * 0.10 = 2,560
  // 12%: (104,050 - 25,600) * 0.12 = 78,450 * 0.12 = 9,414 (cum 11,974)
  // 22%: (218,250 - 104,050) * 0.22 = 114,200 * 0.22 = 25,124 (cum 37,098)
  // 24%: (246,800 - 218,250) * 0.24 = 28,550 * 0.24 = 6,852 (total 43,950)
  approx(res.federalTax, 43950, 0.5, '2027 federalTax');
  approx(res.socialSecurity, 192300 * 0.062, 0.01, '2027 SS cap');
  console.log('✓ 2027 MFJ brackets & SS cap ($192.3k) verified');
}

// 3. Multi-employer excess Social Security withholding notice
{
  const res = calculateTaxes({
    grossIncome: 270000,
    taxYear: 2026,
    grossByEmployer: { oviedo: 90000, osceola: 90000, va: 90000 },
  });
  // Total withheld across 3 EINs = 270,000 * 6.2% = 16,740
  // Single cap liability = 184,500 * 6.2% = 11,439
  // Excess credit = 5,301
  approx(res.excessSsCredit, 5301, 0.5, 'Multi-employer excess SS credit');
  console.log('✓ Multi-employer excess Social Security credit verified ($5,301)');
}

// 4. Deductions: 401k (Fed only), HSA/Health (Fed + FICA), Roth (cash only)
{
  const base = calculateTaxes({ grossIncome: 260000, taxYear: 2026 });
  const with401k = calculateTaxes({
    grossIncome: 260000,
    taxYear: 2026,
    taxSettings: { preTax401k: 24500 },
  });
  // 401k does NOT lower FICA
  approx(with401k.totalFica, base.totalFica, 0.01, '401k leaves FICA unchanged');
  // 401k DOES lower federal tax by 24,500 * 24% (above $211,400 threshold? Wait: taxable was 227,800 -> 16,400@24% + 8,100@22%)
  approx(base.federalTax - with401k.federalTax, 16400 * 0.24 + 8100 * 0.22, 0.5, '401k Fed tax savings');

  const withHsa = calculateTaxes({
    grossIncome: 260000,
    taxYear: 2026,
    taxSettings: { preTaxHsa: 8750 },
  });
  // HSA IS Section 125 -> lowers Medicare (1.45% + 0.9% over $250k!)
  approx(base.totalMedicare - withHsa.totalMedicare, 8750 * 0.0235, 0.5, 'HSA lowers Medicare + Add’l');

  const withRoth = calculateTaxes({
    grossIncome: 260000,
    taxYear: 2026,
    taxSettings: { postTaxRoth: 10000 },
  });
  approx(withRoth.totalTaxes, base.totalTaxes, 0.01, 'Roth does not change taxes');
  approx(base.netTakeHome - withRoth.netTakeHome, 10000, 0.01, 'Roth reduces cash take-home by $10k');
  console.log('✓ Pre-tax 401(k), Section 125 HSA, and post-tax Roth mechanics verified');
}

// 5. Coupled Goal Solver: hitting $200,000 after taxes & inverse slider coupling
{
  const highVa = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 40 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: {},
  });

  const lowVa = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 15 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: {},
  });

  assert.ok(highVa.netAtCeil >= 200000, 'highVa plan must meet $200k net');
  assert.ok(lowVa.netAtCeil >= 200000, 'lowVa plan must meet $200k net');
  assert.ok(lowVa.ceil > highVa.ceil, 'Reducing VA shifts must increase Osceola balancer shifts');
  console.log(`✓ Coupled solver: VA=40 → Osceola=${highVa.ceil} shifts (${highVa.netAtCeil.toFixed(0)} net); VA=15 → Osceola=${lowVa.ceil} shifts (${lowVa.netAtCeil.toFixed(0)} net)`);

  // Solo comparison summary
  for (const f of DEFAULT_FACILITIES) {
    const solo = solveSoloFacilityShifts({
      targetNet: 200000,
      facilityId: f.id,
      facilities: DEFAULT_FACILITIES,
      taxYear: 2026,
      taxSettings: {},
    });
    assert.ok(solo.netAtCeil >= 200000);
    console.log(`  Solo 100% ${f.shortName}: ${solo.ceil} shifts (${solo.ceil * f.shiftHours} hrs) → $${Math.round(solo.netAtCeil).toLocaleString()} net`);
  }
}

// 6. Dynamic future tax year (2028 falls back to 2027 IRS brackets with isEstimated=true)
{
  const y2028 = calculateTaxes({ grossIncome: 280000, taxYear: 2028 });
  const y2027 = calculateTaxes({ grossIncome: 280000, taxYear: 2027 });
  assert.equal(y2028.taxYear, 2028);
  assert.equal(y2028.isEstimated, true);
  assert.equal(y2028.basedOnYear, 2027);
  approx(y2028.netTakeHome, y2027.netTakeHome, 0.01, '2028 est matches 2027 brackets');
  console.log('✓ Dynamic future year (2028 est. using 2027 IRS brackets) verified');
}

// 7. Child Tax Credit (2026: $2,200/kid, 2027: $2,300/kid, MFJ phase-out > $400k at $50/$1k)
{
  const base26 = calculateTaxes({ grossIncome: 280000, taxYear: 2026 });
  const twoKids26 = calculateTaxes({ grossIncome: 280000, taxYear: 2026, taxSettings: { numKids: 2 } });
  approx(twoKids26.childTaxCredit, 4400, 0.01, '2026 CTC 2 kids');
  approx(base26.federalTax - twoKids26.federalTax, 4400, 0.01, '2026 Fed tax reduced by $4,400');

  const twoKids27 = calculateTaxes({ grossIncome: 280000, taxYear: 2027, taxSettings: { numKids: 2 } });
  approx(twoKids27.childTaxCredit, 4600, 0.01, '2027 CTC 2 kids');

  // Phase-out check: $450,000 AGI with 2 kids in 2026 -> $4,400 - (50 * $50) = $1,900
  const phase26 = calculateTaxes({ grossIncome: 450000, taxYear: 2026, taxSettings: { numKids: 2 } });
  approx(phase26.ctcPhaseoutReduction, 2500, 0.01, '2026 CTC phase-out at $450k');
  approx(phase26.childTaxCredit, 1900, 0.01, '2026 CTC after phase-out at $450k');
  console.log('✓ 2026 ($2,200) & 2027 ($2,300) Child Tax Credit + $400k phase-out verified');
}

// 8. Brokerage Dividends (1099-DIV): qualified 0%/15%/20% stacking, non-qualified ordinary, 3.8% NIIT, DRIP toggle
{
  // 2026: $280k W-2 + $10k qualified dividends (AGI $290k > $250k NIIT threshold)
  const base = calculateTaxes({ grossIncome: 280000, taxYear: 2026 });
  const qualDrip = calculateTaxes({
    grossIncome: 280000,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 10000, dividendsReinvested: true },
  });
  approx(qualDrip.qualifiedDivTax, 1500, 0.01, '2026 qual div 15% tax');
  approx(qualDrip.niitOnDividends, 380, 0.01, '2026 qual div 3.8% NIIT');
  approx(qualDrip.dividendTaxBill, 1880, 0.01, '2026 total qual div tax bill');
  approx(base.totalFica, qualDrip.totalFica, 0.01, 'Dividends exempt from FICA');
  approx(base.netTakeHome - qualDrip.netTakeHome, 1880, 0.01, 'DRIP subtracts only tax bill from cash net');
  approx(qualDrip.totalKeepIncludingSavings - base.totalKeepIncludingSavings, 8120, 0.01, 'DRIP principal kept in wealth');

  // Same dividends paid in cash (not reinvested)
  const qualCash = calculateTaxes({
    grossIncome: 280000,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 10000, dividendsReinvested: false },
  });
  approx(qualCash.netTakeHome - base.netTakeHome, 8120, 0.01, 'Cash divs add $10k - $1,880 to netTakeHome');

  // 0% qualified dividend bracket & $0 NIIT below $250k MAGI (2026 cap $98,900)
  const lowIncome = calculateTaxes({
    grossIncome: 110000,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 10000, dividendsReinvested: true },
  });
  // Ordinary taxable = 110,000 - 32,200 = 77,800; + 10,000 = 87,800 <= 98,900 -> 0% LTCG rate, $0 NIIT
  approx(lowIncome.qualifiedDivTax, 0, 0.01, '0% qual div bracket below $98,900');
  approx(lowIncome.niitTax, 0, 0.01, '$0 NIIT below $250k MAGI');
  approx(lowIncome.dividendTaxBill, 0, 0.01, '$0 total tax bill at 0% + no NIIT');

  // Non-qualified dividends taxed at marginal ordinary bracket (24%) + 3.8% NIIT
  const nonQual = calculateTaxes({
    grossIncome: 280000,
    taxYear: 2026,
    taxSettings: { nonQualifiedDividends: 10000, dividendsReinvested: true },
  });
  approx(nonQual.nonQualifiedDivTax, 2400, 0.01, '2026 non-qual div at 24% ordinary');
  approx(nonQual.niitOnDividends, 380, 0.01, '2026 non-qual div 3.8% NIIT');
  approx(nonQual.dividendTaxBill, 2780, 0.01, '2026 non-qual div total bill');
  approx(base.netTakeHome - nonQual.netTakeHome, 2780, 0.01, 'DRIP non-qual subtracts exact $2,780 bill');

  // 2027 qualified dividend 0% cap check ($102,100)
  const y27Cap = calculateTaxes({
    grossIncome: 130000,
    taxYear: 2027,
    taxSettings: { qualifiedDividends: 10000, dividendsReinvested: true },
  });
  // 2027 ordinary taxable = 130,000 - 33,200 = 96,800; 5,300 at 0%, 4,700 at 15% = $705
  approx(y27Cap.qualifiedDivTax, 4700 * 0.15, 0.01, '2027 qual div straddling $102,100 cap');
  approx(y27Cap.qualDivSlices.zeroSlice, 5300, 0.01, '2027 qual div 0% slice');
  approx(y27Cap.qualDivSlices.fifteenSlice, 4700, 0.01, '2027 qual div 15% slice');
  assert.equal(y27Cap.qualDivBracketsMfj.zeroUpTo, 102100);
  approx(y27Cap.niitTax, 0, 0.01, '2027 $0 NIIT below $250k');

  // 2026 20% qualified dividend bracket check (above $613,700)
  const highInc = calculateTaxes({
    grossIncome: 645900,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 10000, dividendsReinvested: true },
  });
  // Ordinary taxable = 645,900 - 32,200 = 613,700 -> full $10k at 20% = $2,000 + $380 NIIT
  approx(highInc.qualifiedDivTax, 2000, 0.01, '2026 qual div 20% bracket above $613,700');
  approx(highInc.niitOnDividends, 380, 0.01, '2026 high income 3.8% NIIT');

  // Goal solver increases required shifts to cover reinvested dividend tax bill
  const goalNoDiv = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 20 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: {},
  });
  const goalWithDrip = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 20 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 20000, nonQualifiedDividends: 10000, dividendsReinvested: true },
  });
  assert.ok(goalWithDrip.exact > goalNoDiv.exact, 'Reinvested dividends must raise exact balancer shifts needed');
  assert.ok(goalWithDrip.netAtCeil >= 200000, 'Goal plan with DRIP must still meet $200k cash net');

  // Partial DRIP: $40k qual div with 37.5% taken as cash ($15k cash, $25k reinvested)
  const partial = calculateTaxes({
    grossIncome: 280000,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 40000, dividendCashPct: 37.5 },
  });
  approx(partial.cashDividends, 15000, 0.01, 'Partial DRIP cash dividends');
  approx(partial.reinvestedDividends, 25000, 0.01, 'Partial DRIP reinvested dividends');
  approx(partial.dividendTaxBill, 40000 * 0.15 + 40000 * 0.038, 0.01, '100% of dividends still taxed');
  approx(partial.netTakeHome - base.netTakeHome, 15000 - partial.dividendTaxBill, 0.01, 'Cash net adds cash portion minus full tax bill');
  approx(partial.totalKeepIncludingSavings - base.totalKeepIncludingSavings, 40000 - partial.dividendTaxBill, 0.01, 'Kept wealth includes both cash and reinvested divs');

  const goalWithPartialCash = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 20 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 40000, dividendCashPct: 50 },
  });
  const goalWithFullDrip40k = solveBalancerShifts({
    targetNet: 200000,
    counts: { oviedo: 20, osceola: 0, va: 20 },
    balancerId: 'osceola',
    facilities: DEFAULT_FACILITIES,
    taxYear: 2026,
    taxSettings: { qualifiedDividends: 40000, dividendCashPct: 0 },
  });
  assert.ok(goalWithPartialCash.exact < goalWithFullDrip40k.exact, 'Living off 50% of dividends must reduce shifts needed');
  console.log('✓ Brokerage dividends (0%/15%/20% stacking, non-qual ordinary, 3.8% NIIT, partial DRIP & goal solver) verified');
}

// 9. Total W-2 & Form W-4 Step 4(c) planner (Pub 15-T annualization, part-year VA, Shelby, Add'l Medicare shortfall)
{
  // Full-year MFJ Pub 15-T matches exact MFJ bracket calculation
  const fullMfj = estimatePayrollFedWithholding({
    taxableWages: 280000,
    filing: 'mfj',
    payFreq: 26,
    taxYear: 2026,
  });
  approx(fullMfj, 44668, 0.5, '2026 full-year MFJ Pub 15-T matches brackets');

  // Part-year VA: $40,000 over 4 biweekly paychecks ($10k/check => $260k annualized!)
  const partYearVa = estimatePayrollFedWithholding({
    taxableWages: 40000,
    filing: 'mfj',
    payFreq: 26,
    paychecks: 4,
    taxYear: 2026,
  });
  const ann260 = estimatePayrollFedWithholding({
    taxableWages: 260000,
    filing: 'mfj',
    payFreq: 26,
    taxYear: 2026,
  });
  approx(partYearVa, (ann260 / 26) * 4, 0.5, 'Part-year VA annualizes per paycheck');

  // Multi-W-2 plan: HCA $190k + VA shifts $15k + extraVaW2 $15k + Shelby $120k (none > $200k individually!)
  const taxRes = calculateTaxes({
    grossIncome: 205000,
    taxYear: 2027,
    taxSettings: {
      spouseGrossW2: 120000,
      extraVaW2: 15000,
      qualifiedDividends: 20000,
      preTax401k: 25500,
    },
    grossByEmployer: { fser_shared: 190000, va: 30000 },
  });
  assert.equal(taxRes.primaryGross, 220000, 'primaryGross includes extraVaW2');
  const w4Plan = calculateW4Plan({
    taxResult: taxRes,
    hcaGross: 190000,
    vaShiftGross: 15000,
    extraVaW2: 15000,
    w4: {
      hcaFiling: 'mfj',
      hcaPayFreq: 26,
      hcaRemainingPaychecks: 26,
      vaFiling: 'mfj',
      vaPayFreq: 26,
      vaPaychecks: 4,
      shelbyFiling: 'mfj',
      shelbyPayFreq: 26,
    },
    taxYear: 2027,
  });
  approx(w4Plan.totalW2Gross, 340000, 0.01, 'Total W-2 gross combines HCA + VA + extraVaW2 + Shelby');
  // Combined Medicare wages = 220k + 120k = 340k -> Add'l Med tax = (340k - 250k) * 0.9% = $810; no single W-2 > $200k!
  approx(w4Plan.addlMedicareShortfall, 810, 0.5, 'Add’l Medicare shortfall when no single W-2 exceeds $200k');
  assert.ok(w4Plan.annualGap > 0, 'Combined MFJ W-2s with default MFJ W-4s must detect under-withholding');
  assert.equal(w4Plan.extraPerHcaPaycheck, Math.ceil(w4Plan.annualGap / 26), 'Step 4(c) rounded up per HCA check');

  // Custom Box 2 override replaces auto estimate
  const overridden = calculateW4Plan({
    taxResult: taxRes,
    hcaGross: 190000,
    vaShiftGross: 15000,
    extraVaW2: 15000,
    w4: {
      vaEmpWithheldOverride: 3000,
      vaWithheldOverride: 2000,
      shelbyWithheldOverride: 20000,
      hcaRemainingPaychecks: 20,
    },
    taxYear: 2027,
  });
  approx(overridden.vaEmp.withheld, 3000, 0.01, 'VA Regular Box 2 override applied');
  approx(overridden.va.withheld, 2000, 0.01, 'VA Fee Basis Box 2 override applied');
  approx(overridden.shelby.withheld, 20000, 0.01, 'Shelby Box 2 override applied');
  assert.equal(overridden.extraPerHcaPaycheck, overridden.annualGap > 0 ? Math.ceil(overridden.annualGap / 20) : 0);

  // vaFeeSeparateEin: combined VA > $200k triggers employer Add'l Medicare withholding only when same EIN
  const highVaTax = calculateTaxes({
    grossIncome: 120000,
    taxYear: 2027,
    taxSettings: { extraVaW2: 120000, spouseGrossW2: 60000 },
  });
  const vaSeparate = calculateW4Plan({
    taxResult: highVaTax,
    hcaGross: 0,
    vaShiftGross: 120000,
    extraVaW2: 120000,
    w4: { vaFeeSeparateEin: true },
    taxYear: 2027,
  });
  const vaCombined = calculateW4Plan({
    taxResult: highVaTax,
    hcaGross: 0,
    vaShiftGross: 120000,
    extraVaW2: 120000,
    w4: { vaFeeSeparateEin: false },
    taxYear: 2027,
  });
  approx(vaSeparate.estAddlMedWithheld, 0, 0.01, 'Separate VA EINs each under $200k withhold $0 Add’l Med');
  approx(vaCombined.estAddlMedWithheld, 40000 * 0.009, 0.01, 'Combined VA EIN ($240k) withholds 0.9% on $40k');
  assert.ok(vaSeparate.addlMedicareShortfall > vaCombined.addlMedicareShortfall);
  console.log('✓ Total W-2 & Form W-4 Step 4(c) planner (4 W-2s, separate VA EINs, Pub 15-T, Add’l Med gap & overrides) verified');
}

console.log('\nAll tests passed!');
