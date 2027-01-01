/**
 * NetPayLog — Main Application Controller
 *
 * Modular Vanilla JS application with:
 * - Zero-jank live coupled sliders for the $200k after-tax goal tracker
 * - Exact 2026 & 2027 IRS Married Filing Jointly W-2 tax engine
 * - Full shift logger (table + monthly calendar + Google Calendar sync)
 * - Automatic Cloudflare D1 sync with Gmail OAuth + seamless localStorage preview mode
 */

import { DataClient } from './storage.js';
import { calculateTaxes, calculateW4Plan, getTaxYearConfig } from './taxEngine.js';
import {
  solveBalancerShifts,
  solveSoloFacilityShifts,
  computeEmployerMap,
  sumShiftGross,
} from './goalSolver.js';
import { buildSampleShifts, createDefaultSettings } from './constants.js';
import { usd, usdExact, pct, num1, num0, formatShortDate, formatMonthYear, todayIso, esc } from './format.js';

const client = new DataClient();

const DEFAULT_START_YEAR = Math.min(2040, Math.max(2020, new Date().getFullYear()));
const HIDDEN_YEARS_KEY = 'netpaylog_hidden_years';
const ACTIVE_YEAR_KEY = 'netpaylog_active_year';

function readHiddenYears() {
  try {
    const arr = JSON.parse(localStorage.getItem(HIDDEN_YEARS_KEY) || '[]');
    return Array.isArray(arr) ? arr.map(Number).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function readInitialTaxYear(hiddenYears = []) {
  const hidden = new Set(hiddenYears);
  let savedYear = null;
  try {
    const raw = Number(localStorage.getItem(ACTIVE_YEAR_KEY));
    if (Number.isInteger(raw) && raw >= 2020 && raw <= 2040) savedYear = raw;
  } catch {}
  const candidates = [savedYear, DEFAULT_START_YEAR, 2027, 2026].filter(Boolean);
  for (const y of candidates) {
    if (!hidden.has(y)) return y;
  }
  return savedYear || DEFAULT_START_YEAR;
}

const initialHiddenYears = readHiddenYears();
const initialTaxYear = readInitialTaxYear(initialHiddenYears);

const state = {
  ready: false,
  previewAuthScreen: false,
  activeTab: 'overview', // 'overview' | 'shifts' | 'calendar' | 'taxes'
  taxViewSource: 'logged', // 'logged' | 'plan'
  taxYear: initialTaxYear,
  availableYears: [2026, 2027],
  hiddenYears: initialHiddenYears,
  shifts: [],
  settings: createDefaultSettings(initialTaxYear),
  filters: {
    facility: 'all',
    status: 'all',
    search: '',
  },
  calMonth: new Date().getMonth(), // 0..11
  menuOpen: false,
  modal: null, // { type: 'shift'|'calendar-sync', data }
  calendarConfig: { feeds: [], googleCalendars: [], rules: [], lastSyncedAt: null, googleConnected: false },
  googleCalList: null,
  googleCalError: '',
  googleCalLoading: false,
  syncBusy: false,
  syncReport: null,
  theme: localStorage.getItem('netpaylog_theme') || 'light',
};

let settingsSaveTimer = null;

/* ---------------- Theme ---------------- */

function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  try {
    localStorage.setItem('netpaylog_theme', theme);
  } catch {}
}

/* ---------------- Toast ---------------- */

function toast(message) {
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    document.body.appendChild(stack);
  }
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => el.remove(), 220);
  }, 2600);
}

/* ---------------- Aggregations ---------------- */

function getFacility(id) {
  return state.settings.facilities.find((f) => f.id === id) || state.settings.facilities[0];
}

function shiftGross(s) {
  return (Number(s.hours) || 0) * (Number(s.hourlyRate) || 0) + (Number(s.differential) || 0);
}

function isTimeAndHalfShift(s) {
  const base = (Number(s.hours) || 0) * (Number(s.hourlyRate) || 0);
  const diff = Number(s.differential) || 0;
  return base > 0 && diff > 0 && Math.abs(diff - base * 0.5) < 0.05;
}

function computeLoggedStats() {
  const byFacility = {};
  for (const f of state.settings.facilities) {
    byFacility[f.id] = {
      completedCount: 0,
      completedHours: 0,
      completedGross: 0,
      scheduledCount: 0,
      scheduledHours: 0,
      scheduledGross: 0,
      totalCount: 0,
      totalHours: 0,
      totalGross: 0,
    };
  }

  let completedCount = 0;
  let completedHours = 0;
  let completedGross = 0;
  let scheduledCount = 0;
  let scheduledHours = 0;
  let scheduledGross = 0;
  const totalCounts = {};
  const extraByFacility = {};

  for (const s of state.shifts) {
    const g = shiftGross(s);
    const hrs = Number(s.hours) || 0;
    const fId = byFacility[s.facilityId] ? s.facilityId : state.settings.facilities[0].id;
    byFacility[fId].totalCount += 1;
    byFacility[fId].totalHours += hrs;
    byFacility[fId].totalGross += g;
    totalCounts[fId] = (totalCounts[fId] || 0) + 1;
    extraByFacility[fId] = (extraByFacility[fId] || 0) + (Number(s.differential) || 0);

    if (s.status === 'completed') {
      completedCount += 1;
      completedHours += hrs;
      completedGross += g;
      byFacility[fId].completedCount += 1;
      byFacility[fId].completedHours += hrs;
      byFacility[fId].completedGross += g;
    } else {
      scheduledCount += 1;
      scheduledHours += hrs;
      scheduledGross += g;
      byFacility[fId].scheduledCount += 1;
      byFacility[fId].scheduledHours += hrs;
      byFacility[fId].scheduledGross += g;
    }
  }

  const totalGross = completedGross + scheduledGross;
  const totalHours = completedHours + scheduledHours;
  const totalCount = completedCount + scheduledCount;

  // Employer gross map (accounts for real logged shifts including differentials)
  const employerGrossAll = {};
  const combineSameEin = Boolean(state.settings.tax.oviedoOsceolaSameEin);
  for (const f of state.settings.facilities) {
    const key =
      combineSameEin && (f.id === 'oviedo' || f.id === 'osceola')
        ? 'fser_shared'
        : f.employerGroup || f.id;
    employerGrossAll[key] = (employerGrossAll[key] || 0) + byFacility[f.id].totalGross;
  }
  const extraVa = Math.max(0, Number(state.settings.tax.extraVaW2) || 0);
  if (extraVa > 0) {
    const vaEmpKey = state.settings.w4?.vaFeeSeparateEin !== false ? 'va_emp' : 'va';
    employerGrossAll[vaEmpKey] = (employerGrossAll[vaEmpKey] || 0) + extraVa;
  }

  const taxAll = calculateTaxes({
    grossIncome: totalGross,
    taxYear: state.taxYear,
    taxSettings: state.settings.tax,
    grossByEmployer: employerGrossAll,
  });

  const taxCompleted = calculateTaxes({
    grossIncome: completedGross,
    taxYear: state.taxYear,
    taxSettings: state.settings.tax,
  });

  return {
    byFacility,
    totalCounts,
    extraByFacility,
    completedCount,
    completedHours,
    completedGross,
    scheduledCount,
    scheduledHours,
    scheduledGross,
    totalCount,
    totalHours,
    totalGross,
    taxAll,
    taxCompleted,
  };
}

function getGoalBase(logged) {
  const mode = state.settings.goal.mode || 'total_year';
  const baseByFacility = {};
  for (const f of state.settings.facilities) {
    if (mode === 'remaining_after_completed') {
      baseByFacility[f.id] = logged.byFacility[f.id].completedCount;
    } else if (mode === 'remaining_after_all') {
      baseByFacility[f.id] = logged.byFacility[f.id].totalCount;
    } else {
      baseByFacility[f.id] = 0;
    }
  }

  const baseGross =
    mode === 'remaining_after_completed'
      ? logged.completedGross
      : mode === 'remaining_after_all'
        ? logged.totalGross
        : 0;

  return { mode, baseGross, baseByFacility };
}

function computeGoalSnapshot(logged) {
  const facilities = state.settings.facilities;
  const goal = state.settings.goal;
  const balancerId = facilities.some((f) => f.id === goal.balancerId)
    ? goal.balancerId
    : facilities[1]?.id || facilities[0].id;
  goal.balancerId = balancerId;

  const { mode, baseGross, baseByFacility } = getGoalBase(logged);
  const combineSameEin = Boolean(state.settings.tax.oviedoOsceolaSameEin);

  const planCounts = {};
  for (const f of facilities) {
    planCounts[f.id] = Math.max(0, Math.round(Number(goal.planShifts[f.id]) || 0));
  }

  // Solve balancer facility against exact IRS MFJ tax engine
  const solved = solveBalancerShifts({
    targetNet: Number(goal.targetNet) || 200000,
    counts: planCounts,
    balancerId,
    facilities,
    taxYear: state.taxYear,
    taxSettings: state.settings.tax,
    baseGross,
    baseByFacility,
    combineSameEin,
  });

  planCounts[balancerId] = solved.ceil;
  goal.planShifts[balancerId] = solved.ceil;

  const totalCountsCombined = {};
  for (const f of facilities) {
    totalCountsCombined[f.id] = (baseByFacility[f.id] || 0) + (planCounts[f.id] || 0);
  }

  const planGross = sumShiftGross(planCounts, facilities, baseGross);
  const grossByEmp = computeEmployerMap(totalCountsCombined, facilities, combineSameEin);
  const extraVa = Math.max(0, Number(state.settings.tax.extraVaW2) || 0);
  if (extraVa > 0) {
    const vaEmpKey = state.settings.w4?.vaFeeSeparateEin !== false ? 'va_emp' : 'va';
    grossByEmp[vaEmpKey] = (grossByEmp[vaEmpKey] || 0) + extraVa;
  }
  const taxPlan = calculateTaxes({
    grossIncome: planGross,
    taxYear: state.taxYear,
    taxSettings: state.settings.tax,
    grossByEmployer: grossByEmp,
  });

  const planTotalShifts = facilities.reduce((acc, f) => acc + (planCounts[f.id] || 0), 0);
  const planTotalHours = facilities.reduce(
    (acc, f) => acc + (planCounts[f.id] || 0) * f.shiftHours,
    0
  );

  // Solo comparison (if you worked 100% of remaining/annual shifts at one site)
  const solo = facilities.map((f) => {
    const s = solveSoloFacilityShifts({
      targetNet: Number(goal.targetNet) || 200000,
      facilityId: f.id,
      facilities,
      taxYear: state.taxYear,
      taxSettings: state.settings.tax,
      baseGross,
      baseByFacility,
      combineSameEin,
    });
    return {
      facility: f,
      shifts: s.ceil,
      exact: s.exact,
      hours: s.ceil * f.shiftHours,
      status: s.status,
    };
  });

  return {
    mode,
    baseGross,
    baseByFacility,
    balancerId,
    planCounts,
    solved,
    taxPlan,
    planGross,
    planTotalShifts,
    planTotalHours,
    solo,
  };
}

function scheduleSaveSettings() {
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(async () => {
    try {
      await client.saveSettings(state.taxYear, state.settings);
    } catch (err) {
      toast('Could not save settings');
      console.error(err);
    }
  }, 260);
}

/* ---------------- Bootstrap ---------------- */

function saveHiddenYears() {
  try {
    localStorage.setItem(HIDDEN_YEARS_KEY, JSON.stringify(state.hiddenYears));
  } catch {}
}

function getVisibleYears() {
  const hidden = new Set(state.hiddenYears);
  const visible = state.availableYears.filter((y) => !hidden.has(y) || y === state.taxYear);
  if (visible.length === 0) return [state.taxYear];
  return visible.sort((a, b) => a - b);
}

function mergeYears(extraYears = []) {
  const set = new Set([...state.availableYears, ...extraYears, state.taxYear]);
  state.availableYears = Array.from(set)
    .map(Number)
    .filter((y) => Number.isInteger(y) && y >= 2020 && y <= 2040)
    .sort((a, b) => a - b);
}

function saveActiveYear(year) {
  try {
    if (Number.isInteger(year) && year >= 2020 && year <= 2040) {
      localStorage.setItem(ACTIVE_YEAR_KEY, String(year));
    }
  } catch {}
}

async function loadYear(year) {
  state.taxYear = year;
  if (!state.hiddenYears.includes(year)) {
    saveActiveYear(year);
  }
  const data = await client.bootstrap(year);
  state.shifts = data.shifts;
  state.settings = data.settings;
  mergeYears(data.years || []);
  render();
}

async function init() {
  applyTheme(state.theme);
  await client.checkAuth();
  if (client.authInfo.backendAvailable && !client.authInfo.authenticated) {
    state.previewAuthScreen = true;
    state.ready = true;
    render();
    return;
  }
  await loadYear(state.taxYear);
  if (state.hiddenYears.includes(state.taxYear)) {
    const nextVisible = state.availableYears.find((y) => !state.hiddenYears.includes(y));
    if (nextVisible) {
      await loadYear(nextVisible);
    }
  }
  state.ready = true;
  render();

  // Load calendar config (and quietly auto-sync if the user has enabled Google Calendars or feeds)
  const params = new URLSearchParams(window.location.search);
  const justConnected = params.get('calendar_connected') === '1';
  const calErr = params.get('calendar_error');
  if (justConnected || calErr) {
    window.history.replaceState({}, '', window.location.pathname);
  }
  if (calErr === 'scope_denied') {
    toast('Google Calendar permission was not granted.');
  }

  client
    .getCalendarConfig()
    .then(async (cfg) => {
      state.calendarConfig = {
        feeds: [],
        googleCalendars: [],
        rules: [],
        lastSyncedAt: null,
        googleConnected: false,
        ...(cfg || {}),
      };

      if (justConnected) {
        state.modal = { type: 'calendar-sync', data: {} };
        toast('Google Calendar connected! Select your VA and HCA calendars below.');
        await fetchGoogleCalList();
        render();
        return;
      }

      const hasEnabled =
        client.mode === 'remote' &&
        ((state.calendarConfig.googleCalendars || []).some((c) => c.enabled !== false) ||
          (state.calendarConfig.feeds || []).some((f) => f.enabled !== false));
      if (hasEnabled) {
        const report = await client.syncCalendars(state.taxYear);
        state.shifts = report.shifts;
        state.syncReport = report;
        state.calendarConfig.lastSyncedAt = report.lastSyncedAt;
        if (report.totalMatched > 0) {
          toast(`Synced ${report.totalMatched} shifts from calendar`);
        }
        render();
      }
    })
    .catch(() => {});
}

async function fetchGoogleCalList() {
  if (!state.calendarConfig.googleConnected) return;
  state.googleCalLoading = true;
  state.googleCalError = '';
  try {
    state.googleCalList = await client.listGoogleCalendars();
  } catch (err) {
    state.googleCalError = err?.message || 'Could not load Google Calendars';
  } finally {
    state.googleCalLoading = false;
  }
}

/* ---------------- Rendering: Icons ---------------- */

const ICONS = {
  plus: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  sync: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  sun: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`,
  moon: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`,
  trash: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  download: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>`,
  chevL: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`,
  chevR: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
  lock: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  google: `<svg width="18" height="18" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`,
  x: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
};

/* ---------------- Rendering: Auth / Sign-In Screen ---------------- */

