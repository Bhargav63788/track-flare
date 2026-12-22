-- ============================================================
-- Cloudflare D1 Schema: Authentication & RBAC
-- Migration 0003: Auth Columns, Conductors, Sessions, OTPs,
--                 Password Reset Tokens, and Rate Limits
--
-- IMPORTANT: Execute this file MANUALLY in Cloudflare Dashboard
-- (D1 -> Console) or via Wrangler after 0001_initial_schema.sql.
-- This migration reuses the existing `users` table from 0001.
-- Do NOT re-run `ALTER TABLE` statements twice on the same DB.
-- ============================================================

PRAGMA foreign_keys = ON;

-- 1. Extend existing `users` table for full authentication
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1));
ALTER TABLE users ADD COLUMN phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1));
ALTER TABLE users ADD COLUMN last_login_at INTEGER;

-- Case-insensitive unique email and unique phone (allowing NULL for legacy rows)
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique
  ON users (LOWER(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
  ON users (phone) WHERE phone IS NOT NULL;

-- 2. Conductors Table (Authority-Provisioned Accounts Only)
CREATE TABLE IF NOT EXISTS conductors (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  employee_code TEXT UNIQUE,
  assigned_bus_id TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  phone_verified INTEGER NOT NULL DEFAULT 0 CHECK (phone_verified IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (assigned_bus_id) REFERENCES buses (id) ON DELETE SET NULL,
  FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_conductors_user_id ON conductors (user_id);
CREATE INDEX IF NOT EXISTS idx_conductors_active ON conductors (is_active);
CREATE INDEX IF NOT EXISTS idx_conductors_bus_id ON conductors (assigned_bus_id);

-- 3. Sessions Table (Stores ONLY SHA-256 Token Hashes)
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'conductor', 'passenger')),
  remember_me INTEGER NOT NULL DEFAULT 0 CHECK (remember_me IN (0, 1)),
  ip_address TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions (token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions (expires_at);

-- 4. OTP Verifications Table (Separate Email & SMS Challenges)
-- Stores ONLY SHA-256 OTP hashes — never plaintext OTPs.
CREATE TABLE IF NOT EXISTS otp_verifications (
  id TEXT PRIMARY KEY,
  challenge_id TEXT NOT NULL,
  user_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'password_reset', 'conductor_verify')),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  destination TEXT NOT NULL,
  otp_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  resend_count INTEGER NOT NULL DEFAULT 0,
  max_resends INTEGER NOT NULL DEFAULT 3,
  last_sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  verified_at INTEGER,
  consumed_at INTEGER,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_otp_challenge_channel ON otp_verifications (challenge_id, channel);
CREATE INDEX IF NOT EXISTS idx_otp_destination_purpose ON otp_verifications (destination, purpose);
CREATE INDEX IF NOT EXISTS idx_otp_expires_at ON otp_verifications (expires_at);

-- 5. Password Reset Tokens Table (Single-Use SHA-256 Hashes)
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pw_reset_user_id ON password_reset_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_pw_reset_token_hash ON password_reset_tokens (token_hash);
CREATE INDEX IF NOT EXISTS idx_pw_reset_expires_at ON password_reset_tokens (expires_at);

-- 6. Auth Rate Limits Table (D1-backed across all Worker isolates)
CREATE TABLE IF NOT EXISTS auth_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_window ON auth_rate_limits (window_start);
