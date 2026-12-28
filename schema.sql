-- NetPayLog Cloudflare D1 Schema (SQLite)
-- Stores user-scoped shift logs, facility rate configurations, tax/deduction settings,
-- goal tracker mixes, and hashed server-side OAuth sessions.

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS shifts (
  id TEXT PRIMARY KEY,
  user_email TEXT NOT NULL,
  tax_year INTEGER NOT NULL,
  facility_id TEXT NOT NULL,
  shift_date TEXT NOT NULL, -- YYYY-MM-DD
  hours REAL NOT NULL,
  hourly_rate REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'scheduled')),
  differential REAL NOT NULL DEFAULT 0, -- optional bonus/holiday/night stipend ($)
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_shifts_user_year ON shifts(user_email, tax_year, shift_date);

CREATE TABLE IF NOT EXISTS settings (
  user_email TEXT NOT NULL,
  tax_year INTEGER NOT NULL,
  payload TEXT NOT NULL, -- JSON blob: facilities, deductions, goal settings
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_email, tax_year)
);