function renderAuthScreen() {
  const { backendAvailable, oauthConfigured, allowlistConfigured, hasDb } = client.authInfo;
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="auth-shell">
      <div class="auth-card">
        <div class="auth-brand">
          <img src="/favicon.svg" alt="NetPayLog" />
          <span>NetPayLog</span>
        </div>
        <h1 class="auth-title">Private W-2 Shift &amp; Tax Tracker</h1>
        <p class="auth-desc">
          Sign in with your approved Gmail account to access your annual shift log, Married Filing Jointly take-home calculator, and after-tax goal planner.
        </p>

        ${
          backendAvailable
            ? `<a href="/auth/google" class="google-btn" id="btn-google-signin">
                 ${ICONS.google}
                 <span>Continue with Google</span>
               </a>`
            : `<button type="button" class="google-btn" id="btn-enter-preview">
                 ${ICONS.google}
                 <span>Sign in with Google (Cloudflare Pages)</span>
               </button>`
        }

        <div class="auth-divider">or</div>
        <button type="button" class="btn" style="width:100%" id="btn-enter-preview">
          ${backendAvailable ? 'Open Local Preview (Browser Storage)' : 'Return to Local Preview'}
        </button>

        <div class="auth-meta-list">
          <div class="auth-meta-row">
            <span>Host Platform</span>
            <span class="pill-ok">Cloudflare Pages + D1</span>
          </div>
          <div class="auth-meta-row">
            <span>D1 Cloud Sync</span>
            <span class="${hasDb ? 'pill-ok' : 'pill-pending'}">
              ${hasDb ? 'DB Binding Active' : 'DB binding pending'}
            </span>
          </div>
          <div class="auth-meta-row">
            <span>Access Control</span>
            <span class="${allowlistConfigured ? 'pill-ok' : 'pill-pending'}">
              ${allowlistConfigured ? 'Allowlist Active' : 'ALLOWED_EMAILS pending'}
            </span>
          </div>
          <div class="auth-meta-row">
            <span>Google OAuth 2.0</span>
            <span class="${oauthConfigured ? 'pill-ok' : 'pill-pending'}">
              ${oauthConfigured ? 'Configured' : 'Secrets pending'}
            </span>
          </div>
        </div>
      </div>
    </div>
  `;

  app.querySelectorAll('#btn-enter-preview').forEach((btn) => {
    btn.addEventListener('click', async () => {
      client.useLocalMode();
      state.previewAuthScreen = false;
      await loadYear(state.taxYear);
    });
  });
}

/* ---------------- Rendering: Main Shell ---------------- */

function render() {
  if (!state.ready) return;
  if (state.previewAuthScreen) {
    renderAuthScreen();
    return;
  }

  const logged = computeLoggedStats();
  const goalSnap = computeGoalSnapshot(logged);
  const app = document.getElementById('app');

  const userEmail = client.user?.email || 'Local Preview';
  const userInitial = (client.user?.name || client.user?.email || 'V').charAt(0).toUpperCase();
  const isRemote = client.mode === 'remote';
  const hasSampleShifts = state.shifts.some((s) => String(s.id).startsWith('sample-'));

  app.innerHTML = `
    <header class="topbar">
      <div class="topbar-inner">
        <a href="#" class="brand" id="brand-home">
          <img src="/favicon.svg" alt="" class="brand-mark" />
          <span class="brand-title">NetPayLog</span>
        </a>

        <nav class="nav-tabs" aria-label="Primary navigation">
          <button type="button" class="nav-tab ${state.activeTab === 'overview' ? 'active' : ''}" data-tab="overview">Overview &amp; Goal</button>
          <button type="button" class="nav-tab ${state.activeTab === 'shifts' ? 'active' : ''}" data-tab="shifts">Shift Log</button>
          <button type="button" class="nav-tab ${state.activeTab === 'calendar' ? 'active' : ''}" data-tab="calendar">Calendar</button>
          <button type="button" class="nav-tab ${state.activeTab === 'taxes' ? 'active' : ''}" data-tab="taxes">Tax &amp; Deductions</button>
          <button type="button" class="nav-tab ${state.activeTab === 'w4' ? 'active' : ''}" data-tab="w4">W-2 &amp; W-4</button>
        </nav>

        <div class="topbar-right">
          <select class="year-select" id="select-tax-year" aria-label="Tax year">
            ${getVisibleYears()
              .map((y) => {
                const yc = getTaxYearConfig(y);
                return `<option value="${y}" ${y === state.taxYear ? 'selected' : ''}>${y}${yc.isEstimated ? ' (est.)' : ''}</option>`;
              })
              .join('')}
            <option value="__add__">+ Add year…</option>
          </select>

          <span class="status-pill ${isRemote ? 'remote' : ''}" title="${isRemote ? 'Synced to private Cloudflare D1 database' : 'Stored locally in this browser until deployed to Cloudflare'}">
            <span class="status-dot"></span>
            <span class="status-text">${isRemote ? 'Synced' : 'Local'}</span>
          </span>

          <button type="button" class="icon-btn" id="btn-theme" title="Toggle light/dark theme" aria-label="Toggle theme">
            ${state.theme === 'dark' ? ICONS.sun : ICONS.moon}
          </button>

          <div class="user-menu-wrap">
            <button type="button" class="avatar-btn" id="btn-user-menu" aria-label="Account menu">
              ${
                client.user?.picture
                  ? `<img src="${esc(client.user.picture)}" alt="" />`
                  : esc(userInitial)
              }
            </button>
            ${
              state.menuOpen
                ? `<div class="dropdown">
                     <div class="dropdown-header">
                       <div class="dropdown-email">${esc(userEmail)}</div>
                       <div class="dropdown-sub">${isRemote ? 'Gmail Allowlist · Cloudflare D1' : 'Browser preview mode'}</div>
                     </div>
                     <button type="button" class="dropdown-item" id="menu-export">${ICONS.download} Export JSON Backup</button>
                     <button type="button" class="dropdown-item" id="menu-auth-preview">${ICONS.lock} ${isRemote ? 'Security Status' : 'Preview Gmail Sign-In'}</button>
                     ${
                       isRemote
                         ? `<button type="button" class="dropdown-item danger" id="menu-signout">Sign Out</button>`
                         : ''
                     }
                   </div>`
                : ''
            }
          </div>
        </div>
      </div>
    </header>

    <main class="main">
      ${
        !isRemote && hasSampleShifts && state.activeTab !== 'taxes'
          ? `<div class="notice info">
               <span><strong>Sample ${state.taxYear} schedule loaded</strong> so you can explore the live tax calculator and sliders right away. Clear it anytime to start entering your real shifts.</span>
               <div style="display:flex;gap:8px;">
                 <button type="button" class="btn btn-sm" id="btn-clear-sample">Clear Sample Shifts</button>
               </div>
             </div>`
          : ''
      }
      ${
        state.activeTab === 'overview'
          ? renderOverviewTab(logged, goalSnap)
          : state.activeTab === 'shifts'
            ? renderShiftsTab(logged)
            : state.activeTab === 'calendar'
              ? renderCalendarTab()
              : state.activeTab === 'taxes'
                ? renderTaxesTab(logged, goalSnap)
                : renderW4Tab(logged, goalSnap)
      }
    </main>

    ${state.modal ? renderModal() : ''}
  `;

  bindEvents(logged, goalSnap);
}

/* ---------------- Tab 1: Overview & Goal ---------------- */

function renderOverviewTab(logged, goalSnap) {
  const targetNet = Number(state.settings.goal.targetNet) || 200000;
  const progressPct = Math.min(100, Math.max(0, (logged.taxAll.netTakeHome / targetNet) * 100));
  const taxForCard = state.taxViewSource === 'plan' ? goalSnap.taxPlan : logged.taxAll;
  const excessAlert =
    taxForCard.excessSsCredit > 1
      ? `<div class="notice warn" style="margin-top:14px;margin-bottom:0;font-size:12.5px;">
           <span><strong>Multi-employer SS note:</strong> Working across distinct W-2 EINs may withhold ~<strong>${usd(taxForCard.excessSsCredit)}</strong> above the ${state.taxYear} Social Security cap (${usd(taxForCard.ssWageBase)}). Your annual tax calculation already uses the true single-cap amount — you claim the excess back on Form 1040 Schedule 3.</span>
         </div>`
      : '';

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${state.taxYear} Take-Home &amp; Goal Planner</h1>
        <p class="page-subtitle">Married Filing Jointly · Florida (0% state tax) · ${logged.taxAll.isEstimated ? `Est. using ${logged.taxAll.basedOnYear} IRS brackets` : `Live IRS ${state.taxYear} brackets`}</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" id="btn-open-sync">${ICONS.sync} Sync Calendars</button>
        <button type="button" class="btn btn-primary" id="btn-open-add">${ICONS.plus} Log Shift</button>
      </div>
    </div>

    <section class="kpi-strip" aria-label="Annual summary">
      <div class="kpi-card hero">
        <span class="kpi-label">Projected Net Take-Home (MFJ)</span>
        <span class="kpi-value">${usd(logged.taxAll.netTakeHome)}</span>
        <span class="kpi-meta">${pct(progressPct / 100, 1)} of ${usd(targetNet)} goal · ${usd(logged.taxAll.netMonthly)}/mo · ${(logged.totalCount / 12).toFixed(1)} shifts/mo</span>
        <div class="kpi-progress"><div class="kpi-progress-fill" style="width:${progressPct.toFixed(1)}%"></div></div>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">Completed Shifts (YTD)</span>
        <span class="kpi-value">${usd(logged.completedGross)}</span>
        <span class="kpi-meta">${logged.completedCount} shifts (${(logged.completedCount / (state.taxYear === new Date().getFullYear() ? Math.max(1, new Date().getMonth() + 1) : 12)).toFixed(1)}/mo) · ${num1(logged.completedHours)} hrs</span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">Scheduled Ahead</span>
        <span class="kpi-value">${usd(logged.scheduledGross)}</span>
        <span class="kpi-meta">${logged.scheduledCount} shifts · ${num1(logged.scheduledHours)} hrs · ${(logged.totalCount / 12).toFixed(1)}/mo total</span>
      </div>

      <div class="kpi-card">
        <span class="kpi-label">Total Tax Rate (Logged)</span>
        <span class="kpi-value">${pct(logged.taxAll.effectiveTaxRate, 1)}</span>
        <span class="kpi-meta">Marginal: ${pct(logged.taxAll.marginalRate, 0)} · ${usd(logged.taxAll.totalTaxes)} taxes</span>
      </div>
    </section>

    <div class="overview-grid">
      ${renderGoalCard(logged, goalSnap)}
      ${renderTaxSummaryCard(taxForCard, excessAlert)}
    </div>

    <section class="fac-mini-grid" aria-label="Facility breakdown">
      ${state.settings.facilities
        .map((f) => {
          const st = logged.byFacility[f.id];
          const perShift = f.hourlyRate * f.shiftHours;
          return `
            <div class="fac-mini">
              <div class="fac-mini-top">
                <span style="display:flex;align-items:center;gap:7px;">
                  <span class="fac-swatch" style="background:${f.color}"></span>
                  ${esc(f.name)}
                </span>
                <span class="mono" style="font-size:11.5px;color:var(--ink-muted)">${usdExact(f.hourlyRate)}/h</span>
              </div>
              <div class="fac-mini-val">${usd(st.totalGross)}</div>
              <div class="fac-mini-counts">
                ${st.completedCount} done · ${st.scheduledCount} scheduled · ${(st.totalCount / 12).toFixed(1)}/mo avg
              </div>
              <div class="fac-mini-counts" style="color:var(--ink-muted);font-size:11.5px;">
                ${num1(st.totalHours)} hrs · ${f.shiftHours}h shift = ${usd(perShift)} gross
              </div>
            </div>
          `;
        })
        .join('')}
    </section>
  `;
}

