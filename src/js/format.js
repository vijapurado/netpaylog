/**
 * Formatting helpers with consistent currency, percent, hours, and date formatting.
 */

const fmtUsd0 = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

const fmtUsd2 = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const fmtNum1 = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 1,
});

const fmtNum0 = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

export function usd(n) {
  const v = Number(n) || 0;
  return fmtUsd0.format(v);
}

export function usdExact(n) {
  const v = Number(n) || 0;
  return fmtUsd2.format(v);
}

export function pct(ratio, digits = 1) {
  return `${((Number(ratio) || 0) * 100).toFixed(digits)}%`;
}

export function num1(n) {
  return fmtNum1.format(Number(n) || 0);
}

export function num0(n) {
  return fmtNum0.format(Number(n) || 0);
}

export function formatShortDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '';
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' });
}

export function formatMonthYear(year, monthIndex) {
  return new Date(year, monthIndex, 1).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
  });
}

export function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])
  );
}
