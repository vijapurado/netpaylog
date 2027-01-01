/**
 * Unified storage layer for NetPayLog.
 *
 * Automatically operates against Cloudflare Worker + D1 (/api/*) when deployed
 * and authenticated, and seamlessly falls back to localStorage for local UI preview
 * or offline exploration before Google OAuth secrets are configured.
 */

import { createDefaultSettings, buildSampleShifts } from './constants.js';

const LS_PREFIX = 'netpaylog_v1_';

function lsShiftsKey(year) {
  return `${LS_PREFIX}shifts_${year}`;
}
function lsSettingsKey(year) {
  return `${LS_PREFIX}settings_${year}`;
}
function lsInitializedKey(year) {
  return `${LS_PREFIX}init_${year}`;
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // Ignore storage quota errors
  }
}

export class DataClient {
  constructor() {
    this.mode = 'local'; // 'remote' | 'local'
    this.user = null;
    this.authInfo = {
      backendAvailable: false,
      authenticated: false,
      oauthConfigured: false,
      allowlistConfigured: false,
    };
  }

  async checkAuth() {
    try {
      const res = await fetch('/api/me', {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        // Pure Vite dev / static preview without Worker
        this.mode = 'local';
        this.authInfo = {
          backendAvailable: false,
          authenticated: false,
          oauthConfigured: false,
          allowlistConfigured: false,
        };
        return this.authInfo;
      }

      const data = await res.json();
      if (data.authenticated) {
        this.mode = 'remote';
        this.user = data.user;
        this.authInfo = {
          backendAvailable: true,
          authenticated: true,
          authMode: data.authMode,
          oauthConfigured: Boolean(data.oauthConfigured),
          allowlistConfigured: (data.allowedCount || 0) > 0,
        };
      } else {
        this.mode = 'local';
        this.user = null;
        this.authInfo = {
          backendAvailable: true,
          authenticated: false,
          oauthConfigured: Boolean(data.oauthConfigured),
          allowlistConfigured: Boolean(data.allowlistConfigured),
          hasDb: Boolean(data.hasDb),
        };
      }
      return this.authInfo;
    } catch {
      this.mode = 'local';
      this.authInfo = {
        backendAvailable: false,
        authenticated: false,
        oauthConfigured: false,
        allowlistConfigured: false,
      };
      return this.authInfo;
    }
  }

  useLocalMode() {
    this.mode = 'local';
  }

  async bootstrap(year) {
    if (this.mode === 'remote') {
      const res = await fetch(`/api/bootstrap?year=${year}`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`Failed to load data (${res.status})`);
      const data = await res.json();
      const settings = this.mergeSettings(data.settings, year);
      return {
        year,
        years: Array.isArray(data.years) ? data.years : [],
        shifts: Array.isArray(data.shifts) ? data.shifts : [],
        settings,
      };
    }

    // Local mode
    const initialized = localStorage.getItem(lsInitializedKey(year));
    let shifts = readJson(lsShiftsKey(year), null);
    let settings = readJson(lsSettingsKey(year), null);

    if (!initialized && shifts === null) {
      // Seed clean, clearly removable sample shifts on first local run so the user sees the app alive
      shifts = buildSampleShifts(year);
      writeJson(lsShiftsKey(year), shifts);
      localStorage.setItem(lsInitializedKey(year), '1');
    }

    const yearSet = new Set([year]);
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      const m = k.match(/^netpaylog_v1_(?:shifts|settings)_(\d{4})$/);
      if (m) yearSet.add(Number(m[1]));
    }

    return {
      year,
      years: Array.from(yearSet).sort((a, b) => a - b),
      shifts: Array.isArray(shifts) ? shifts : [],
      settings: this.mergeSettings(settings, year),
    };
  }

  mergeSettings(saved, year) {
    const defaults = createDefaultSettings(year);
    if (!saved || typeof saved !== 'object') return defaults;
    return {
      taxYear: year,
      facilities:
        Array.isArray(saved.facilities) && saved.facilities.length > 0
          ? saved.facilities
          : defaults.facilities,
      tax: { ...defaults.tax, ...(saved.tax || {}) },
      goal: {
        ...defaults.goal,
        ...(saved.goal || {}),
        planShifts: {
          ...defaults.goal.planShifts,
          ...((saved.goal && saved.goal.planShifts) || {}),
        },
        lockedIds: Array.isArray(saved.goal?.lockedIds) ? saved.goal.lockedIds : [],
      },
      w4: { ...defaults.w4, ...(saved.w4 || {}) },
    };
  }