function renderGoalCard(logged, goalSnap) {
  const goal = state.settings.goal;
  const facilities = state.settings.facilities;
  const targetNet = Number(goal.targetNet) || 200000;
  const totalPlanGross = facilities.reduce(
    (sum, f) => sum + goalSnap.planCounts[f.id] * f.hourlyRate * f.shiftHours,
    0
  );
  const badgeClass =
    goalSnap.solved.status === 'surplus'
      ? 'surplus'
      : goalSnap.solved.status === 'unreachable'
        ? 'short'
        : 'met';
  const badgeText =
    goalSnap.solved.status === 'surplus'
      ? `Already +${usd(goalSnap.solved.surplus)} over goal`
      : goalSnap.solved.status === 'unreachable'
        ? `Short by ${usd(goalSnap.solved.shortfall)}`
        : `+${usd(goalSnap.taxPlan.netTakeHome - targetNet)} over target`;

  const modeSubtext =
    goalSnap.mode === 'remaining_after_completed'
      ? `Additional shifts on top of ${logged.completedCount} completed (${usd(logged.completedGross)} gross)`
      : goalSnap.mode === 'remaining_after_all'
        ? `Extra shifts on top of all ${logged.totalCount} logged shifts (${usd(logged.totalGross)} gross)`
        : `Full calendar year mix from scratch`;

  // Compute approximate max slider bound (adapts if user sets a high goal like $400k)
  const sliderMax = Math.max(120, Math.ceil((targetNet / 1600) * 1.15 / 10) * 10);

  return `
    <section class="surface card-pad" id="goal-card">
      <div class="card-title-row">
        <div>
          <h2 class="card-title">Goal Tracker &amp; Shift Mix Solver</h2>
          <p class="card-desc">${esc(modeSubtext)}</p>
        </div>
        <div class="goal-header-controls">
          <div class="target-input-wrap" title="After-tax take-home goal">
            <span class="target-prefix">$</span>
            <input type="number" id="input-goal-target" class="target-input" step="5000" min="10000" max="2000000" value="${targetNet}" aria-label="Target after-tax income" />
          </div>
          <div class="segmented" role="group" aria-label="Goal quick presets">
            ${[150000, 200000, 250000]
              .map(
                (amt) =>
                  `<button type="button" class="seg-btn ${targetNet === amt ? 'active' : ''}" data-goal-preset="${amt}">$${amt / 1000}k</button>`
              )
              .join('')}
          </div>
        </div>
      </div>

      <div style="margin-bottom:14px;">
        <div class="segmented" role="group" aria-label="Planning mode">
          <button type="button" class="seg-btn ${goalSnap.mode === 'total_year' ? 'active' : ''}" data-goal-mode="total_year">Full Year Plan</button>
          <button type="button" class="seg-btn ${goalSnap.mode === 'remaining_after_completed' ? 'active' : ''}" data-goal-mode="remaining_after_completed">Remaining After Completed</button>
          <button type="button" class="seg-btn ${goalSnap.mode === 'remaining_after_all' ? 'active' : ''}" data-goal-mode="remaining_after_all">Beyond All Scheduled</button>
        </div>
      </div>

      <div class="goal-status-bar">
        <div>
          <div class="section-label">Plan Net Take-Home</div>
          <div class="goal-net-figure" id="goal-net-figure">${usd(goalSnap.taxPlan.netTakeHome)}</div>
        </div>
        <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
          <span class="goal-badge ${badgeClass}" id="goal-badge">${badgeText}</span>
          <span class="kpi-meta" id="goal-totals-meta">
            ${goalSnap.planTotalShifts} shifts · ${num0(goalSnap.planTotalHours)} hrs · ${(goalSnap.planTotalShifts / 12).toFixed(1)}/mo
          </span>
        </div>
      </div>

      <div class="mix-bar-wrap">
        <div class="mix-bar" id="goal-mix-bar">
          ${facilities
            .map((f) => {
              const g = goalSnap.planCounts[f.id] * f.hourlyRate * f.shiftHours;
              const w = totalPlanGross > 0 ? (g / totalPlanGross) * 100 : 0;
              return `<div class="mix-seg" data-mix-seg="${f.id}" style="width:${w.toFixed(2)}%;background:${f.color}"></div>`;
            })
            .join('')}
        </div>
        <div class="mix-legend">
          <div class="legend-items">
            ${facilities
              .map(
                (f) => `<span><span class="legend-dot" style="background:${f.color}"></span>${esc(f.shortName)}</span>`
              )
              .join('')}
          </div>
          <span id="goal-gross-label" class="tabular">Plan gross: <strong>${usd(goalSnap.planGross)}</strong></span>
        </div>
      </div>

      <div class="slider-list">
        ${facilities
          .map((f) => {
            const count = goalSnap.planCounts[f.id];
            const isBalancer = f.id === goalSnap.balancerId;
            const hrs = count * f.shiftHours;
            const gross = hrs * f.hourlyRate;
            const effNetHr = f.hourlyRate * goalSnap.taxPlan.effectiveTotalKeepRate;
            const pctFill = Math.min(100, (count / sliderMax) * 100);
            const exactNote =
              isBalancer && goalSnap.solved.exact > 0 && Math.abs(goalSnap.solved.exact - count) > 0.02
                ? ` (exact: ${goalSnap.solved.exact.toFixed(2)})`
                : '';

            return `
              <div class="slider-row ${isBalancer ? 'is-balancer' : ''}" data-slider-row="${f.id}" style="--row-color:${f.color}">
                <div class="slider-top">
                  <div class="slider-name-group">
                    <span class="fac-swatch" style="background:${f.color}"></span>
                    <div>
                      <div class="fac-name">${esc(f.name)}</div>
                      <div class="fac-rate">${usdExact(f.hourlyRate)}/hr · ${f.shiftHours}h · ${usd(f.hourlyRate * f.shiftHours)}/shift</div>
                    </div>
                  </div>
                  <button type="button" class="role-btn ${isBalancer ? 'active' : ''}" data-set-balancer="${f.id}">
                    ${isBalancer ? 'Auto-Balancing ✓' : 'Set as Auto-Balance'}
                  </button>
                </div>

                <div class="slider-controls">
                  <input
                    type="range"
                    class="range-input"
                    min="0"
                    max="${sliderMax}"
                    step="1"
                    value="${count}"
                    data-shift-slider="${f.id}"
                    style="background:linear-gradient(to right, ${f.color} 0%, ${f.color} ${pctFill}%, var(--bg-subtle) ${pctFill}%, var(--bg-subtle) 100%);"
                    aria-label="${esc(f.name)} shifts"
                  />
                  <div class="stepper">
                    <button type="button" class="step-btn" data-step="-1" data-step-fac="${f.id}" aria-label="Decrease ${esc(f.shortName)}">−</button>
                    <input type="number" class="step-input" min="0" max="500" value="${count}" data-shift-num="${f.id}" aria-label="${esc(f.name)} shift count" />
                    <button type="button" class="step-btn" data-step="1" data-step-fac="${f.id}" aria-label="Increase ${esc(f.shortName)}">+</button>
                  </div>
                </div>

                <div class="slider-meta">
                  <span data-fac-meta-left="${f.id}">
                    <strong>${count} shifts</strong> (${(count / 12).toFixed(1)}/mo)${exactNote} · ${num0(hrs)} hrs · ${usd(gross)} gross
                  </span>
                  <span data-fac-meta-right="${f.id}">
                    Est. <strong>${usdExact(effNetHr)}/hr</strong> net · Logged: ${logged.byFacility[f.id].completedCount} done / ${logged.byFacility[f.id].scheduledCount} sched
                  </span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>

      <div class="goal-footer">
        <span style="font-size:12px;color:var(--ink-muted)">
          Drag any slider down — the <strong>Auto-Balancing</strong> facility automatically rises to hold ${usd(targetNet)} after taxes.
        </span>
        <button type="button" class="btn btn-sm" id="btn-sync-from-logged">Sync from Logged Shifts</button>
      </div>

      <div class="solo-compare" aria-label="Solo facility comparison">
        ${goalSnap.solo
          .map(
            (item) => `
              <div class="solo-tile">
                <div class="solo-tile-name">
                  <span class="fac-swatch" style="background:${item.facility.color};width:8px;height:8px;"></span>
                  If 100% ${esc(item.facility.shortName)}
                </div>
                <div class="solo-tile-num">${item.shifts} shifts</div>
                <div class="solo-tile-sub">${num0(item.hours)} hrs · ${(item.shifts / 12).toFixed(1)}/mo</div>
              </div>
            `
          )
          .join('')}
      </div>
    </section>
  `;
}

function renderTaxSummaryCard(t, extraHtml = '') {
  const cashDenom = t.cashGross || 1;
  const pctSafe = (v) => (t.cashGross > 0 ? Math.max(0, (v / cashDenom) * 100) : 0);

  return `
    <section class="surface card-pad" id="tax-summary-card">
      <div class="card-title-row">
        <div>
          <h2 class="card-title">W-2 Tax Breakdown (MFJ)</h2>
          <p class="card-desc">${t.taxYear} IRS brackets · ${t.useStandardDeduction ? 'Standard' : 'Itemized'} deduction ${usd(t.standardOrItemized)}</p>
        </div>
        <div class="segmented" role="group" aria-label="Tax calculation source">
          <button type="button" class="seg-btn ${state.taxViewSource === 'logged' ? 'active' : ''}" data-tax-src="logged">Logged</button>
          <button type="button" class="seg-btn ${state.taxViewSource === 'plan' ? 'active' : ''}" data-tax-src="plan">Goal Plan</button>
        </div>
      </div>

      <div class="waterfall-bar" title="Where every cash gross dollar goes">
        <div class="wf-seg" style="width:${pctSafe(t.netTakeHome).toFixed(2)}%;background:var(--accent)" title="Net Take-Home"></div>
        <div class="wf-seg" style="width:${pctSafe(t.primaryPreTaxTotal + t.spousePreTax).toFixed(2)}%;background:var(--tax-pretax)" title="Pre-Tax Deductions"></div>
        <div class="wf-seg" style="width:${pctSafe(t.postTaxTotal).toFixed(2)}%;background:var(--tax-posttax)" title="Post-Tax Deductions"></div>
        <div class="wf-seg" style="width:${pctSafe(t.federalTax + (t.niitTax || 0)).toFixed(2)}%;background:var(--tax-fed)" title="Federal Income Tax + NIIT"></div>
        <div class="wf-seg" style="width:${pctSafe(t.totalFica).toFixed(2)}%;background:var(--tax-fica)" title="FICA (SS + Medicare)"></div>
      </div>

      <div class="ledger-rows">
        <div class="ledger-row">
          <span class="ledger-label">Your Gross W-2 Pay</span>
          <span class="ledger-val">${usd(t.primaryGross)}</span>
        </div>
        ${
          t.spouseGross > 0 || t.otherIncome > 0
            ? `<div class="ledger-row">
                 <span class="ledger-label">Spouse / Other Income</span>
                 <span class="ledger-val">${usd(t.spouseGross + t.otherIncome)}</span>
               </div>`
            : ''
        }
        ${
          t.totalDividends > 0
            ? `<div class="ledger-row">
                 <span class="ledger-label">
                   <span>Brokerage Dividends<span class="ledger-sub">${t.reinvestedDividends <= 0 ? 'Paid in cash' : t.cashDividends <= 0 ? 'Reinvested (DRIP) — tax bill only' : `${usd(t.cashDividends)} cash · ${usd(t.reinvestedDividends)} DRIP`} · est. tax ${usd(t.dividendTaxBill)}</span></span>
                 </span>
                 <span class="ledger-val" style="${t.cashDividends <= 0 ? 'color:var(--ink-muted)' : ''}">${usd(t.totalDividends)}</span>
               </div>`
            : ''
        }
        ${
          t.primaryPreTaxTotal + t.spousePreTax > 0
            ? `<div class="ledger-row">
                 <span class="ledger-label">
                   <span class="legend-dot" style="background:var(--tax-pretax);margin:0;"></span>
                   <span>Pre-Tax Deductions<span class="ledger-sub">401(k)/HSA/Health/FSA</span></span>
                 </span>
                 <span class="ledger-val neg">−${usd(t.primaryPreTaxTotal + t.spousePreTax)}</span>
               </div>`
            : ''
        }
        <div class="ledger-row">
          <span class="ledger-label">
            <span>Federal Taxable Income<span class="ledger-sub">AGI ${usd(t.agi)} − ${usd(t.standardOrItemized)} deduction</span></span>
          </span>
          <span class="ledger-val">${usd(t.taxableIncome)}</span>
        </div>
        <div class="ledger-row">
          <span class="ledger-label">
            <span class="legend-dot" style="background:var(--tax-fed);margin:0;"></span>
            <span>Federal Income Tax<span class="ledger-sub">Effective ${pct(t.effectiveFederalRate, 1)} · Marginal ${pct(t.marginalRate, 0)}${t.qualifiedDividends > 0 ? ` · ${usd(t.qualifiedDivTax)} qual. div.` : ''}${t.creditsApplied > 0 ? ` · −${usd(t.creditsApplied)} ${t.childTaxCredit > 0 && t.otherCredits === 0 ? `Child Tax Credit (${t.numKids})` : 'credits'}` : ''}</span></span>
          </span>
          <span class="ledger-val neg">−${usd(t.federalTax)}</span>
        </div>
        ${
          t.niitTax > 0
            ? `<div class="ledger-row">
                 <span class="ledger-label">
                   <span class="legend-dot" style="background:var(--tax-fed);margin:0;opacity:.65;"></span>
                   <span>NIIT (3.8%)<span class="ledger-sub">Net investment income &gt; $250k MAGI</span></span>
                 </span>
                 <span class="ledger-val neg">−${usd(t.niitTax)}</span>
               </div>`
            : ''
        }
        <div class="ledger-row">
          <span class="ledger-label">
            <span class="legend-dot" style="background:var(--tax-fica);margin:0;"></span>
            <span>Social Security (6.2%)<span class="ledger-sub">${t.primarySsCapped ? `Capped at ${usd(t.ssWageBase)}` : `Wage base cap ${usd(t.ssWageBase)}`}</span></span>
          </span>
          <span class="ledger-val neg">−${usd(t.socialSecurity)}</span>
        </div>
        <div class="ledger-row">
          <span class="ledger-label">
            <span class="legend-dot" style="background:var(--tax-fica);margin:0;opacity:.6;"></span>
            <span>Medicare (1.45%${t.additionalMedicare > 0 ? ' + 0.9%' : ''})<span class="ledger-sub">${t.additionalMedicare > 0 ? `Includes ${usd(t.additionalMedicare)} add'l Medicare > $250k` : '0.9% add’l starts over $250k MFJ'}</span></span>
          </span>
          <span class="ledger-val neg">−${usd(t.totalMedicare)}</span>
        </div>
        ${
          t.postTaxTotal > 0
            ? `<div class="ledger-row">
                 <span class="ledger-label">
                   <span class="legend-dot" style="background:var(--tax-posttax);margin:0;"></span>
                   <span>Post-Tax Deductions<span class="ledger-sub">Roth / Disability / Other</span></span>
                 </span>
                 <span class="ledger-val neg">−${usd(t.postTaxTotal)}</span>
               </div>`
            : ''
        }
        <div class="ledger-row total">
          <span class="ledger-label">
            <span class="legend-dot" style="background:var(--accent);margin:0;"></span>
            <span>Net Cash Take-Home<span class="ledger-sub">${usd(t.netMonthly)}/mo · ${usd(t.netBiweekly)} bi-weekly · Keep ${pct(t.effectiveTotalKeepRate, 1)}${t.totalDividends > 0 ? (t.cashDividends <= 0 ? ` · after ${usd(t.dividendTaxBill)} div. tax` : t.reinvestedDividends > 0 ? ` · incl. ${usd(t.cashDividends)} div. cash` : '') : ''}</span></span>
          </span>
          <span class="ledger-val net">${usd(t.netTakeHome)}</span>
        </div>
        ${
          t.retirementSavingsTotal > 0 || t.reinvestedDividends > 0
            ? `<div class="ledger-row" style="border-bottom:none;padding-top:4px;font-size:12.5px;">
                 <span class="ledger-label">Cash + Kept Investments${t.reinvestedDividends > 0 ? ' (incl. DRIP)' : ' (401k/HSA/Roth)'}</span>
                 <span class="ledger-val" style="color:var(--accent-text)">${usd(t.totalKeepIncludingSavings)}</span>
               </div>`
            : ''
        }
      </div>

      ${extraHtml}

      <div style="margin-top:16px;display:flex;justify-content:flex-end;">
        <button type="button" class="btn btn-sm btn-ghost" data-jump-tab="taxes">Edit deductions &amp; spouse income →</button>
      </div>
    </section>
  `;
}

/**
 * In-place DOM update while dragging goal sliders so dragging runs smoothly at 60fps
 * without tearing down input focus or pointer capture.
 */
function updateGoalLiveDOM(changedId) {
  const logged = computeLoggedStats();
  const goalSnap = computeGoalSnapshot(logged);
  const facilities = state.settings.facilities;
  const targetNet = Number(state.settings.goal.targetNet) || 200000;
  const totalPlanGross = facilities.reduce(
    (sum, f) => sum + goalSnap.planCounts[f.id] * f.hourlyRate * f.shiftHours,
    0
  );
  const sliderMax = Math.max(120, Math.ceil((targetNet / 1600) * 1.15 / 10) * 10);

  const fig = document.getElementById('goal-net-figure');
  if (fig) fig.textContent = usd(goalSnap.taxPlan.netTakeHome);

  const badge = document.getElementById('goal-badge');
  if (badge) {
    badge.className = `goal-badge ${
      goalSnap.solved.status === 'surplus'
        ? 'surplus'
        : goalSnap.solved.status === 'unreachable'
          ? 'short'
          : 'met'
    }`;
    badge.textContent =
      goalSnap.solved.status === 'surplus'
        ? `Already +${usd(goalSnap.solved.surplus)} over goal`
        : goalSnap.solved.status === 'unreachable'
          ? `Short by ${usd(goalSnap.solved.shortfall)}`
          : `+${usd(goalSnap.taxPlan.netTakeHome - targetNet)} over target`;
  }

  const meta = document.getElementById('goal-totals-meta');
  if (meta) {
    meta.textContent = `${goalSnap.planTotalShifts} shifts · ${num0(goalSnap.planTotalHours)} hrs · ${(goalSnap.planTotalShifts / 12).toFixed(1)}/mo`;
  }

  const grossEl = document.getElementById('goal-gross-label');
  if (grossEl) grossEl.innerHTML = `Plan gross: <strong>${usd(goalSnap.planGross)}</strong>`;

  for (const f of facilities) {
    const count = goalSnap.planCounts[f.id];
    const g = count * f.hourlyRate * f.shiftHours;
    const w = totalPlanGross > 0 ? (g / totalPlanGross) * 100 : 0;
    const seg = document.querySelector(`[data-mix-seg="${f.id}"]`);
    if (seg) seg.style.width = `${w.toFixed(2)}%`;

    const slider = document.querySelector(`[data-shift-slider="${f.id}"]`);
    if (slider) {
      const pctFill = Math.min(100, (count / sliderMax) * 100);
      if (f.id !== changedId) slider.value = String(count);
      slider.style.background = `linear-gradient(to right, ${f.color} 0%, ${f.color} ${pctFill}%, var(--bg-subtle) ${pctFill}%, var(--bg-subtle) 100%)`;
    }

    const numInput = document.querySelector(`[data-shift-num="${f.id}"]`);
    if (numInput && document.activeElement !== numInput) numInput.value = String(count);

    const isBalancer = f.id === goalSnap.balancerId;
    const exactNote =
      isBalancer && goalSnap.solved.exact > 0 && Math.abs(goalSnap.solved.exact - count) > 0.02
        ? ` (exact: ${goalSnap.solved.exact.toFixed(2)})`
        : '';

    const left = document.querySelector(`[data-fac-meta-left="${f.id}"]`);
    if (left) {
      left.innerHTML = `<strong>${count} shifts</strong> (${(count / 12).toFixed(1)}/mo)${exactNote} · ${num0(count * f.shiftHours)} hrs · ${usd(g)} gross`;
    }
    const right = document.querySelector(`[data-fac-meta-right="${f.id}"]`);
    if (right) {
      const effNetHr = f.hourlyRate * goalSnap.taxPlan.effectiveTotalKeepRate;
      right.innerHTML = `Est. <strong>${usdExact(effNetHr)}/hr</strong> net · Logged: ${logged.byFacility[f.id].completedCount} done / ${logged.byFacility[f.id].scheduledCount} sched`;
    }
  }

  // If tax summary card is showing "Goal Plan", live-update it too!
  if (state.taxViewSource === 'plan') {
    const card = document.getElementById('tax-summary-card');
    if (card) {
      const alertHtml =
        goalSnap.taxPlan.excessSsCredit > 1
          ? `<div class="notice warn" style="margin-top:14px;margin-bottom:0;font-size:12.5px;"><span><strong>Multi-employer SS note:</strong> Working across distinct W-2 EINs may withhold ~<strong>${usd(goalSnap.taxPlan.excessSsCredit)}</strong> above the ${state.taxYear} Social Security cap (${usd(goalSnap.taxPlan.ssWageBase)}). Credited back on Form 1040 Schedule 3.</span></div>`
          : '';
      const temp = document.createElement('div');
      temp.innerHTML = renderTaxSummaryCard(goalSnap.taxPlan, alertHtml);
      card.replaceWith(temp.firstElementChild);
      bindTaxSourceButtons();
    }
  }
}

/* ---------------- Tab 2: Shift Log ---------------- */

function renderShiftsTab(logged) {
  const { facility, status, search } = state.filters;
  const q = search.trim().toLowerCase();
  const filtered = state.shifts.filter((s) => {
    if (facility !== 'all' && s.facilityId !== facility) return false;
    if (status !== 'all' && s.status !== status) return false;
    if (q) {
      const f = getFacility(s.facilityId);
      const hay = `${s.shiftDate} ${f.name} ${s.notes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const filteredGross = filtered.reduce((acc, s) => acc + shiftGross(s), 0);
  const filteredHours = filtered.reduce((acc, s) => acc + (Number(s.hours) || 0), 0);

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${state.taxYear} Shift Log</h1>
        <p class="page-subtitle">${logged.completedCount} completed (${usd(logged.completedGross)}) · ${logged.scheduledCount} scheduled (${usd(logged.scheduledGross)})</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" id="btn-export-csv">${ICONS.download} Export CSV</button>
        <button type="button" class="btn btn-primary" id="btn-open-add">${ICONS.plus} Log Shift</button>
      </div>
    </div>

    <section class="surface">
      <div class="filter-bar">
        <div class="filter-group">
          <select class="select" id="filter-facility" aria-label="Filter by facility">
            <option value="all" ${facility === 'all' ? 'selected' : ''}>All Facilities</option>
            ${state.settings.facilities
              .map((f) => `<option value="${f.id}" ${facility === f.id ? 'selected' : ''}>${esc(f.name)}</option>`)
              .join('')}
          </select>

          <select class="select" id="filter-status" aria-label="Filter by status">
            <option value="all" ${status === 'all' ? 'selected' : ''}>All Statuses</option>
            <option value="completed" ${status === 'completed' ? 'selected' : ''}>Completed</option>
            <option value="scheduled" ${status === 'scheduled' ? 'selected' : ''}>Scheduled</option>
          </select>

          <input type="search" class="input" id="filter-search" placeholder="Search notes or date…" value="${esc(search)}" style="min-width:190px;" />
        </div>

        <span style="font-size:12.5px;color:var(--ink-secondary)" class="tabular">
          Showing <strong>${filtered.length}</strong> shifts · ${num1(filteredHours)} hrs · <strong>${usd(filteredGross)}</strong> gross
        </span>
      </div>

      ${
        filtered.length === 0
          ? `<div class="empty-state">
               <h3>No shifts match your filter</h3>
               <p>Add your completed and scheduled shifts for Oviedo FSER, Osceola FSER, and VA Fee Basis to track live W-2 take-home pay.</p>
               <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;">
                 <button type="button" class="btn btn-primary" id="btn-empty-add">${ICONS.plus} Log First Shift</button>
                 ${
                   state.shifts.length === 0
                     ? `<button type="button" class="btn" id="btn-load-sample">Load Sample Year</button>`
                     : ''
                 }
               </div>
             </div>`
          : `<div class="table-scroll">
               <table class="data-table">
                 <thead>
                   <tr>
                     <th>Date</th>
                     <th>Facility</th>
                     <th>Status</th>
                     <th class="num-col">Hours</th>
                     <th class="num-col">Rate</th>
                     <th class="num-col">Bonus/Diff</th>
                     <th class="num-col">Gross Pay</th>
                     <th>Notes</th>
                     <th class="num-col">Actions</th>
                   </tr>
                 </thead>
                 <tbody>
                   ${filtered
                     .map((s) => {
                       const f = getFacility(s.facilityId);
                       const g = shiftGross(s);
                       return `
                         <tr>
                           <td class="tabular" style="font-weight:600;white-space:nowrap;">${formatShortDate(s.shiftDate)}</td>
                           <td>
                             <span class="fac-pill" style="background:${f.bgTint || 'var(--bg-subtle)'};color:${f.color}">
                               <span class="fac-swatch" style="background:${f.color};width:7px;height:7px;"></span>
                               ${esc(f.shortName)}
                             </span>
                           </td>
                           <td>
                             <button type="button" class="status-toggle-btn ${s.status}" data-toggle-status="${esc(s.id)}" title="Click to toggle completed / scheduled">
                               ${s.status === 'completed' ? 'Completed' : 'Scheduled'}
                             </button>
                           </td>
                           <td class="num-col">${num1(s.hours)}</td>
                           <td class="num-col mono" style="font-size:12.5px;">${usdExact(s.hourlyRate)}</td>
                           <td class="num-col">${s.differential ? `${isTimeAndHalfShift(s) ? '<span class="pill-ok" style="margin-right:5px;padding:1px 6px;font-size:10.5px;">1.5×</span>' : ''}${usd(s.differential)}` : '—'}</td>
                           <td class="num-col" style="font-weight:700;">${usd(g)}</td>
                           <td style="color:var(--ink-secondary);max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(s.notes || '')}</td>
                           <td class="num-col">
                             <button type="button" class="btn-ghost btn-sm" data-edit-shift="${esc(s.id)}" title="Edit">${ICONS.edit}</button>
                             <button type="button" class="btn-ghost btn-sm" data-dup-shift="${esc(s.id)}" title="Duplicate">${ICONS.copy}</button>
                             <button type="button" class="btn-danger-ghost" data-del-shift="${esc(s.id)}" title="Delete">${ICONS.trash}</button>
                           </td>
                         </tr>
                       `;
                     })
                     .join('')}
                 </tbody>
               </table>
             </div>`
      }
    </section>
  `;
}

/* ---------------- Tab 3: Calendar ---------------- */

function renderCalendarTab() {
  const y = state.taxYear;
  const m = state.calMonth;
  const firstDay = new Date(y, m, 1);
  const startDow = firstDay.getDay(); // 0=Sun
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevMonthDays = new Date(y, m, 0).getDate();
  const today = todayIso();

  const monthStr = `${y}-${String(m + 1).padStart(2, '0')}`;
  const monthShifts = state.shifts.filter((s) => s.shiftDate.startsWith(monthStr));
  const monthGross = monthShifts.reduce((a, s) => a + shiftGross(s), 0);
  const monthHours = monthShifts.reduce((a, s) => a + (Number(s.hours) || 0), 0);

  const cells = [];
  for (let i = startDow - 1; i >= 0; i--) {
    cells.push({ day: prevMonthDays - i, outside: true, iso: null });
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    cells.push({ day: d, outside: false, iso });
  }
  while (cells.length % 7 !== 0) {
    cells.push({ day: cells.length - startDow - daysInMonth + 1, outside: true, iso: null });
  }

  const yearTotalShifts = state.shifts.length;

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${state.taxYear} Shift Calendar</h1>
        <p class="page-subtitle">Year avg: <strong>${(yearTotalShifts / 12).toFixed(1)} shifts/mo</strong> (${yearTotalShifts} total) · Click any date to log · Solid = completed · Dashed = scheduled</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" id="btn-open-sync">${ICONS.sync} Sync Calendars</button>
        <button type="button" class="btn btn-primary" id="btn-open-add">${ICONS.plus} Log Shift</button>
      </div>
    </div>

    <section class="surface" style="overflow:hidden;">
      <div class="cal-header">
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" class="icon-btn" id="cal-prev" aria-label="Previous month">${ICONS.chevL}</button>
          <span class="cal-month-title">${formatMonthYear(y, m)}</span>
          <button type="button" class="icon-btn" id="cal-next" aria-label="Next month">${ICONS.chevR}</button>
        </div>
        <span style="font-size:13px;color:var(--ink-secondary)" class="tabular">
          ${monthShifts.length} shifts · ${num1(monthHours)} hrs · <strong>${usd(monthGross)}</strong> gross
        </span>
      </div>

      <div class="cal-grid">
        ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="cal-dow">${d}</div>`).join('')}
        ${cells
          .map((c) => {
            if (c.outside) {
              return `<div class="cal-cell outside"><span class="cal-day-num">${c.day}</span></div>`;
            }
            const dayShifts = state.shifts.filter((s) => s.shiftDate === c.iso);
            return `
              <div class="cal-cell ${c.iso === today ? 'today' : ''}" data-cal-date="${c.iso}">
                <span class="cal-day-num">${c.day}</span>
                ${dayShifts
                  .map((s) => {
                    const f = getFacility(s.facilityId);
                    const style =
                      s.status === 'completed'
                        ? `background:${f.color};color:#fff;`
                        : `color:${f.color};border:1px dashed ${f.color};background:${f.bgTint || 'transparent'};`;
                    return `<div class="cal-chip ${s.status}" style="${style}" data-edit-shift="${esc(s.id)}" title="${esc(f.name)} — ${usd(shiftGross(s))}">${esc(f.shortName)} · ${s.hours}h</div>`;
                  })
                  .join('')}
              </div>
            `;
          })
          .join('')}
      </div>
    </section>
  `;
}

/* ---------------- Tab 4: Tax & Deductions ---------------- */

function renderTaxesTabSummaryInner(t, goalSnap = null) {
  const isPlan = state.taxViewSource === 'plan';
  const sourceLabel = isPlan ? 'Goal plan' : 'Logged shifts';
  const slices = t.qualDivSlices || { zeroSlice: 0, fifteenSlice: 0, twentySlice: 0, topRate: 0 };
  const qualTaxed = Number(t.qualTaxedAmount) || 0;
  const qualDenom = qualTaxed > 0 ? qualTaxed : Math.max(1, t.qualifiedDividends || 0);
  const qualCap = t.qualDivBracketsMfj?.zeroUpTo || 98900;
  const qualRows = [
    { label: '0%', amount: slices.zeroSlice, tax: 0 },
    { label: '15%', amount: slices.fifteenSlice, tax: slices.fifteenSlice * 0.15 },
    { label: '20%', amount: slices.twentySlice, tax: slices.twentySlice * 0.2 },
  ];
  const qualSectionHtml =
    t.qualifiedDividends > 0
      ? `
        <div style="margin-top:14px;padding-top:12px;border-top:1px dashed var(--line);">
          <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px;">
            <span style="font-size:12px;font-weight:700;color:var(--ink);">Qualified Dividends (0% / 15% / 20%)</span>
            <span style="font-size:12px;color:var(--ink-muted);" class="tabular">${usd(t.qualifiedDivTax)} tax</span>
          </div>
          <div class="bracket-list">
            ${qualRows
              .map((q) => {
                const fill = Math.min(100, (q.amount / qualDenom) * 100);
                return `
                  <div class="bracket-row" title="${usd(q.amount)} qualified dividends taxed at ${q.label}">
                    <span class="bracket-rate">${q.label}</span>
                    <div class="bracket-track"><div class="bracket-fill" style="width:${fill.toFixed(1)}%;background:var(--accent);"></div></div>
                    <span class="bracket-tax">${usd(q.tax)}</span>
                  </div>
                `;
              })
              .join('')}
          </div>
          ${
            t.qualifiedDivTax <= 0
              ? `<p class="field-hint" style="margin-top:6px;line-height:1.35;">Taxed at <strong>0%</strong> because ${sourceLabel.toLowerCase()} taxable income (<strong>${usd(t.taxableIncome)}</strong>) is at or below the <strong>${usd(qualCap)}</strong> MFJ cap.${!isPlan ? ' Switch to <strong>Goal Plan</strong> above to preview your full-year rate.' : ''}</p>`
              : qualTaxed < t.qualifiedDividends
                ? `<p class="field-hint" style="margin-top:6px;line-height:1.35;">${usd(t.qualifiedDividends - qualTaxed)} absorbed by standard/itemized deduction; ${usd(qualTaxed)} stacked above ordinary income.</p>`
                : ''
          }
        </div>
      `
      : '';

  const targetNet = Number(state.settings.goal.targetNet) || 200000;
  const goalLine = isPlan
    ? `<span style="display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:700;color:var(--accent-text);background:var(--accent-soft, rgba(15,106,82,0.10));padding:2px 8px;border-radius:999px;margin:4px 0 3px;">Goal: ${usd(targetNet)} net${goalSnap ? ` · ${goalSnap.planTotalShifts} shifts (${(goalSnap.planTotalShifts / 12).toFixed(1)}/mo)` : ''}</span><br>`
    : '';

  return `
    <div class="card-title-row" style="align-items:flex-start;margin-bottom:6px;gap:10px;">
      <div>
        <h2 class="card-title" style="margin-bottom:2px;">${state.taxYear} Federal Bracket Breakdown</h2>
        <p class="card-desc">${goalLine}${sourceLabel} taxable income: <strong>${usd(t.taxableIncome)}</strong>${t.qualifiedDividends > 0 ? `<br><span style="font-size:12px;">Ordinary ${usd(t.ordinaryTaxable)} · Qual. div. ${usd(qualTaxed)}</span>` : ''}</p>
      </div>
      <div class="segmented" role="group" aria-label="Tax calculation source" style="flex-shrink:0;">
        <button type="button" class="seg-btn ${!isPlan ? 'active' : ''}" data-tax-src="logged">Logged</button>
        <button type="button" class="seg-btn ${isPlan ? 'active' : ''}" data-tax-src="plan">Goal Plan</button>
      </div>
    </div>

    <div class="bracket-list">
      ${t.brackets
        .map(
          (b) => `
            <div class="bracket-row" title="${usd(b.taxableAmount)} taxed at ${pct(b.rate, 0)}">
              <span class="bracket-rate">${pct(b.rate, 0)}</span>
              <div class="bracket-track"><div class="bracket-fill" style="width:${b.fillPct.toFixed(1)}%"></div></div>
              <span class="bracket-tax">${usd(b.tax)}</span>
            </div>
          `
        )
        .join('')}
    </div>

    ${qualSectionHtml}

    <div class="ledger-rows" style="margin-top:16px;">
      <div class="ledger-row">
        <span class="ledger-label">Federal Income Tax${t.creditsApplied > 0 ? `<span class="ledger-sub">${t.childTaxCredit > 0 ? `${usd(t.childTaxCredit)} Child Tax Credit` : ''}${t.childTaxCredit > 0 && t.otherCredits > 0 ? ' + ' : ''}${t.otherCredits > 0 ? `${usd(t.otherCredits)} other credits` : ''} applied</span>` : ''}${t.qualifiedDividends > 0 ? `<span class="ledger-sub">Incl. ${usd(t.qualifiedDivTax)} qualified div. tax (${pct(t.qualDivTopRate, 0)})</span>` : ''}</span>
        <span class="ledger-val">−${usd(t.federalTax)}</span>
      </div>
      ${
        t.niitTax > 0
          ? `<div class="ledger-row">
               <span class="ledger-label">NIIT (3.8% &gt; $250k MAGI)</span>
               <span class="ledger-val">−${usd(t.niitTax)}</span>
             </div>`
          : ''
      }
      <div class="ledger-row">
        <span class="ledger-label">Social Security (Cap ${usd(t.ssWageBase)})${t.excessSsCredit > 1 ? `<span class="ledger-sub" style="color:var(--warn-text, #A36216);">~${usd(t.excessSsCredit)} over-withheld across W-2 EINs (refunded on Sch. 3)</span>` : ''}</span>
        <span class="ledger-val">−${usd(t.socialSecurity)}</span>
      </div>
      <div class="ledger-row">
        <span class="ledger-label">Medicare + Add’l Medicare</span>
        <span class="ledger-val">−${usd(t.totalMedicare)}</span>
      </div>
      <div class="ledger-row total">
        <span class="ledger-label">Projected Net Take-Home${t.totalDividends > 0 ? `<span class="ledger-sub">${t.cashDividends <= 0 ? `After ${usd(t.dividendTaxBill)} reinvested div. tax bill` : t.reinvestedDividends > 0 ? `Incl. ${usd(t.cashDividends)} div. cash · ${usd(t.reinvestedDividends)} DRIP` : `Incl. ${usd(t.cashDividends)} div. cash (after ${usd(t.dividendTaxBill)} tax)`}</span>` : ''}</span>
        <span class="ledger-val net">${usd(t.netTakeHome)}</span>
      </div>
    </div>
    ${
      t.excessSsCredit > 1
        ? `<div class="notice warn" style="margin-top:12px;margin-bottom:0;font-size:12px;">
             <span><strong>Multi-employer SS note:</strong> Distinct W-2 EINs may withhold ~<strong>${usd(t.excessSsCredit)}</strong> above the ${state.taxYear} SS cap (${usd(t.ssWageBase)}). Your annual tax above already uses the true single-cap amount — you claim the excess back on Form 1040 Schedule 3.</span>
           </div>`
        : ''
    }
  `;
}