  async createShift(shift) {
    if (this.mode === 'remote') {
      const res = await fetch('/api/shifts', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shift),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to add shift');
      return (await res.json()).shift;
    }

    const newShift = {
      ...shift,
      id: shift.id || (crypto.randomUUID ? crypto.randomUUID() : `sh-${Date.now()}-${Math.random().toString(36).slice(2)}`),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const list = readJson(lsShiftsKey(newShift.taxYear), []);
    list.push(newShift);
    list.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
    writeJson(lsShiftsKey(newShift.taxYear), list);
    localStorage.setItem(lsInitializedKey(newShift.taxYear), '1');
    return newShift;
  }

  async updateShift(shift) {
    if (this.mode === 'remote') {
      const res = await fetch(`/api/shifts/${encodeURIComponent(shift.id)}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(shift),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to update shift');
      return (await res.json()).shift;
    }

    const updated = { ...shift, updatedAt: Date.now() };
    const list = readJson(lsShiftsKey(updated.taxYear), []);
    const idx = list.findIndex((s) => s.id === updated.id);
    if (idx !== -1) list[idx] = updated;
    else list.push(updated);
    list.sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
    writeJson(lsShiftsKey(updated.taxYear), list);
    return updated;
  }

  async deleteShift(shiftId, taxYear) {
    if (this.mode === 'remote') {
      const res = await fetch(`/api/shifts/${encodeURIComponent(shiftId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('Failed to delete shift');
      return true;
    }

    const list = readJson(lsShiftsKey(taxYear), []).filter((s) => s.id !== shiftId);
    writeJson(lsShiftsKey(taxYear), list);
    return true;
  }

  async bulkCreateShifts(shifts, taxYear) {
    if (this.mode === 'remote') {
      const res = await fetch('/api/shifts/bulk', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shifts }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Bulk import failed');
      return (await res.json()).shifts;
    }

    const existing = readJson(lsShiftsKey(taxYear), []);
    const map = new Map(existing.map((s) => [s.id, s]));
    for (const s of shifts) {
      const item = {
        ...s,
        id: s.id || (crypto.randomUUID ? crypto.randomUUID() : `sh-${Date.now()}-${Math.random().toString(36).slice(2)}`),
        createdAt: s.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
      map.set(item.id, item);
    }
    const merged = Array.from(map.values()).sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
    writeJson(lsShiftsKey(taxYear), merged);
    localStorage.setItem(lsInitializedKey(taxYear), '1');
    return merged;
  }

  async clearShifts(taxYear) {
    if (this.mode === 'remote') {
      const res = await fetch(`/api/shifts/clear?year=${taxYear}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error('Failed to clear shifts');
      return true;
    }

    writeJson(lsShiftsKey(taxYear), []);
    localStorage.setItem(lsInitializedKey(taxYear), '1');
    return true;
  }

  async saveSettings(year, settings) {
    if (this.mode === 'remote') {
      const res = await fetch(`/api/settings?year=${year}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) throw new Error('Failed to save settings');
      return true;
    }

    writeJson(lsSettingsKey(year), settings);
    return true;
  }

  async exportBackup(currentYear) {
    if (this.mode === 'remote') {
      window.location.href = '/api/export';
      return;
    }

    const yearSet = new Set([2026, 2027]);
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      const m = k.match(/^netpaylog_v1_(?:shifts|settings)_(\d{4})$/);
      if (m) yearSet.add(Number(m[1]));
    }
    const years = Array.from(yearSet).sort((a, b) => a - b);
    const shifts = [];
    const settings = {};
    for (const y of years) {
      shifts.push(...readJson(lsShiftsKey(y), []));
      const s = readJson(lsSettingsKey(y), null);
      if (s !== null) settings[y] = s;
    }

    const payload = {
      exportedAt: new Date().toISOString(),
      mode: 'local',
      shifts,
      settings,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `netpaylog-backup-${currentYear}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async signOut() {
    if (this.mode === 'remote') {
      await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' });
      window.location.reload();
    }
  }

  async getCalendarConfig() {
    if (this.mode === 'remote') {
      const res = await fetch('/api/calendar/config', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('Failed to load calendar settings');
      return res.json();
    }
    return readJson(`${LS_PREFIX}calendar_cfg`, { feeds: [], rules: [], lastSyncedAt: null });
  }

  async saveCalendarConfig(config) {
    if (this.mode === 'remote') {
      const res = await fetch('/api/calendar/config', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to save calendar config');
      }
      return res.json();
    }
    writeJson(`${LS_PREFIX}calendar_cfg`, config);
    return config;
  }

  async syncCalendars(year) {
    if (this.mode !== 'remote') {
      throw new Error('Live .ics URL fetching requires your deployed Cloudflare Pages site (upload an .ics file to test locally).');
    }
    const res = await fetch('/api/calendar/sync', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ year }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Calendar sync failed');
    return data;
  }

  async importIcsText(payload) {
    if (this.mode !== 'remote') {
      throw new Error('Server-side .ics import runs on your deployed Cloudflare Pages site.');
    }
    const res = await fetch('/api/calendar/import-ics', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '.ics import failed');
    return data;
  }

  async listGoogleCalendars() {
    if (this.mode !== 'remote') {
      throw new Error('Google Calendar API runs on your deployed Cloudflare Pages site.');
    }
    const res = await fetch('/api/calendar/google/calendars', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not load Google Calendars');
    return data.calendars || [];
  }

  async disconnectGoogleCalendar() {
    if (this.mode !== 'remote') return { feeds: [], googleCalendars: [], rules: [], googleConnected: false };
    const res = await fetch('/api/calendar/google/disconnect', {
      method: 'POST',
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not disconnect Google Calendar');
    return data;
  }
}