function renderTaxesTab(logged, goalSnap) {
  const cfg = getTaxYearConfig(state.taxYear);
  const tax = state.settings.tax;
  const t = state.taxViewSource === 'plan' && goalSnap ? goalSnap.taxPlan : logged.taxAll;

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${state.taxYear} Tax &amp; Deductions</h1>
        <p class="page-subtitle">Customize Married Filing Jointly deductions, spouse W-2 income, kids/credits, and facility rates. Florida has 0% state income tax.</p>
      </div>
      <div class="head-actions">
        <button type="button" class="btn" id="btn-reset-rates">Reset Default Rates</button>
      </div>
    </div>

    <div class="settings-grid">
      <div style="display:flex;flex-direction:column;gap:20px;">
        <section class="surface card-pad">
          <h2 class="card-title" style="margin-bottom:4px;">Pre-Tax &amp; Post-Tax Deductions</h2>
          <p class="card-desc" style="margin-bottom:16px;">Changes update your net pay and ${usd(state.settings.goal.targetNet)} goal solver instantaneously.</p>

          <div class="form-grid">
            <div class="field">
              <label for="tax-401k">401(k) / 403(b) / TSP (Pre-Tax) <span class="field-hint">Max ${usd(cfg.limit401k)}</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-401k" class="input" min="0" step="500" data-tax-field="preTax401k" value="${tax.preTax401k}" /></div>
            </div>

            <div class="field">
              <label for="tax-hsa">HSA Contribution (Pre-Tax) <span class="field-hint">${usd(cfg.limitHsaSelf)} / ${usd(cfg.limitHsaFamily)}</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-hsa" class="input" min="0" step="100" data-tax-field="preTaxHsa" value="${tax.preTaxHsa}" /></div>
            </div>

            <div class="field">
              <label for="tax-health">Health / Dental / Vision <span class="field-hint">Sec. 125 (annual)</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-health" class="input" min="0" step="100" data-tax-field="preTaxHealth" value="${tax.preTaxHealth}" /></div>
            </div>

            <div class="field">
              <label for="tax-fsa">FSA (Medical / Dep. Care) <span class="field-hint">Annual</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-fsa" class="input" min="0" step="100" data-tax-field="preTaxFsa" value="${tax.preTaxFsa}" /></div>
            </div>

            <div class="field">
              <label for="tax-pre-other">Other Pre-Tax (e.g., 457b) <span class="field-hint">Fed-exempt</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-pre-other" class="input" min="0" step="500" data-tax-field="preTaxOther" value="${tax.preTaxOther}" /></div>
            </div>

            <div class="field">
              <label for="tax-roth">Roth 401(k) / Post-Tax Ret. <span class="field-hint">Cash deducted</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-roth" class="input" min="0" step="500" data-tax-field="postTaxRoth" value="${tax.postTaxRoth}" /></div>
            </div>

            <div class="field full">
              <label for="tax-post-other">Other Post-Tax Deductions <span class="field-hint">Disability, life ins., parking, dues</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-post-other" class="input" min="0" step="100" data-tax-field="postTaxOther" value="${tax.postTaxOther}" /></div>
            </div>

            <div class="form-divider">
              <h3 class="card-title" style="font-size:15px;">Married Filing Jointly &amp; Credits</h3>
            </div>

            <div class="field">
              <label for="tax-spouse-gross">Spouse Annual Gross W-2 <span class="field-hint">Optional</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-spouse-gross" class="input" min="0" step="1000" data-tax-field="spouseGrossW2" value="${tax.spouseGrossW2}" /></div>
            </div>

            <div class="field">
              <label for="tax-spouse-pre">Spouse Pre-Tax Deductions</label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-spouse-pre" class="input" min="0" step="500" data-tax-field="spousePreTax" value="${tax.spousePreTax}" /></div>
            </div>

            <div class="field">
              <label for="tax-other-inc" title="Taxed at ordinary federal brackets with NO FICA/SE tax. Use for HYSA/CD/T-bill interest or short-term capital gains. Enter dividends in the Brokerage Dividends (1099-DIV) section below. Do not enter W-2 wages or 1099-NEC (self-employment tax not modeled).">Other Ordinary Income <span class="field-hint">Interest / STCG</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-other-inc" class="input" min="0" step="500" data-tax-field="otherHouseholdIncome" value="${tax.otherHouseholdIncome}" /></div>
            </div>

            <div class="field">
              <label for="tax-num-kids">Qualifying Kids (under 17) <span class="field-hint" id="ctc-live-hint">${t.numKids > 0 ? `${usd(t.childTaxCredit)} credit${t.ctcPhaseoutReduction > 0 ? ` (−${usd(t.ctcPhaseoutReduction)} phase-out)` : ''}` : `${usd(t.ctcPerChild)}/child`}</span></label>
              <input type="number" id="tax-num-kids" class="input tabular" min="0" max="20" step="1" data-tax-field="numKids" value="${tax.numKids || 0}" />
            </div>

            <div class="field full">
              <label for="tax-credits">Other Federal Tax Credits <span class="field-hint">Non-CTC ($)</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-credits" class="input" min="0" step="100" data-tax-field="taxCredits" value="${tax.taxCredits}" /></div>
            </div>

            <div class="field full">
              <label class="check-row">
                <input type="checkbox" id="chk-std-ded" ${tax.useStandardDeduction !== false ? 'checked' : ''} />
                <span>Use ${state.taxYear} IRS Married Filing Jointly Standard Deduction (<strong>${usd(cfg.standardDeductionMfj)}</strong>)</span>
              </label>
            </div>

            ${
              tax.useStandardDeduction === false
                ? `<div class="field full">
                     <label for="tax-itemized">Itemized Deductions Amount</label>
                     <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-itemized" class="input" min="0" step="500" data-tax-field="itemizedDeduction" value="${tax.itemizedDeduction}" /></div>
                   </div>`
                : ''
            }

            <div class="field full">
              <label class="check-row">
                <input type="checkbox" id="chk-same-ein" ${tax.oviedoOsceolaSameEin ? 'checked' : ''} />
                <span>Oviedo &amp; Osceola FSER share the same W-2 employer EIN (no double Social Security withholding between them)</span>
              </label>
              <p class="field-hint" style="margin-top:4px;margin-left:24px;line-height:1.35;">
                ${
                  tax.oviedoOsceolaSameEin
                    ? `Grouped as <strong>1 W-2</strong> (2 total with VA). Est. excess SS withheld on paychecks: <strong>${usd(t.excessSsCredit)}</strong>.`
                    : `Counted as <strong>2 separate W-2s</strong> (3 total with VA). Est. excess SS withheld on paychecks: <strong>${usd(t.excessSsCredit)}</strong>.`
                }
                Annual Social Security tax liability is always capped once per person at <strong>${usd(t.ssWageBase * 0.062)}</strong> (${usd(t.ssWageBase)} × 6.2%).
              </p>
            </div>

            <div class="form-divider" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
              <div>
                <h3 class="card-title" style="font-size:15px;">Brokerage Dividends (1099-DIV)</h3>
                <p class="field-hint" style="margin-top:2px;">Taxes dividend income accurately — including the 3.8% NIIT above $250k MAGI.</p>
              </div>
              <span id="div-tax-hint" class="field-hint" style="font-size:12.5px;color:var(--accent-text);">${t.totalDividends > 0 ? `Est. tax bill: <strong>${usd(t.dividendTaxBill)}</strong>${t.niitOnDividends > 0 ? ` (incl. ${usd(t.niitOnDividends)} NIIT)` : ''}` : '0%/15%/20% + 3.8% NIIT > $250k'}</span>
            </div>

            <div class="field">
              <label for="tax-qual-div">Qualified Dividends <span class="field-hint">0% / 15% / 20%</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-qual-div" class="input" min="0" step="100" data-tax-field="qualifiedDividends" value="${tax.qualifiedDividends || 0}" /></div>
            </div>

            <div class="field">
              <label for="tax-nonqual-div">Non-Qualified / Ordinary Div. <span class="field-hint">Ordinary brackets</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="tax-nonqual-div" class="input" min="0" step="100" data-tax-field="nonQualifiedDividends" value="${tax.nonQualifiedDividends || 0}" /></div>
            </div>

            <div class="field full">
              <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                <label for="rng-div-cash-pct" style="margin:0;">Live Off Dividend Income <span class="field-hint">(vs. DRIP reinvested)</span></label>
                <span id="div-split-hint" class="field-hint tabular" style="font-size:12px;color:var(--accent-text);">
                  ${
                    t.totalDividends > 0
                      ? t.cashDividends <= 0
                        ? `100% reinvested (${usd(t.reinvestedDividends)} DRIP)`
                        : t.reinvestedDividends <= 0
                          ? `100% cash (${usd(t.cashDividends)} living income)`
                          : `${usd(t.cashDividends)} cash · ${usd(t.reinvestedDividends)} DRIP`
                      : '0% cash (all DRIP)'
                  }
                </span>
              </div>
              <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
                <input
                  type="range"
                  id="rng-div-cash-pct"
                  class="range-input"
                  style="flex:1;min-width:140px;background:linear-gradient(to right, var(--accent) 0%, var(--accent) ${t.dividendCashPct}%, var(--bg-subtle) ${t.dividendCashPct}%, var(--bg-subtle) 100%);"
                  min="0"
                  max="100"
                  step="1"
                  value="${Math.round(t.dividendCashPct)}"
                  aria-label="Percent of dividends used as cash living income"
                />
                <div class="input-money" style="width:128px;flex-shrink:0;">
                  <span class="prefix">$</span>
                  <input
                    type="number"
                    id="inp-div-cash-amt"
                    class="input tabular"
                    min="0"
                    max="${Math.round(t.totalDividends)}"
                    step="100"
                    value="${Math.round(t.cashDividends)}"
                    aria-label="Dividend dollars used to live on"
                    ${t.totalDividends <= 0 ? 'disabled' : ''}
                  />
                </div>
                <span id="div-cash-pct-label" class="field-hint tabular" style="min-width:44px;text-align:right;font-weight:600;">${Number(t.dividendCashPct.toFixed(1))}%</span>
              </div>
              <p class="field-hint" style="margin-top:5px;line-height:1.35;">100% of dividends are always taxed. Keep at <strong>0%</strong> for full DRIP (goal covers the IRS bill), or raise it to count part of your dividends toward your cash goal.</p>
            </div>
          </div>
        </section>

        <section class="surface card-pad">
          <h2 class="card-title" style="margin-bottom:4px;">Facility Rates &amp; Default Shift Hours</h2>
          <p class="card-desc" style="margin-bottom:14px;">Updates rates used by the Goal Tracker sliders and new shift entries.</p>

          <div class="facility-config-row" style="font-size:11.5px;font-weight:700;color:var(--ink-muted);text-transform:uppercase;letter-spacing:.05em;padding-top:0;">
            <span></span><span>Facility</span><span>Hourly W-2 ($)</span><span>Shift Hours</span>
          </div>
          ${state.settings.facilities
            .map(
              (f) => `
                <div class="facility-config-row">
                  <span class="fac-swatch" style="background:${f.color}"></span>
                  <div class="fac-config-name">
                    <input type="text" class="input" style="width:100%;" data-fac-name="${f.id}" value="${esc(f.name)}" aria-label="Facility name" />
                  </div>
                  <div class="input-money"><span class="prefix">$</span><input type="number" class="input" step="0.5" min="0" data-fac-rate="${f.id}" value="${f.hourlyRate}" aria-label="${esc(f.name)} hourly rate" /></div>
                  <div class="input-money has-suffix"><input type="number" class="input" step="0.5" min="1" max="24" data-fac-hours="${f.id}" value="${f.shiftHours}" aria-label="${esc(f.name)} shift hours" /><span class="suffix">h</span></div>
                </div>
              `
            )
            .join('')}
        </section>

        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:10px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">Manage Tax Years</h2>
              <p class="card-desc">Add future years like <code>2028</code> or hide older years from the dropdown. Hiding never deletes your saved D1 data.</p>
            </div>
            <form id="form-add-year" style="display:flex;gap:8px;align-items:center;">
              <input type="number" id="input-new-year" class="input" style="width:92px;" min="2020" max="2040" placeholder="2028" value="${Math.min(2040, Math.max(...state.availableYears) + 1)}" aria-label="Add year" />
              <button type="submit" class="btn btn-sm">${ICONS.plus} Add Year</button>
            </form>
          </div>
          <div>
            ${state.availableYears
              .map((y) => {
                const yc = getTaxYearConfig(y);
                const isHidden = state.hiddenYears.includes(y);
                const isCurrent = y === state.taxYear;
                return `
                  <div class="year-chip-row">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <strong class="tabular" style="font-size:14.5px;">${y}</strong>
                      <span class="${yc.isEstimated ? 'pill-pending' : 'pill-ok'}">${yc.isEstimated ? `Est. (${yc.basedOnYear} IRS)` : 'Official IRS'}</span>
                      ${isCurrent ? `<span style="font-size:11.5px;color:var(--ink-muted);font-weight:600;">Active</span>` : ''}
                      ${isHidden && !isCurrent ? `<span style="font-size:11.5px;color:var(--ink-muted);">Hidden</span>` : ''}
                    </div>
                    <div style="display:flex;gap:6px;align-items:center;">
                      ${!isCurrent ? `<button type="button" class="btn btn-sm" data-open-year="${y}">Open</button>` : ''}
                      ${
                        isHidden
                          ? `<button type="button" class="btn btn-sm" data-unhide-year="${y}">Show</button>`
                          : getVisibleYears().length > 1 && !isCurrent
                            ? `<button type="button" class="btn btn-sm btn-ghost" data-hide-year="${y}">Hide</button>`
                            : ''
                      }
                      <button type="button" class="btn btn-sm btn-danger-ghost" data-clear-year="${y}" title="Permanently delete all ${y} shifts">Clear Shifts</button>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </section>
      </div>

      <div class="sticky-summary" style="display:flex;flex-direction:column;gap:20px;">
        <section class="surface card-pad" id="taxes-tab-summary">
          ${renderTaxesTabSummaryInner(t, goalSnap)}
        </section>
      </div>
    </div>
  `;
}

/* ---------------- Tab 5: Total W-2 & Form W-4 ---------------- */

function getW4FacilitySplit(logged, goalSnap) {
  const isPlan = state.taxViewSource === 'plan' && goalSnap;
  let hcaGross = 0;
  let vaShiftGross = 0;
  const goalMode = state.settings.goal.mode || 'total_year';

  for (const f of state.settings.facilities) {
    let g = 0;
    if (!isPlan) {
      g = logged.byFacility[f.id]?.totalGross || 0;
    } else {
      const baseFacGross =
        goalMode === 'remaining_after_completed'
          ? logged.byFacility[f.id]?.completedGross || 0
          : goalMode === 'remaining_after_all'
            ? logged.byFacility[f.id]?.totalGross || 0
            : 0;
      g = baseFacGross + (Number(goalSnap.planCounts[f.id]) || 0) * f.hourlyRate * f.shiftHours;
    }
    if (f.id === 'va') vaShiftGross += g;
    else hcaGross += g;
  }

  return { hcaGross, vaShiftGross };
}

function computeW4Snapshot(logged, goalSnap) {
  const isPlan = state.taxViewSource === 'plan' && goalSnap;
  const t = isPlan ? goalSnap.taxPlan : logged.taxAll;
  const { hcaGross, vaShiftGross } = getW4FacilitySplit(logged, goalSnap);
  const w4 = state.settings.w4 || {};
  const extraVaW2 = Math.max(0, Number(state.settings.tax.extraVaW2) || 0);
  const plan = calculateW4Plan({
    taxResult: t,
    hcaGross,
    vaShiftGross,
    extraVaW2,
    w4,
    taxYear: state.taxYear,
  });
  return { t, plan, isPlan };
}

function payFreqLabel(freq) {
  const n = Number(freq) || 26;
  if (n === 52) return 'weekly';
  if (n === 24) return 'semi-monthly';
  if (n === 12) return 'monthly';
  return 'biweekly';
}

function renderW4SummaryInner(plan, t, goalSnap) {
  const isPlan = state.taxViewSource === 'plan';
  const targetNet = Number(state.settings.goal.targetNet) || 200000;
  const isUnder = plan.annualGap > 1;
  const hasOverrides =
    plan.hca.override !== null ||
    plan.vaEmp.override !== null ||
    plan.va.override !== null ||
    plan.shelby.override !== null;
  const hcaFreqWord = payFreqLabel(plan.hca.payFreq);

  const srcBadge = (obj) =>
    obj.override !== null
      ? `<span class="pill-ok" style="padding:1px 6px;font-size:10px;margin-left:4px;">Custom</span>`
      : `<span style="font-size:10.5px;color:var(--ink-muted);margin-left:4px;">Pub 15-T est.</span>`;

  return `
    <div style="padding:14px 16px;border-radius:12px;border:1px solid ${isUnder ? 'color-mix(in srgb, #A36216 32%, transparent)' : 'color-mix(in srgb, var(--accent) 32%, transparent)'};background:${isUnder ? 'rgba(163,98,22,0.09)' : 'var(--accent-soft)'};margin-bottom:16px;">
      <div style="font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:${isUnder ? '#A36216' : 'var(--accent-text)'};">
        ${isUnder ? 'HCA Form W-4 · Step 4(c) Extra Withholding' : 'Estimated Federal Withholding Status'}
      </div>
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:4px;">
        <div class="tabular" style="font-size:28px;font-weight:800;letter-spacing:-0.03em;color:var(--ink);">
          ${usd(plan.extraPerHcaPaycheck)}<span style="font-size:13.5px;font-weight:600;color:var(--ink-muted);"> / paycheck</span>
        </div>
        ${
          isUnder
            ? `<button type="button" class="btn btn-sm" id="btn-copy-w4" data-copy-val="${plan.extraPerHcaPaycheck}">${ICONS.copy} Copy</button>`
            : ''
        }
      </div>
      <p style="font-size:12.5px;color:var(--ink-secondary);margin:4px 0 0;line-height:1.4;">
        ${
          isUnder
            ? `Put <strong>${usd(plan.extraPerHcaPaycheck)}</strong> on line <strong>4(c)</strong> of your HCA W-4 across <strong>${plan.hca.remainingPaychecks}</strong> remaining ${hcaFreqWord} paychecks to cover the <strong>${usd(plan.annualGap)}</strong> annual federal gap.`
            : `Your combined W-2 withholding is on track to exceed your joint federal tax by ~<strong>${usd(Math.abs(plan.annualGap))}</strong> (leave Step 4(c) at <strong>$0</strong>).`
        }
      </p>
      ${
        isPlan
          ? `<div style="margin-top:8px;font-size:11.5px;font-weight:700;color:var(--accent-text);">Based on Goal Plan: ${usd(targetNet)} net${goalSnap ? ` · ${goalSnap.planTotalShifts} shifts` : ''}</div>`
          : `<div style="margin-top:8px;font-size:11.5px;color:var(--ink-muted);">Based on logged shifts only — switch to <strong>Goal Plan</strong> above for full-year W-4 planning.</div>`
      }
    </div>

    <div class="ledger-rows">
      <div class="ledger-row">
        <span class="ledger-label">Total W-2 Gross Income<span class="ledger-sub">HCA ${usd(plan.hca.gross)} · VA Reg. ${usd(plan.vaEmp.gross)} · VA Fee ${usd(plan.va.gross)} · Shelby ${usd(plan.shelby.gross)}</span></span>
        <span class="ledger-val">${usd(plan.totalW2Gross)}</span>
      </div>
      ${
        plan.nonW2Income > 0
          ? `<div class="ledger-row">
               <span class="ledger-label">+ Non-W-2 Income<span class="ledger-sub">Dividends + Interest / STCG ($0 payroll withheld)</span></span>
               <span class="ledger-val">${usd(plan.nonW2Income)}</span>
             </div>`
          : ''
      }
      ${
        plan.totalPreTax > 0
          ? `<div class="ledger-row">
               <span class="ledger-label">− Pre-Tax W-2 Deductions<span class="ledger-sub">Yours ${usd(plan.hca.preTax + plan.vaEmp.preTax + plan.va.preTax)} · Shelby ${usd(plan.shelby.preTax)}</span></span>
               <span class="ledger-val">−${usd(plan.totalPreTax)}</span>
             </div>`
          : ''
      }
      <div class="ledger-row" style="border-top:1px dashed var(--border);padding-top:10px;margin-top:4px;">
        <span class="ledger-label">Joint Federal Income Tax<span class="ledger-sub">After ${usd(t.creditsApplied)} credits${t.qualifiedDividends > 0 ? ` · incl. ${usd(t.qualifiedDivTax)} qual. div.` : ''}</span></span>
        <span class="ledger-val">${usd(t.federalTax)}</span>
      </div>
      ${
        t.niitTax > 0
          ? `<div class="ledger-row">
               <span class="ledger-label">+ NIIT (3.8% &gt; $250k MAGI)</span>
               <span class="ledger-val">${usd(t.niitTax)}</span>
             </div>`
          : ''
      }
      ${
        plan.addlMedicareShortfall > 1
          ? `<div class="ledger-row">
               <span class="ledger-label">+ Add’l Medicare Shortfall (0.9%)<span class="ledger-sub">Each employer only withholds above $200k individually</span></span>
               <span class="ledger-val">${usd(plan.addlMedicareShortfall)}</span>
             </div>`
          : ''
      }
      <div class="ledger-row" style="font-weight:700;">
        <span class="ledger-label">Total Federal Tax Needed</span>
        <span class="ledger-val">${usd(plan.totalJointFedNeeded)}</span>
      </div>
      <div class="ledger-row">
        <span class="ledger-label">− HCA Withheld ${srcBadge(plan.hca)}</span>
        <span class="ledger-val">−${usd(plan.hca.withheld)}</span>
      </div>
      <div class="ledger-row">
        <span class="ledger-label">− VA Regular (to Feb 20) ${srcBadge(plan.vaEmp)}</span>
        <span class="ledger-val">−${usd(plan.vaEmp.withheld)}</span>
      </div>
      <div class="ledger-row">
        <span class="ledger-label">− VA Fee Basis Withheld ${srcBadge(plan.va)}</span>
        <span class="ledger-val">−${usd(plan.va.withheld)}</span>
      </div>
      <div class="ledger-row">
        <span class="ledger-label">− Shelby Withheld ${srcBadge(plan.shelby)}</span>
        <span class="ledger-val">−${usd(plan.shelby.withheld)}</span>
      </div>
      <div class="ledger-row total">
        <span class="ledger-label">${plan.annualGap > 0 ? 'Annual Tax Gap to Cover' : 'Est. Federal Refund'}</span>
        <span class="ledger-val" style="color:${plan.annualGap > 1 ? '#A36216' : 'var(--accent-text)'};">${plan.annualGap > 0 ? usd(plan.annualGap) : `+${usd(Math.abs(plan.annualGap))}`}</span>
      </div>
    </div>

    ${
      plan.excessSsCredit > 1
        ? `<div class="notice info" style="margin-top:14px;margin-bottom:0;font-size:12px;">
             <span><strong>Separate bonus refund:</strong> Multiple W-2 EINs may over-withhold ~<strong>${usd(plan.excessSsCredit)}</strong> in Social Security tax (claimed on Form 1040 Schedule 3). That is separate from federal Box 2 income tax withholding above.</span>
           </div>`
        : ''
    }

    ${
      hasOverrides
        ? `<div style="margin-top:12px;text-align:right;">
             <button type="button" class="btn btn-sm btn-ghost" id="btn-clear-w4-overrides">Reset Custom Overrides to Auto</button>
           </div>`
        : ''
    }
  `;
}

function renderW4Tab(logged, goalSnap) {
  const { t, plan, isPlan } = computeW4Snapshot(logged, goalSnap);
  const tax = state.settings.tax;
  const w4 = state.settings.w4 || {};
  const isUnder = plan.annualGap > 1;
  const freqOptions = (selected) => `
    <option value="26" ${Number(selected) === 26 ? 'selected' : ''}>Biweekly (26/yr)</option>
    <option value="24" ${Number(selected) === 24 ? 'selected' : ''}>Semi-monthly (24/yr)</option>
    <option value="12" ${Number(selected) === 12 ? 'selected' : ''}>Monthly (12/yr)</option>
    <option value="52" ${Number(selected) === 52 ? 'selected' : ''}>Weekly (52/yr)</option>
  `;
  const filingOptions = (selected) => `
    <option value="mfj" ${selected !== 'single' ? 'selected' : ''}>MFJ (standard)</option>
    <option value="single" ${selected === 'single' ? 'selected' : ''}>Single / Step 2(c) checked</option>
  `;

  return `
    <div class="page-head">
      <div>
        <h1 class="page-title">${state.taxYear} Total W-2 &amp; Form W-4 Planner</h1>
        <p class="page-subtitle">Combine HCA, regular VA (through Feb 20), VA Fee Basis (after Feb 20), and Shelby’s W-2 to calculate the exact extra federal withholding to put on your HCA Form W-4, Step 4(c).</p>
      </div>
      <div class="head-actions">
        <div class="segmented" role="group" aria-label="W-2 income source">
          <button type="button" class="seg-btn ${!isPlan ? 'active' : ''}" data-tax-src="logged">Logged</button>
          <button type="button" class="seg-btn ${isPlan ? 'active' : ''}" data-tax-src="plan">Goal Plan</button>
        </div>
      </div>
    </div>

    <div class="kpi-strip" style="margin-bottom:20px;">
      <div class="kpi-card">
        <div class="kpi-label">Total Household W-2 Gross</div>
        <div class="kpi-value tabular" id="w4-kpi-gross">${usd(plan.totalW2Gross)}</div>
        <div class="kpi-sub" id="w4-kpi-taxable">Box 1 taxable: ${usd(plan.totalW2Taxable)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Joint Fed. Tax Needed</div>
        <div class="kpi-value tabular" id="w4-kpi-needed">${usd(plan.totalJointFedNeeded)}</div>
        <div class="kpi-sub" id="w4-kpi-needed-sub">${plan.addlMedicareShortfall > 1 ? `Incl. ${usd(plan.addlMedicareShortfall)} Add’l Med. gap` : 'Income tax + NIIT'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Est. / Actual Withheld</div>
        <div class="kpi-value tabular" id="w4-kpi-withheld">${usd(plan.totalFedWithheld)}</div>
        <div class="kpi-sub">HCA + VA Reg. + VA Fee + Shelby</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Put on HCA W-4 Step 4(c)</div>
        <div class="kpi-value tabular" id="w4-kpi-step4c" style="color:${isUnder ? '#A36216' : 'var(--accent-text)'};">${usd(plan.extraPerHcaPaycheck)}<span style="font-size:13px;font-weight:600;">/chk</span></div>
        <div class="kpi-sub" id="w4-kpi-step4c-sub">${isUnder ? `Covers ${usd(plan.annualGap)} shortfall` : 'On track — no extra needed'}</div>
      </div>
    </div>

    <div class="settings-grid">
      <div style="display:flex;flex-direction:column;gap:20px;">
        <!-- HCA W-2 -->
        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:10px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">1. HCA W-2 (Oviedo + Osceola)</h2>
              <p class="card-desc">Highest-paying ongoing job — extra Step 4(c) withholding goes here.</p>
            </div>
            <span class="pill-ok">Primary W-2</span>
          </div>
          <div class="form-grid">
            <div class="field">
              <label>Est. Gross W-2 <span class="field-hint">${isPlan ? 'Goal Plan' : 'Logged'}</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="text" class="input tabular" id="w4-hca-gross-disp" value="${Math.round(plan.hca.gross).toLocaleString()}" disabled /></div>
            </div>
            <div class="field">
              <label>Pre-Tax Deductions <span class="field-hint">401k / HSA / Health</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="text" class="input tabular" id="w4-hca-pre-disp" value="${Math.round(plan.hca.preTax).toLocaleString()}" disabled /></div>
            </div>
            <div class="field">
              <label for="w4-hca-filing">Current HCA W-4 Setting</label>
              <select id="w4-hca-filing" class="select" data-w4-field="hcaFiling">${filingOptions(w4.hcaFiling)}</select>
            </div>
            <div class="field">
              <label for="w4-hca-freq">Pay Frequency</label>
              <select id="w4-hca-freq" class="select" data-w4-field="hcaPayFreq">${freqOptions(w4.hcaPayFreq)}</select>
            </div>
            <div class="field">
              <label for="w4-hca-rem">Remaining HCA Paychecks <span class="field-hint">This year</span></label>
              <input type="number" id="w4-hca-rem" class="input tabular" min="1" max="52" step="1" data-w4-field="hcaRemainingPaychecks" value="${plan.hca.remainingPaychecks}" />
            </div>
            <div class="field">
              <label for="w4-hca-ovr">Box 2 Withheld Override <span class="field-hint">Optional ($)</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-hca-ovr" class="input tabular" min="0" step="100" data-w4-override="hcaWithheldOverride" placeholder="Auto: ${Math.round(plan.hca.autoWithheld).toLocaleString()}" value="${plan.hca.override !== null ? plan.hca.override : ''}" /></div>
            </div>
          </div>
        </section>

        <!-- VA W-2 #1: Regular Employment (through Feb 20) -->
        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:10px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">2. VA Regular Employee W-2 (through Feb 20)</h2>
              <p class="card-desc">Salaried/regular VA W-2 wages before resigning on Feb 20, plus any final accrued leave payout.</p>
            </div>
            <span class="pill-pending">Ends Feb 20</span>
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="w4-va-extra" title="Gross W-2 wages from your regular VA employment through Feb 20 plus any final leave payout. Included in all tax totals and excess SS calculation.">Gross W-2 (incl. Final Payout)</label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-va-extra" class="input tabular" min="0" step="250" data-w4-tax-field="extraVaW2" value="${tax.extraVaW2 || 0}" /></div>
            </div>
            <div class="field">
              <label for="w4-va-emp-filing">VA Regular W-4 Setting</label>
              <select id="w4-va-emp-filing" class="select" data-w4-field="vaEmpFiling">${filingOptions(w4.vaEmpFiling)}</select>
            </div>
            <div class="field">
              <label for="w4-va-emp-freq">Pay Frequency</label>
              <select id="w4-va-emp-freq" class="select" data-w4-field="vaEmpPayFreq">${freqOptions(w4.vaEmpPayFreq)}</select>
            </div>
            <div class="field">
              <label for="w4-va-emp-checks">Paychecks Received <span class="field-hint">e.g. 4 through Feb 20</span></label>
              <input type="number" id="w4-va-emp-checks" class="input tabular" min="1" max="52" step="1" data-w4-field="vaEmpPaychecks" value="${plan.vaEmp.paychecks}" />
            </div>
            <div class="field full">
              <label for="w4-va-emp-ovr">VA Regular Box 2 Withheld Override <span class="field-hint">Paystub / W-2 ($) — optional</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-va-emp-ovr" class="input tabular" min="0" step="100" data-w4-override="vaEmpWithheldOverride" placeholder="Auto: ${Math.round(plan.vaEmp.autoWithheld).toLocaleString()}" value="${plan.vaEmp.override !== null ? plan.vaEmp.override : ''}" /></div>
            </div>
          </div>
        </section>

        <!-- VA W-2 #2: Fee Basis (after Feb 20) -->
        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:10px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">3. VA Fee Basis W-2 (after Feb 20)</h2>
              <p class="card-desc">Shifts logged or planned after returning as Fee Basis (may issue a separate W-2 EIN).</p>
            </div>
            <span class="pill-pending">Starts after Feb 20</span>
          </div>
          <div class="form-grid">
            <div class="field">
              <label>VA Fee Basis Shift Gross <span class="field-hint">${isPlan ? 'Goal Plan' : 'Logged'}</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="text" class="input tabular" id="w4-va-shift-disp" value="${Math.round(plan.va.shiftGross).toLocaleString()}" disabled /></div>
            </div>
            <div class="field">
              <label for="w4-va-filing">VA Fee Basis W-4 Setting</label>
              <select id="w4-va-filing" class="select" data-w4-field="vaFiling">${filingOptions(w4.vaFiling)}</select>
            </div>
            <div class="field">
              <label for="w4-va-freq">Pay Frequency</label>
              <select id="w4-va-freq" class="select" data-w4-field="vaPayFreq">${freqOptions(w4.vaPayFreq)}</select>
            </div>
            <div class="field">
              <label for="w4-va-checks">Fee Basis Paychecks <span class="field-hint">Rest of year (e.g. 20)</span></label>
              <input type="number" id="w4-va-checks" class="input tabular" min="1" max="52" step="1" data-w4-field="vaPaychecks" value="${plan.va.paychecks}" />
            </div>
            <div class="field full">
              <label for="w4-va-ovr">VA Fee Basis Box 2 Withheld Override <span class="field-hint">Paystub / W-2 ($) — optional</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-va-ovr" class="input tabular" min="0" step="100" data-w4-override="vaWithheldOverride" placeholder="Auto: ${Math.round(plan.va.autoWithheld).toLocaleString()}" value="${plan.va.override !== null ? plan.va.override : ''}" /></div>
            </div>
            <div class="field full">
              <label class="check-row">
                <input type="checkbox" id="chk-va-fee-separate-ein" ${plan.vaFeeSeparateEin ? 'checked' : ''} />
                <span>Treat VA Fee Basis as a <strong>separate W-2 EIN</strong> from regular VA employment (affects excess Social Security &amp; Add’l Medicare estimates)</span>
              </label>
            </div>
          </div>
        </section>

        <!-- Shelby W-2 -->
        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:10px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">4. ${esc(w4.shelbyLabel || 'Shelby (Spouse)')} W-2</h2>
              <p class="card-desc">Synced directly with Spouse Gross &amp; Pre-Tax Deductions on Tax &amp; Deductions.</p>
            </div>
            <span class="pill-ok">Spouse W-2</span>
          </div>
          <div class="form-grid">
            <div class="field">
              <label for="w4-shelby-gross">Annual Gross W-2</label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-shelby-gross" class="input tabular" min="0" step="1000" data-w4-tax-field="spouseGrossW2" value="${tax.spouseGrossW2 || 0}" /></div>
            </div>
            <div class="field">
              <label for="w4-shelby-pre">Pre-Tax Deductions <span class="field-hint">401k / HSA / Health</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-shelby-pre" class="input tabular" min="0" step="500" data-w4-tax-field="spousePreTax" value="${tax.spousePreTax || 0}" /></div>
            </div>
            <div class="field">
              <label for="w4-shelby-filing">Shelby’s W-4 Setting</label>
              <select id="w4-shelby-filing" class="select" data-w4-field="shelbyFiling">${filingOptions(w4.shelbyFiling)}</select>
            </div>
            <div class="field">
              <label for="w4-shelby-freq">Pay Frequency</label>
              <select id="w4-shelby-freq" class="select" data-w4-field="shelbyPayFreq">${freqOptions(w4.shelbyPayFreq)}</select>
            </div>
            <div class="field full">
              <label for="w4-shelby-ovr">Shelby’s Box 2 Withheld Override <span class="field-hint">Optional — leave blank for Pub 15-T auto-est.</span></label>
              <div class="input-money"><span class="prefix">$</span><input type="number" id="w4-shelby-ovr" class="input tabular" min="0" step="100" data-w4-override="shelbyWithheldOverride" placeholder="Auto: ${Math.round(plan.shelby.autoWithheld).toLocaleString()}" value="${plan.shelby.override !== null ? plan.shelby.override : ''}" /></div>
            </div>
          </div>
        </section>

        <!-- Non-W-2 & Credits Snapshot -->
        <section class="surface card-pad">
          <div class="card-title-row" style="margin-bottom:8px;">
            <div>
              <h2 class="card-title" style="margin-bottom:2px;">5. Non-W-2 Income, Deductions &amp; Credits</h2>
              <p class="card-desc">Included automatically in your joint tax total above (no payroll withholding).</p>
            </div>
            <button type="button" class="btn btn-sm" data-jump-tab="taxes">Edit in Tax &amp; Deductions</button>
          </div>
          <div class="ledger-rows">
            <div class="ledger-row">
              <span class="ledger-label">Brokerage Dividends (1099-DIV)<span class="ledger-sub">Qualified ${usd(t.qualifiedDividends)} · Non-qual. ${usd(t.nonQualifiedDividends)}</span></span>
              <span class="ledger-val">${usd(t.totalDividends)}</span>
            </div>
            <div class="ledger-row">
              <span class="ledger-label">Other Ordinary Income (Interest / STCG)</span>
              <span class="ledger-val">${usd(t.otherIncome)}</span>
            </div>
            <div class="ledger-row">
              <span class="ledger-label">${t.useStandardDeduction ? 'Standard Deduction (MFJ)' : 'Itemized Deduction'}</span>
              <span class="ledger-val">−${usd(t.standardOrItemized)}</span>
            </div>
            <div class="ledger-row" style="border-bottom:none;">
              <span class="ledger-label">Child Tax Credit + Other Credits</span>
              <span class="ledger-val" style="color:var(--accent-text);">−${usd(t.creditsApplied)}</span>
            </div>
          </div>
        </section>
      </div>

      <div class="sticky-summary" style="display:flex;flex-direction:column;gap:20px;">
        <section class="surface card-pad" id="w4-summary-card">
          ${renderW4SummaryInner(plan, t, goalSnap)}
        </section>
      </div>
    </div>
  `;
}

/* ---------------- Modals ---------------- */

function renderModal() {
  const { type, data } = state.modal;

  if (type === 'shift') {
    const isEdit = Boolean(data.id);
    const f = getFacility(data.facilityId);
    const baseGross = (Number(data.hours) || 0) * (Number(data.hourlyRate) || 0);
    const existingDiff = Number(data.differential) || 0;
    const is15x = isTimeAndHalfShift(data);
    const hasCustomDiff = existingDiff !== 0 && !is15x;
    const halfBonus = Math.round(baseGross * 0.5 * 100) / 100;
    const previewGross = baseGross + existingDiff;

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-header">
            <h2 class="modal-title" id="modal-title">${isEdit ? 'Edit Shift' : 'Log Shift'}</h2>
            <button type="button" class="icon-btn" id="modal-close" aria-label="Close">${ICONS.x}</button>
          </div>
          <form id="shift-form">
            <div class="modal-body">
              <div class="form-grid">
                <div class="field full">
                  <label for="sf-facility">Facility</label>
                  <select id="sf-facility" class="select">
                    ${state.settings.facilities
                      .map(
                        (fac) =>
                          `<option value="${fac.id}" ${fac.id === f.id ? 'selected' : ''}>${esc(fac.name)} (${usdExact(fac.hourlyRate)}/hr · ${fac.shiftHours}h)</option>`
                      )
                      .join('')}
                  </select>
                </div>

                <div class="field">
                  <label for="sf-date">Shift Date</label>
                  <input id="sf-date" type="date" class="input" value="${esc(data.shiftDate)}" required />
                </div>

                <div class="field">
                  <label for="sf-status">Status</label>
                  <select id="sf-status" class="select">
                    <option value="completed" ${data.status === 'completed' ? 'selected' : ''}>Completed</option>
                    <option value="scheduled" ${data.status === 'scheduled' ? 'selected' : ''}>Scheduled</option>
                  </select>
                </div>

                <div class="field">
                  <label for="sf-hours">Hours</label>
                  <input id="sf-hours" type="number" step="0.25" min="0.25" max="48" class="input" value="${data.hours}" required />
                </div>

                <div class="field">
                  <label for="sf-rate">Hourly Rate ($)</label>
                  <input id="sf-rate" type="number" step="0.5" min="0" class="input" value="${data.hourlyRate}" required />
                </div>

                <div class="field full">
                  <label class="bonus-toggle-card ${is15x ? 'active' : ''}" id="sf-bonus-card" for="sf-is-15x">
                    <span class="bonus-toggle-left">
                      <input id="sf-is-15x" type="checkbox" ${is15x ? 'checked' : ''} />
                      <span>
                        <span class="bonus-toggle-title" style="display:block;">Bonus / Holiday Differential (1.5×)</span>
                        <span class="bonus-toggle-sub" style="display:block;">Multiplies this shift's pay by 1.5×</span>
                      </span>
                    </span>
                    <span class="bonus-toggle-amt tabular" id="sf-15x-amt">+${usdExact(halfBonus)}</span>
                  </label>
                  <details style="margin-top:6px;" ${hasCustomDiff ? 'open' : ''}>
                    <summary style="font-size:12px;color:var(--ink-muted);cursor:pointer;user-select:none;">Custom flat bonus / stipend ($) instead</summary>
                    <div style="margin-top:8px;">
                      <input id="sf-diff" type="number" step="10" class="input" style="width:100%;" placeholder="0" value="${hasCustomDiff ? existingDiff : ''}" />
                    </div>
                  </details>
                </div>

                <div class="field full">
                  <label for="sf-notes">Notes <span class="field-hint">Optional</span></label>
                  <input id="sf-notes" type="text" class="input" placeholder="e.g. Night shift, holiday coverage…" value="${esc(data.notes || '')}" />
                </div>
              </div>

              <div class="shift-preview-box">
                <span id="sf-preview-label">${is15x ? 'Shift Gross Pay (1.5×)' : 'Shift Gross Pay'}</span>
                <span id="sf-preview-gross" class="tabular">${usdExact(previewGross)}</span>
              </div>
            </div>
            <div class="modal-footer">
              ${
                isEdit
                  ? `<button type="button" class="btn btn-danger-ghost" id="sf-delete" style="margin-right:auto;color:var(--danger);">Delete</button>`
                  : ''
              }
              <button type="button" class="btn" id="modal-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Add Shift'}</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  if (type === 'calendar-sync') {
    const cfg = state.calendarConfig || { feeds: [], rules: [], lastSyncedAt: null };
    const facilities = state.settings.facilities;
    const report = state.syncReport;
    const unmatched = report?.unmatchedTitles || [];
    const lastSyncText = cfg.lastSyncedAt
      ? `Last synced ${new Date(cfg.lastSyncedAt).toLocaleString()}`
      : 'Not synced yet';

    const facOptionsHtml = (selectedVal, includeAuto = false, includeIgnore = false) => {
      const parts = [];
      if (includeAuto) {
        parts.push(`<option value="auto" ${selectedVal === 'auto' ? 'selected' : ''}>Use matching rules (HCA / Qgenda)</option>`);
      }
      if (includeIgnore) {
        parts.push(`<option value="" ${!selectedVal ? 'selected' : ''}>— Choose —</option>`);
      }
      for (const f of facilities) {
        parts.push(`<option value="${f.id}" ${selectedVal === f.id ? 'selected' : ''}>${esc(f.name)}</option>`);
      }
      if (includeIgnore) {
        parts.push(`<option value="ignore" ${selectedVal === 'ignore' ? 'selected' : ''}>Ignore this title</option>`);
      }
      return parts.join('');
    };

    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal modal-wide" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-header">
            <div>
              <h2 class="modal-title" id="modal-title">Calendar Sync (Google / VA / Qgenda)</h2>
              <p class="card-desc">${esc(lastSyncText)} · Syncs ${state.taxYear} shifts automatically on load</p>
            </div>
            <button type="button" class="icon-btn" id="modal-close" aria-label="Close">${ICONS.x}</button>
          </div>
          <div class="modal-body">
            <div class="sync-section">
              <div class="sync-section-head">
                <div>
                  <h3 class="card-title" style="font-size:14.5px;">Direct Google Calendar Sync (Recommended)</h3>
                  <p class="card-desc">Reads your VA &amp; subscribed HCA/Qgenda calendars straight from Google Calendar — works even when no secret <code>.ics</code> link exists.</p>
                </div>
                ${
                  cfg.googleConnected
                    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
                         <button type="button" class="btn btn-sm" id="btn-refresh-gcal-list">${ICONS.sync} Refresh List</button>
                         <button type="button" class="btn btn-sm" id="btn-disconnect-gcal" style="color:var(--danger);">Disconnect</button>
                       </div>`
                    : client.mode === 'remote'
                      ? `<a href="/auth/google?calendar=1" class="btn btn-primary btn-sm" style="text-decoration:none;">${ICONS.google} Connect Google Calendar</a>`
                      : `<span class="pill-pending">Deploy to Cloudflare to connect</span>`
                }
              </div>

              ${
                cfg.googleConnected
                  ? state.googleCalLoading
                    ? `<div class="notice info" style="margin-bottom:0;font-size:12.5px;">Loading calendars from your Google account…</div>`
                    : state.googleCalError
                      ? `<div class="sync-report-line err" style="margin-bottom:0;">
                           <span>${esc(state.googleCalError)}</span>
                           <a href="/auth/google?calendar=1" class="btn btn-sm" style="text-decoration:none;flex-shrink:0;">Reconnect</a>
                         </div>`
                      : Array.isArray(state.googleCalList) && state.googleCalList.length > 0
                        ? `<div style="display:flex;flex-direction:column;gap:8px;">
                             ${state.googleCalList
                               .map((gcal, idx) => {
                                 const saved = (cfg.googleCalendars || []).find((c) => c.id === gcal.id);
                                 const checked = Boolean(saved && saved.enabled !== false);
                                 const defFac = saved?.defaultFacilityId || 'auto';
                                 const hMode = saved?.hoursMode || 'facility';
                                 return `
                                   <div class="sync-feed-card" style="margin-bottom:0;padding:10px 12px;">
                                     <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                                       <label class="check-row" style="font-weight:600;color:var(--ink);font-size:13px;">
                                         <input type="checkbox" data-gcal-check="${idx}" data-gcal-id="${esc(gcal.id)}" data-gcal-label="${esc(gcal.summary)}" ${checked ? 'checked' : ''} />
                                         <span style="display:inline-flex;align-items:center;gap:6px;">
                                           ${gcal.backgroundColor ? `<span class="fac-swatch" style="background:${esc(gcal.backgroundColor)};width:9px;height:9px;"></span>` : ''}
                                           ${esc(gcal.summary)}${gcal.primary ? ' <span style="font-size:11px;color:var(--ink-muted);font-weight:500;">(Primary)</span>' : ''}
                                         </span>
                                       </label>
                                       <div style="display:flex;gap:8px;flex-wrap:wrap;">
                                         <select class="select" style="padding:4px 8px;font-size:12px;" data-gcal-fac="${idx}" ${checked ? '' : 'disabled'}>
                                           ${facOptionsHtml(defFac, true, false)}
                                         </select>
                                         <select class="select" style="padding:4px 8px;font-size:12px;" data-gcal-hours="${idx}" ${checked ? '' : 'disabled'}>
                                           <option value="facility" ${hMode !== 'event' ? 'selected' : ''}>Facility hrs (12/12/10)</option>
                                           <option value="event" ${hMode === 'event' ? 'selected' : ''}>Event duration</option>
                                         </select>
                                       </div>
                                     </div>
                                   </div>
                                 `;
                               })
                               .join('')}
                           </div>`
                        : `<div class="notice info" style="margin-bottom:0;font-size:12.5px;">Connected to Google Calendar. Click <strong>Refresh List</strong> to choose your VA and HCA/Qgenda calendars.</div>`
                  : `<div class="notice info" style="margin-bottom:0;font-size:12.5px;">
                       <span>Uses read-only Google Calendar access so you can check your <strong>VA</strong> and <strong>HCA / Qgenda</strong> calendars directly — zero HTTP 401 errors.</span>
                     </div>`
              }
            </div>

            <div class="sync-section" style="padding-top:14px;border-top:1px solid var(--border);">
              <div class="sync-section-head">
                <div>
                  <h3 class="card-title" style="font-size:14.5px;">Optional: Secret iCal Feeds (.ics URL)</h3>
                  <p class="card-desc">Only needed for calendars that provide a <code>/private-.../basic.ics</code> link or direct Qgenda <code>webcal://</code> URL.</p>
                </div>
                <button type="button" class="btn btn-sm" id="btn-add-feed">${ICONS.plus} Add Feed</button>
              </div>

              ${
                cfg.feeds.length === 0
                  ? `<p class="card-desc" style="font-size:12.5px;">No separate .ics URL feeds added.</p>`
                  : cfg.feeds
                      .map(
                        (feed, idx) => `
                          <div class="sync-feed-card" data-feed-idx="${idx}">
                            <div class="sync-feed-row">
                              <div class="field">
                                <label>Feed Label</label>
                                <input type="text" class="input" data-feed-label="${idx}" placeholder="e.g. VA Calendar or HCA / Qgenda" value="${esc(feed.label || '')}" />
                              </div>
                              <div class="field">
                                <label>Default Facility</label>
                                <select class="select" data-feed-fac="${idx}">
                                  ${facOptionsHtml(feed.defaultFacilityId || 'auto', true, false)}
                                </select>
                              </div>
                            </div>
                            <div class="field">
                              <label>Secret iCal (.ics) URL</label>
                              <input type="url" class="input" data-feed-url="${idx}" placeholder="https://calendar.google.com/calendar/ical/.../basic.ics" value="${esc(feed.url || '')}" />
                            </div>
                            <div class="sync-feed-actions">
                              <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
                                <label class="check-row" style="font-size:12px;">
                                  <input type="checkbox" data-feed-enabled="${idx}" ${feed.enabled !== false ? 'checked' : ''} />
                                  <span>Enabled</span>
                                </label>
                                <select class="select" style="padding:4px 8px;font-size:12px;" data-feed-hours="${idx}" title="How to set shift length">
                                  <option value="facility" ${feed.hoursMode !== 'event' ? 'selected' : ''}>Hours: Facility default (12h / 12h / 10h)</option>
                                  <option value="event" ${feed.hoursMode === 'event' ? 'selected' : ''}>Hours: Event duration from calendar</option>
                                </select>
                              </div>
                              <button type="button" class="btn-danger-ghost btn-sm" data-del-feed="${idx}" style="color:var(--danger);display:inline-flex;align-items:center;gap:4px;">${ICONS.trash} Remove</button>
                            </div>
                          </div>
                        `
                      )
                      .join('')
              }
            </div>

            ${
              report?.feedReports?.length
                ? `<div class="sync-section">
                     <h3 class="card-title" style="font-size:14px;margin-bottom:8px;">Latest Sync Report (${report.year})</h3>
                     ${report.feedReports
                       .map((fr) =>
                         fr.ok
                           ? `<div class="sync-report-line">
                                <span><strong>${esc(fr.label)}</strong></span>
                                <span class="tabular">${fr.matched} synced · ${fr.ignored} ignored · ${fr.unmatchedCount} unmapped</span>
                              </div>`
                           : `<div class="sync-report-line err">
                                <span><strong>${esc(fr.label)}</strong></span>
                                <span>${esc(fr.error)}</span>
                              </div>`
                       )
                       .join('')}
                   </div>`
                : ''
            }

            ${
              unmatched.length > 0
                ? `<div class="sync-section unmatched-box">
                     <div class="sync-section-head">
                       <div>
                         <h3 class="card-title" style="font-size:14.5px;">Map Unrecognized Event Titles (${unmatched.length})</h3>
                         <p class="card-desc">Choose what each Qgenda/calendar code means once — future syncs will remember it automatically.</p>
                       </div>
                       <button type="button" class="btn btn-primary btn-sm" id="btn-apply-unmatched" ${state.syncBusy ? 'disabled' : ''}>Save Rules &amp; Re-Sync</button>
                     </div>
                     ${unmatched
                       .map(
                         (u, i) => `
                           <div class="unmatched-row">
                             <div>
                               <div class="unmatched-title">${esc(u.title)}</div>
                               <div class="unmatched-meta">${u.count} event${u.count === 1 ? '' : 's'} · sample ${u.sampleDate}${u.sampleHours ? ` (${u.sampleHours}h)` : ''} · ${esc(u.feedLabel || '')}</div>
                             </div>
                             <select class="select" data-unmatched-title="${esc(u.title)}" data-unmatched-idx="${i}">
                               ${facOptionsHtml('', false, true)}
                             </select>
                           </div>
                         `
                       )
                       .join('')}
                   </div>`
                : ''
            }

            <div class="sync-section">
              <div class="sync-section-head">
                <div>
                  <h3 class="card-title" style="font-size:14.5px;">Title Matching Rules (Qgenda Codes)</h3>
                  <p class="card-desc">If an event title or location contains the text below (case-insensitive), assign it automatically.</p>
                </div>
                <button type="button" class="btn btn-sm" id="btn-add-rule">${ICONS.plus} Add Rule</button>
              </div>
              <div class="rule-list">
                ${
                  cfg.rules.length === 0
                    ? `<p class="card-desc" style="font-size:12.5px;">No custom rules yet. Built-in hints already match <em>Oviedo</em>, <em>Osceola</em>, and <em>VA</em>.</p>`
                    : cfg.rules
                        .map(
                          (r, idx) => `
                            <div class="rule-row">
                              <input type="text" class="input" data-rule-pattern="${idx}" placeholder="e.g. OVD-ED-D or OSC_FSER" value="${esc(r.pattern || '')}" />
                              <select class="select" data-rule-fac="${idx}">
                                ${facOptionsHtml(r.facilityId, false, true)}
                              </select>
                              <button type="button" class="btn-danger-ghost" data-del-rule="${idx}" title="Delete rule">${ICONS.trash}</button>
                            </div>
                          `
                        )
                        .join('')
                }
              </div>
            </div>

            <div class="sync-section" style="padding-top:12px;border-top:1px solid var(--border);">
              <div class="sync-section-head" style="margin-bottom:0;">
                <div>
                  <h3 class="card-title" style="font-size:13.5px;">Or upload an exported <code>.ics</code> file</h3>
                  <p class="card-desc" style="font-size:12px;">Useful for one-off imports or testing rules on a downloaded calendar file.</p>
                </div>
                <label class="btn btn-sm" style="cursor:pointer;">
                  Choose .ics File
                  <input type="file" id="input-ics-file" accept=".ics,text/calendar" style="display:none;" />
                </label>
              </div>
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn" id="modal-cancel">Close</button>
            <button type="button" class="btn" id="btn-save-cal-cfg" ${state.syncBusy ? 'disabled' : ''}>Save Settings</button>
            <button type="button" class="btn btn-primary" id="btn-run-cal-sync" ${state.syncBusy ? 'disabled' : ''}>
              ${ICONS.sync} ${state.syncBusy ? 'Syncing…' : `Save &amp; Sync ${state.taxYear}`}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  return '';
}

/* ---------------- Event Binding ---------------- */

function bindTaxSourceButtons() {
  document.querySelectorAll('[data-tax-src]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.taxViewSource = btn.dataset.taxSrc;
      render();
    });
  });
}

function bindEvents(logged, goalSnap) {
  // Brand & nav tabs
  document.getElementById('brand-home')?.addEventListener('click', (e) => {
    e.preventDefault();
    state.activeTab = 'overview';
    render();
  });

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      state.menuOpen = false;
      render();
    });
  });

  document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.jumpTab;
      render();
    });
  });

  // Dynamic year switch dropdown
  document.getElementById('select-tax-year')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === '__add__') {
      const suggestion = Math.min(2040, Math.max(...state.availableYears) + 1);
      const raw = window.prompt('Enter a tax year to add (2020–2040):', String(suggestion));
      const y = Number(raw);
      if (!raw || !Number.isInteger(y) || y < 2020 || y > 2040) {
        render();
        return;
      }
      state.hiddenYears = state.hiddenYears.filter((hy) => hy !== y);
      saveHiddenYears();
      mergeYears([y]);
      await loadYear(y);
      await client.saveSettings(y, state.settings).catch(() => {});
      toast(`Added ${y} tax year`);
      return;
    }
    const y = Number(val);
    if (y && y !== state.taxYear) {
      await loadYear(y);
      toast(`Switched to ${y} tax year`);
    }
  });

  // Manage Tax Years controls (inside Tax & Deductions)
  document.getElementById('form-add-year')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const y = Number(document.getElementById('input-new-year')?.value);
    if (!Number.isInteger(y) || y < 2020 || y > 2040) {
      toast('Enter a valid year between 2020 and 2040');
      return;
    }
    state.hiddenYears = state.hiddenYears.filter((hy) => hy !== y);
    saveHiddenYears();
    mergeYears([y]);
    await loadYear(y);
    await client.saveSettings(y, state.settings).catch(() => {});
    toast(`Opened ${y} tax year`);
  });

  document.querySelectorAll('[data-open-year]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const y = Number(btn.dataset.openYear);
      await loadYear(y);
      toast(`Switched to ${y} tax year`);
    });
  });

  document.querySelectorAll('[data-hide-year]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const y = Number(btn.dataset.hideYear);
      if (!state.hiddenYears.includes(y)) {
        state.hiddenYears.push(y);
        saveHiddenYears();
        toast(`Hid ${y} from dropdown (data stays safely in D1)`);
        render();
      }
    });
  });

  document.querySelectorAll('[data-unhide-year]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const y = Number(btn.dataset.unhideYear);
      state.hiddenYears = state.hiddenYears.filter((hy) => hy !== y);
      saveHiddenYears();
      toast(`Showing ${y} in dropdown`);
      render();
    });
  });

  document.querySelectorAll('[data-clear-year]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const y = Number(btn.dataset.clearYear);
      if (!window.confirm(`Permanently delete ALL shifts logged for ${y}? This cannot be undone.`)) return;
      await client.clearShifts(y);
      if (y === state.taxYear) state.shifts = [];
      toast(`Cleared all shifts for ${y}`);
      render();
    });
  });

  // Theme toggle
  document.getElementById('btn-theme')?.addEventListener('click', () => {
    applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    render();
  });

  // Account menu
  document.getElementById('btn-user-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.menuOpen = !state.menuOpen;
    render();
  });

  document.getElementById('menu-export')?.addEventListener('click', () => {
    state.menuOpen = false;
    client.exportBackup(state.taxYear);
    render();
  });

  document.getElementById('menu-auth-preview')?.addEventListener('click', () => {
    state.menuOpen = false;
    state.previewAuthScreen = true;
    render();
  });

  document.getElementById('menu-signout')?.addEventListener('click', () => client.signOut());

  // Close dropdown on outside click
  if (state.menuOpen) {
    const closeMenu = () => {
      state.menuOpen = false;
      render();
    };
    setTimeout(() => document.addEventListener('click', closeMenu, { once: true }), 0);
  }

  // Clear sample shifts
  document.getElementById('btn-clear-sample')?.addEventListener('click', async () => {
    await client.clearShifts(state.taxYear);
    state.shifts = [];
    toast(`Cleared ${state.taxYear} sample shifts`);
    render();
  });

  // Open modals
  const openAddShift = (dateOverride) => {
    const defFac = state.settings.facilities[1] || state.settings.facilities[0];
    const defaultDate =
      dateOverride ||
      (todayIso().startsWith(String(state.taxYear)) ? todayIso() : `${state.taxYear}-01-15`);
    state.modal = {
      type: 'shift',
      data: {
        facilityId: defFac.id,
        shiftDate: defaultDate,
        hours: defFac.shiftHours,
        hourlyRate: defFac.hourlyRate,
        status: 'scheduled',
        differential: 0,
        notes: '',
      },
    };
    render();
  };

  document.getElementById('btn-open-add')?.addEventListener('click', () => openAddShift());
  document.getElementById('btn-empty-add')?.addEventListener('click', () => openAddShift());

  document.getElementById('btn-load-sample')?.addEventListener('click', async () => {
    const samples = buildSampleShifts(state.taxYear);
    await client.bulkCreateShifts(samples, state.taxYear);
    await loadYear(state.taxYear);
    toast(`Loaded sample ${state.taxYear} shifts`);
  });

  bindTaxSourceButtons();

  // Goal Target input & presets
  const targetInput = document.getElementById('input-goal-target');
  if (targetInput) {
    targetInput.addEventListener('input', () => {
      const val = Math.max(0, Number(targetInput.value) || 0);
      state.settings.goal.targetNet = val;
      updateGoalLiveDOM(null);
      scheduleSaveSettings();
    });
    targetInput.addEventListener('change', () => render());
  }

  document.querySelectorAll('[data-goal-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.goal.targetNet = Number(btn.dataset.goalPreset);
      scheduleSaveSettings();
      render();
    });
  });

  document.querySelectorAll('[data-goal-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.goal.mode = btn.dataset.goalMode;
      scheduleSaveSettings();
      render();
    });
  });

  // Set Auto-Balance role
  document.querySelectorAll('[data-set-balancer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.settings.goal.balancerId = btn.dataset.setBalancer;
      scheduleSaveSettings();
      render();
    });
  });

  // Coupled range sliders (live 60fps in-place update!)
  document.querySelectorAll('[data-shift-slider]').forEach((slider) => {
    slider.addEventListener('input', () => {
      const fid = slider.dataset.shiftSlider;
      const val = Math.max(0, Math.round(Number(slider.value) || 0));

      // If the user explicitly drags the balancer slider, swap balancer to another facility
      // so the user always sees one slider compensate when they drag another!
      if (fid === state.settings.goal.balancerId) {
        const alt = state.settings.facilities.find((x) => x.id !== fid);
        if (alt) {
          state.settings.goal.balancerId = alt.id;
          // Reflect active pill change cleanly
          document.querySelectorAll('[data-set-balancer]').forEach((b) => {
            const active = b.dataset.setBalancer === alt.id;
            b.classList.toggle('active', active);
            b.textContent = active ? 'Auto-Balancing ✓' : 'Set as Auto-Balance';
          });
          document.querySelectorAll('[data-slider-row]').forEach((r) => {
            r.classList.toggle('is-balancer', r.dataset.sliderRow === alt.id);
          });
        }
      }

      state.settings.goal.planShifts[fid] = val;
      updateGoalLiveDOM(fid);
    });
    slider.addEventListener('change', () => {
      scheduleSaveSettings();
    });
  });

  // Numeric shift inputs
  document.querySelectorAll('[data-shift-num]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const fid = inp.dataset.shiftNum;
      const val = Math.max(0, Math.round(Number(inp.value) || 0));
      if (fid === state.settings.goal.balancerId) {
        const alt = state.settings.facilities.find((x) => x.id !== fid);
        if (alt) state.settings.goal.balancerId = alt.id;
      }
      state.settings.goal.planShifts[fid] = val;
      updateGoalLiveDOM(fid);
      scheduleSaveSettings();
    });
    inp.addEventListener('change', () => render());
  });

  // Stepper buttons
  document.querySelectorAll('[data-step-fac]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fid = btn.dataset.stepFac;
      const delta = Number(btn.dataset.step);
      const cur = Number(state.settings.goal.planShifts[fid]) || 0;
      const next = Math.max(0, cur + delta);
      if (fid === state.settings.goal.balancerId) {
        const alt = state.settings.facilities.find((x) => x.id !== fid);
        if (alt) state.settings.goal.balancerId = alt.id;
      }
      state.settings.goal.planShifts[fid] = next;
      scheduleSaveSettings();
      render();
    });
  });

  // Sync sliders from logged shifts
  document.getElementById('btn-sync-from-logged')?.addEventListener('click', () => {
    for (const f of state.settings.facilities) {
      state.settings.goal.planShifts[f.id] = logged.byFacility[f.id].totalCount;
    }
    state.settings.goal.mode = 'total_year';
    scheduleSaveSettings();
    toast('Synced sliders to your logged shifts');
    render();
  });

  // Shift Log filters
  document.getElementById('filter-facility')?.addEventListener('change', (e) => {
    state.filters.facility = e.target.value;
    render();
  });
  document.getElementById('filter-status')?.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    render();
  });
  document.getElementById('filter-search')?.addEventListener('input', (e) => {
    state.filters.search = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const el = document.getElementById('filter-search');
    if (el) {
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  });

  // Export CSV
  document.getElementById('btn-export-csv')?.addEventListener('click', () => {
    const header = ['Date', 'Facility', 'Status', 'Hours', 'HourlyRate', 'Differential', 'GrossPay', 'Notes'];
    const rows = state.shifts.map((s) => {
      const f = getFacility(s.facilityId);
      return [
        s.shiftDate,
        `"${f.name.replace(/"/g, '""')}"`,
        s.status,
        s.hours,
        s.hourlyRate,
        s.differential || 0,
        shiftGross(s).toFixed(2),
        `"${String(s.notes || '').replace(/"/g, '""')}"`,
      ].join(',');
    });
    const blob = new Blob([[header.join(','), ...rows].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `netpaylog-shifts-${state.taxYear}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast('Exported CSV');
  });

  // Shift row actions
  document.querySelectorAll('[data-toggle-status]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const s = state.shifts.find((x) => x.id === btn.dataset.toggleStatus);
      if (!s) return;
      const updated = { ...s, status: s.status === 'completed' ? 'scheduled' : 'completed' };
      try {
        await client.updateShift(updated);
        Object.assign(s, updated);
        toast(`Marked ${updated.status}`);
        render();
      } catch (err) {
        toast(err?.message || 'Could not update shift status');
      }
    });
  });

  document.querySelectorAll('[data-edit-shift]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const s = state.shifts.find((x) => x.id === el.dataset.editShift);
      if (!s) return;
      state.modal = { type: 'shift', data: { ...s } };
      render();
    });
  });

  document.querySelectorAll('[data-dup-shift]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const s = state.shifts.find((x) => x.id === btn.dataset.dupShift);
      if (!s) return;
      const copy = { ...s };
      delete copy.id;
      const created = await client.createShift(copy);
      state.shifts.push(created);
      state.shifts.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
      toast('Duplicated shift');
      render();
    });
  });

  document.querySelectorAll('[data-del-shift]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.delShift;
      await client.deleteShift(id, state.taxYear);
      state.shifts = state.shifts.filter((x) => x.id !== id);
      toast('Shift deleted');
      render();
    });
  });

  // Calendar actions
  document.getElementById('cal-prev')?.addEventListener('click', () => {
    state.calMonth = (state.calMonth + 11) % 12;
    render();
  });
  document.getElementById('cal-next')?.addEventListener('click', () => {
    state.calMonth = (state.calMonth + 1) % 12;
    render();
  });
  document.querySelectorAll('[data-cal-date]').forEach((cell) => {
    cell.addEventListener('click', () => openAddShift(cell.dataset.calDate));
  });

  // Tax & Deductions form
  const syncTaxTabSummary = (source = '') => {
    const updatedStats = computeLoggedStats();
    const updatedGoal = state.taxViewSource === 'plan' ? computeGoalSnapshot(updatedStats) : null;
    const t = updatedGoal ? updatedGoal.taxPlan : updatedStats.taxAll;
    const ctcHint = document.getElementById('ctc-live-hint');
    if (ctcHint) {
      ctcHint.textContent =
        t.numKids > 0
          ? `${usd(t.childTaxCredit)} credit${t.ctcPhaseoutReduction > 0 ? ` (−${usd(t.ctcPhaseoutReduction)} phase-out)` : ''}`
          : `${usd(t.ctcPerChild)}/child`;
    }
    const divHint = document.getElementById('div-tax-hint');
    if (divHint) {
      divHint.innerHTML =
        t.totalDividends > 0
          ? `Est. tax bill: <strong>${usd(t.dividendTaxBill)}</strong>${t.niitOnDividends > 0 ? ` (incl. ${usd(t.niitOnDividends)} NIIT)` : ''}`
          : '0%/15%/20% + 3.8% NIIT > $250k';
    }
    const splitHint = document.getElementById('div-split-hint');
    if (splitHint) {
      splitHint.textContent =
        t.totalDividends > 0
          ? t.cashDividends <= 0
            ? `100% reinvested (${usd(t.reinvestedDividends)} DRIP)`
            : t.reinvestedDividends <= 0
              ? `100% cash (${usd(t.cashDividends)} living income)`
              : `${usd(t.cashDividends)} cash · ${usd(t.reinvestedDividends)} DRIP`
          : '0% cash (all DRIP)';
    }
    const rng = document.getElementById('rng-div-cash-pct');
    if (rng) {
      if (source !== 'range') rng.value = Math.round(t.dividendCashPct);
      rng.style.background = `linear-gradient(to right, var(--accent) 0%, var(--accent) ${t.dividendCashPct}%, var(--bg-subtle) ${t.dividendCashPct}%, var(--bg-subtle) 100%)`;
    }
    const amtInp = document.getElementById('inp-div-cash-amt');
    if (amtInp) {
      amtInp.max = String(Math.round(t.totalDividends));
      amtInp.disabled = t.totalDividends <= 0;
      if (source !== 'amt') amtInp.value = String(Math.round(t.cashDividends));
    }
    const pctLabel = document.getElementById('div-cash-pct-label');
    if (pctLabel) {
      pctLabel.textContent = `${Number(t.dividendCashPct.toFixed(1))}%`;
    }
    const box = document.getElementById('taxes-tab-summary');
    if (box) {
      box.innerHTML = renderTaxesTabSummaryInner(t, updatedGoal);
      bindTaxSourceButtons();
    }
  };

  document.querySelectorAll('[data-tax-field]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const field = inp.dataset.taxField;
      state.settings.tax[field] = Math.max(0, Number(inp.value) || 0);
      scheduleSaveSettings();
      syncTaxTabSummary('field');
    });
  });

  document.getElementById('rng-div-cash-pct')?.addEventListener('input', (e) => {
    const p = Math.min(100, Math.max(0, Number(e.target.value) || 0));
    state.settings.tax.dividendCashPct = p;
    state.settings.tax.dividendsReinvested = p === 0;
    scheduleSaveSettings();
    syncTaxTabSummary('range');
  });

  document.getElementById('inp-div-cash-amt')?.addEventListener('input', (e) => {
    const total =
      Math.max(0, Number(state.settings.tax.qualifiedDividends) || 0) +
      Math.max(0, Number(state.settings.tax.nonQualifiedDividends) || 0);
    const amt = Math.max(0, Math.min(total, Number(e.target.value) || 0));
    const p = total > 0 ? Math.round((amt / total) * 10000) / 100 : 0;
    state.settings.tax.dividendCashPct = p;
    state.settings.tax.dividendsReinvested = p === 0;
    scheduleSaveSettings();
    syncTaxTabSummary('amt');
  });

  document.getElementById('chk-std-ded')?.addEventListener('change', (e) => {
    state.settings.tax.useStandardDeduction = e.target.checked;
    scheduleSaveSettings();
    render();
  });

  document.getElementById('chk-same-ein')?.addEventListener('change', (e) => {
    state.settings.tax.oviedoOsceolaSameEin = e.target.checked;
    scheduleSaveSettings();
    toast(e.target.checked ? 'Grouped Oviedo & Osceola under 1 W-2 EIN' : 'Split Oviedo & Osceola into separate W-2 EINs');
    render();
  });

  // Total W-2 & Form W-4 Planner controls
  const bindW4SummaryButtons = () => {
    document.getElementById('btn-copy-w4')?.addEventListener('click', async (e) => {
      const val = e.currentTarget.dataset.copyVal || '0';
      try {
        await navigator.clipboard.writeText(val);
        toast(`Copied $${val} for HCA W-4 Step 4(c)`);
      } catch {
        toast(`Step 4(c) amount: $${val} per paycheck`);
      }
    });
    document.getElementById('btn-clear-w4-overrides')?.addEventListener('click', () => {
      state.settings.w4 = state.settings.w4 || {};
      state.settings.w4.hcaWithheldOverride = null;
      state.settings.w4.vaEmpWithheldOverride = null;
      state.settings.w4.vaWithheldOverride = null;
      state.settings.w4.shelbyWithheldOverride = null;
      scheduleSaveSettings();
      toast('Reset Box 2 overrides to IRS Pub 15-T auto-estimates');
      render();
    });
  };

  const syncW4UI = () => {
    const updatedStats = computeLoggedStats();
    const updatedGoal = state.taxViewSource === 'plan' ? computeGoalSnapshot(updatedStats) : null;
    const { t, plan } = computeW4Snapshot(updatedStats, updatedGoal);
    const isUnder = plan.annualGap > 1;

    const elGross = document.getElementById('w4-kpi-gross');
    if (elGross) elGross.textContent = usd(plan.totalW2Gross);
    const elTaxable = document.getElementById('w4-kpi-taxable');
    if (elTaxable) elTaxable.textContent = `Box 1 taxable: ${usd(plan.totalW2Taxable)}`;
    const elNeeded = document.getElementById('w4-kpi-needed');
    if (elNeeded) elNeeded.textContent = usd(plan.totalJointFedNeeded);
    const elNeededSub = document.getElementById('w4-kpi-needed-sub');
    if (elNeededSub) {
      elNeededSub.textContent =
        plan.addlMedicareShortfall > 1
          ? `Incl. ${usd(plan.addlMedicareShortfall)} Add’l Med. gap`
          : 'Income tax + NIIT';
    }
    const elWithheld = document.getElementById('w4-kpi-withheld');
    if (elWithheld) elWithheld.textContent = usd(plan.totalFedWithheld);
    const elStep = document.getElementById('w4-kpi-step4c');
    if (elStep) {
      elStep.style.color = isUnder ? '#A36216' : 'var(--accent-text)';
      elStep.innerHTML = `${usd(plan.extraPerHcaPaycheck)}<span style="font-size:13px;font-weight:600;">/chk</span>`;
    }
    const elStepSub = document.getElementById('w4-kpi-step4c-sub');
    if (elStepSub) {
      elStepSub.textContent = isUnder
        ? `Covers ${usd(plan.annualGap)} shortfall`
        : 'On track — no extra needed';
    }
    const hcaOvr = document.getElementById('w4-hca-ovr');
    if (hcaOvr) hcaOvr.placeholder = `Auto: ${Math.round(plan.hca.autoWithheld).toLocaleString()}`;
    const vaEmpOvr = document.getElementById('w4-va-emp-ovr');
    if (vaEmpOvr) vaEmpOvr.placeholder = `Auto: ${Math.round(plan.vaEmp.autoWithheld).toLocaleString()}`;
    const vaOvr = document.getElementById('w4-va-ovr');
    if (vaOvr) vaOvr.placeholder = `Auto: ${Math.round(plan.va.autoWithheld).toLocaleString()}`;
    const shelbyOvr = document.getElementById('w4-shelby-ovr');
    if (shelbyOvr) shelbyOvr.placeholder = `Auto: ${Math.round(plan.shelby.autoWithheld).toLocaleString()}`;

    const hcaGrossDisp = document.getElementById('w4-hca-gross-disp');
    if (hcaGrossDisp) hcaGrossDisp.value = Math.round(plan.hca.gross).toLocaleString();
    const hcaPreDisp = document.getElementById('w4-hca-pre-disp');
    if (hcaPreDisp) hcaPreDisp.value = Math.round(plan.hca.preTax).toLocaleString();
    const vaShiftDisp = document.getElementById('w4-va-shift-disp');
    if (vaShiftDisp) vaShiftDisp.value = Math.round(plan.va.shiftGross).toLocaleString();

    const summary = document.getElementById('w4-summary-card');
    if (summary) {
      summary.innerHTML = renderW4SummaryInner(plan, t, updatedGoal);
      bindW4SummaryButtons();
    }
  };

  bindW4SummaryButtons();

  document.querySelectorAll('[data-w4-field]').forEach((el) => {
    const evt = el.tagName === 'SELECT' ? 'change' : 'input';
    el.addEventListener(evt, () => {
      state.settings.w4 = state.settings.w4 || {};
      const field = el.dataset.w4Field;
      if (field.endsWith('Filing')) {
        state.settings.w4[field] = el.value === 'single' ? 'single' : 'mfj';
      } else {
        state.settings.w4[field] = Math.max(1, Math.min(52, Math.round(Number(el.value) || 26)));
      }
      scheduleSaveSettings();
      syncW4UI();
    });
  });

  document.querySelectorAll('[data-w4-override]').forEach((el) => {
    el.addEventListener('input', () => {
      state.settings.w4 = state.settings.w4 || {};
      const field = el.dataset.w4Override;
      const raw = el.value.trim();
      state.settings.w4[field] = raw === '' ? null : Math.max(0, Number(raw) || 0);
      scheduleSaveSettings();
      syncW4UI();
    });
  });

  document.querySelectorAll('[data-w4-tax-field]').forEach((el) => {
    el.addEventListener('input', () => {
      const field = el.dataset.w4TaxField;
      state.settings.tax[field] = Math.max(0, Number(el.value) || 0);
      scheduleSaveSettings();
      syncW4UI();
    });
  });

  document.getElementById('chk-va-fee-separate-ein')?.addEventListener('change', (e) => {
    state.settings.w4 = state.settings.w4 || {};
    state.settings.w4.vaFeeSeparateEin = e.target.checked;
    scheduleSaveSettings();
    toast(
      e.target.checked
        ? 'VA Fee Basis counted as separate W-2 EIN'
        : 'VA Regular & Fee Basis combined under 1 W-2 EIN'
    );
    syncW4UI();
  });

  document.querySelectorAll('[data-fac-name]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const f = getFacility(inp.dataset.facName);
      f.name = inp.value;
      scheduleSaveSettings();
    });
  });
  document.querySelectorAll('[data-fac-rate]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const f = getFacility(inp.dataset.facRate);
      f.hourlyRate = Math.max(0, Number(inp.value) || 0);
      scheduleSaveSettings();
    });
  });
  document.querySelectorAll('[data-fac-hours]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const f = getFacility(inp.dataset.facHours);
      f.shiftHours = Math.max(0.5, Number(inp.value) || 1);
      scheduleSaveSettings();
    });
  });

  document.getElementById('btn-reset-rates')?.addEventListener('click', () => {
    state.settings.facilities = createDefaultSettings(state.taxYear).facilities;
    scheduleSaveSettings();
    toast('Reset Oviedo, Osceola & VA default rates');
    render();
  });

  // Modal bindings
  const closeModal = () => {
    state.modal = null;
    render();
  };
  document.getElementById('modal-close')?.addEventListener('click', closeModal);
  document.getElementById('modal-cancel')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  // Shift form handlers
  const shiftForm = document.getElementById('shift-form');
  if (shiftForm) {
    const facSel = document.getElementById('sf-facility');
    const hrsInp = document.getElementById('sf-hours');
    const rateInp = document.getElementById('sf-rate');
    const is15xChk = document.getElementById('sf-is-15x');
    const bonusCard = document.getElementById('sf-bonus-card');
    const halfAmtEl = document.getElementById('sf-15x-amt');
    const diffInp = document.getElementById('sf-diff');
    const previewLabel = document.getElementById('sf-preview-label');
    const preview = document.getElementById('sf-preview-gross');

    const computeEffectiveDiff = () => {
      const base = (Number(hrsInp.value) || 0) * (Number(rateInp.value) || 0);
      if (is15xChk?.checked) return Math.round(base * 0.5 * 100) / 100;
      return Number(diffInp?.value) || 0;
    };

    const updatePreview = () => {
      const base = (Number(hrsInp.value) || 0) * (Number(rateInp.value) || 0);
      const halfBonus = Math.round(base * 0.5 * 100) / 100;
      const checked = Boolean(is15xChk?.checked);
      if (halfAmtEl) halfAmtEl.textContent = `+${usdExact(halfBonus)}`;
      if (bonusCard) bonusCard.classList.toggle('active', checked);
      if (previewLabel) previewLabel.textContent = checked ? 'Shift Gross Pay (1.5×)' : 'Shift Gross Pay';
      preview.textContent = usdExact(base + computeEffectiveDiff());
    };

    facSel.addEventListener('change', () => {
      const f = getFacility(facSel.value);
      hrsInp.value = f.shiftHours;
      rateInp.value = f.hourlyRate;
      updatePreview();
    });
    hrsInp.addEventListener('input', updatePreview);
    rateInp.addEventListener('input', updatePreview);
    is15xChk?.addEventListener('change', () => {
      if (is15xChk.checked && diffInp) diffInp.value = '';
      updatePreview();
    });
    diffInp?.addEventListener('input', () => {
      if (Number(diffInp.value) && is15xChk?.checked) is15xChk.checked = false;
      updatePreview();
    });

    document.getElementById('sf-delete')?.addEventListener('click', async () => {
      const id = state.modal.data.id;
      await client.deleteShift(id, state.taxYear);
      state.shifts = state.shifts.filter((x) => x.id !== id);
      state.modal = null;
      toast('Shift deleted');
      render();
    });

    shiftForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = shiftForm.querySelector('button[type="submit"]');
      const shiftDate = document.getElementById('sf-date').value;
      const shiftYear = Number(shiftDate.slice(0, 4)) || state.taxYear;
      const payload = {
        ...state.modal.data,
        facilityId: facSel.value,
        shiftDate,
        taxYear: shiftYear,
        status: document.getElementById('sf-status').value,
        hours: Number(hrsInp.value),
        hourlyRate: Number(rateInp.value),
        differential: computeEffectiveDiff(),
        notes: document.getElementById('sf-notes').value.trim(),
      };

      if (submitBtn) submitBtn.disabled = true;
      try {
        if (payload.id) {
          const updated = await client.updateShift(payload);
          const idx = state.shifts.findIndex((x) => x.id === updated.id);
          if (idx !== -1) state.shifts[idx] = updated;
          toast(is15xChk?.checked ? 'Shift updated (1.5× saved)' : 'Shift updated');
        } else {
          const created = await client.createShift(payload);
          if (created.taxYear === state.taxYear) {
            state.shifts.push(created);
          } else {
            toast(`Saved to ${created.taxYear} calendar`);
          }
          toast('Shift added');
        }
        state.shifts.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
        state.modal = null;
        render();
      } catch (err) {
        toast(err?.message || 'Could not save shift');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  }

  // Open Calendar Sync modal
  document.getElementById('btn-open-sync')?.addEventListener('click', async () => {
    try {
      state.calendarConfig = {
        feeds: [],
        googleCalendars: [],
        rules: [],
        lastSyncedAt: null,
        googleConnected: false,
        ...(await client.getCalendarConfig()),
      };
    } catch {}
    state.modal = { type: 'calendar-sync', data: {} };
    render();
    if (state.calendarConfig.googleConnected && !state.googleCalList) {
      await fetchGoogleCalList();
      if (state.modal?.type === 'calendar-sync') render();
    }
  });

  // Calendar Sync modal controls
  if (state.modal?.type === 'calendar-sync') {
    const cfg = state.calendarConfig;
    if (!Array.isArray(cfg.googleCalendars)) cfg.googleCalendars = [];

    const readFormIntoConfig = () => {
      // Read selected Google Calendars
      const gcalChecks = document.querySelectorAll('[data-gcal-check]');
      if (gcalChecks.length > 0) {
        const selected = [];
        gcalChecks.forEach((chk) => {
          const idx = chk.dataset.gcalCheck;
          if (!chk.checked) return;
          const facEl = document.querySelector(`[data-gcal-fac="${idx}"]`);
          const hrsEl = document.querySelector(`[data-gcal-hours="${idx}"]`);
          selected.push({
            id: chk.dataset.gcalId,
            label: chk.dataset.gcalLabel,
            enabled: true,
            defaultFacilityId: facEl ? facEl.value : 'auto',
            hoursMode: hrsEl ? hrsEl.value : 'facility',
            useBuiltinHints: true,
          });
        });
        cfg.googleCalendars = selected;
      }

      document.querySelectorAll('[data-feed-label]').forEach((el) => {
        const i = Number(el.dataset.feedLabel);
        if (cfg.feeds[i]) cfg.feeds[i].label = el.value;
      });
      document.querySelectorAll('[data-feed-url]').forEach((el) => {
        const i = Number(el.dataset.feedUrl);
        if (cfg.feeds[i]) cfg.feeds[i].url = el.value;
      });
      document.querySelectorAll('[data-feed-fac]').forEach((el) => {
        const i = Number(el.dataset.feedFac);
        if (cfg.feeds[i]) cfg.feeds[i].defaultFacilityId = el.value;
      });
      document.querySelectorAll('[data-feed-hours]').forEach((el) => {
        const i = Number(el.dataset.feedHours);
        if (cfg.feeds[i]) cfg.feeds[i].hoursMode = el.value;
      });
      document.querySelectorAll('[data-feed-enabled]').forEach((el) => {
        const i = Number(el.dataset.feedEnabled);
        if (cfg.feeds[i]) cfg.feeds[i].enabled = el.checked;
      });
      document.querySelectorAll('[data-rule-pattern]').forEach((el) => {
        const i = Number(el.dataset.rulePattern);
        if (cfg.rules[i]) cfg.rules[i].pattern = el.value;
      });
      document.querySelectorAll('[data-rule-fac]').forEach((el) => {
        const i = Number(el.dataset.ruleFac);
        if (cfg.rules[i]) cfg.rules[i].facilityId = el.value;
      });
    };

    // Enable/disable dropdowns inline when checking a Google Calendar
    document.querySelectorAll('[data-gcal-check]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = chk.dataset.gcalCheck;
        const facEl = document.querySelector(`[data-gcal-fac="${idx}"]`);
        const hrsEl = document.querySelector(`[data-gcal-hours="${idx}"]`);
        if (facEl) facEl.disabled = !chk.checked;
        if (hrsEl) hrsEl.disabled = !chk.checked;
        readFormIntoConfig();
      });
    });

    document.getElementById('btn-refresh-gcal-list')?.addEventListener('click', async () => {
      readFormIntoConfig();
      await fetchGoogleCalList();
      render();
    });

    document.getElementById('btn-disconnect-gcal')?.addEventListener('click', async () => {
      try {
        state.calendarConfig = await client.disconnectGoogleCalendar();
        state.googleCalList = null;
        state.googleCalError = '';
        toast('Disconnected Google Calendar');
        render();
      } catch (err) {
        toast(err.message || 'Could not disconnect');
      }
    });

    document.getElementById('btn-add-feed')?.addEventListener('click', () => {
      readFormIntoConfig();
      const idx = cfg.feeds.length;
      cfg.feeds.push({
        id: `feed-${Date.now().toString(36)}-${idx}`,
        label: idx === 0 ? 'VA Calendar' : idx === 1 ? 'HCA / Qgenda' : `Calendar ${idx + 1}`,
        url: '',
        enabled: true,
        defaultFacilityId: idx === 0 ? 'va' : 'auto',
        hoursMode: 'facility',
        useBuiltinHints: true,
      });
      render();
    });

    document.querySelectorAll('[data-del-feed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        readFormIntoConfig();
        cfg.feeds.splice(Number(btn.dataset.delFeed), 1);
        render();
      });
    });

    document.getElementById('btn-add-rule')?.addEventListener('click', () => {
      readFormIntoConfig();
      cfg.rules.push({
        id: `rule-${Date.now().toString(36)}`,
        pattern: '',
        facilityId: 'oviedo',
        matchType: 'contains',
        matchField: 'summary_and_location',
      });
      render();
    });

    document.querySelectorAll('[data-del-rule]').forEach((btn) => {
      btn.addEventListener('click', () => {
        readFormIntoConfig();
        cfg.rules.splice(Number(btn.dataset.delRule), 1);
        render();
      });
    });

    document.getElementById('btn-save-cal-cfg')?.addEventListener('click', async () => {
      readFormIntoConfig();
      try {
        state.calendarConfig = await client.saveCalendarConfig(cfg);
        toast('Calendar settings saved');
        render();
      } catch (err) {
        toast(err.message || 'Could not save calendar settings');
      }
    });

    const runSaveAndSync = async () => {
      readFormIntoConfig();
      state.syncBusy = true;
      render();
      try {
        state.calendarConfig = await client.saveCalendarConfig(cfg);
        const report = await client.syncCalendars(state.taxYear);
        state.syncReport = report;
        state.shifts = report.shifts;
        state.calendarConfig.lastSyncedAt = report.lastSyncedAt;
        toast(`Synced ${report.totalMatched} shifts${report.unmatchedTitles?.length ? ` (${report.unmatchedTitles.length} titles need mapping)` : ''}`);
      } catch (err) {
        toast(err.message || 'Sync failed');
      } finally {
        state.syncBusy = false;
        render();
      }
    };

    document.getElementById('btn-run-cal-sync')?.addEventListener('click', runSaveAndSync);

    document.getElementById('btn-apply-unmatched')?.addEventListener('click', async () => {
      readFormIntoConfig();
      let added = 0;
      document.querySelectorAll('[data-unmatched-title]').forEach((sel) => {
        const facId = sel.value;
        const title = sel.dataset.unmatchedTitle;
        if (facId && title) {
          cfg.rules.push({
            id: `rule-${Date.now().toString(36)}-${added}`,
            pattern: title,
            facilityId: facId,
            matchType: 'exact',
            matchField: 'summary_only',
          });
          added += 1;
        }
      });
      if (added === 0) {
        toast('Pick at least one facility or Ignore option first');
        return;
      }
      await runSaveAndSync();
    });

    document.getElementById('input-ics-file')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const icsText = await file.text();
        state.syncBusy = true;
        render();
        const report = await client.importIcsText({
          year: state.taxYear,
          label: file.name.replace(/\.ics$/i, ''),
          icsText,
          defaultFacilityId: 'auto',
          hoursMode: 'facility',
        });
        state.syncReport = {
          ...report,
          feedReports: [
            {
              label: file.name,
              ok: true,
              matched: report.totalMatched,
              ignored: report.totalIgnored,
              unmatchedCount: (report.unmatchedTitles || []).reduce((a, b) => a + b.count, 0),
            },
          ],
        };
        state.shifts = report.shifts;
        toast(`Imported ${report.totalMatched} shifts from ${file.name}`);
      } catch (err) {
        toast(err.message || 'Could not import .ics file');
      } finally {
        state.syncBusy = false;
        render();
      }
    });
  }
}

init();
