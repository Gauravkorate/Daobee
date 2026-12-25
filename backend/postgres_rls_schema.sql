-- Daobee Production PostgreSQL Schema with Row Level Security (RLS)
-- Apply this when moving from local SQLite (data/daobee.db) to PostgreSQL / Supabase.
-- On every request transaction, the backend MUST set:
--   SELECT set_config('app.current_user_id', $1::text, true);

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(32) NOT NULL CHECK (char_length(name) >= 2),
  email VARCHAR(254) UNIQUE,
  is_guest BOOLEAN NOT NULL DEFAULT FALSE,
  password_hash TEXT,
  password_salt TEXT,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret TEXT,
  mfa_pending_secret TEXT,
  balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
  wins INTEGER NOT NULL DEFAULT 0 CHECK (wins >= 0),
  losses INTEGER NOT NULL DEFAULT 0 CHECK (losses >= 0),
  best_db NUMERIC(5, 1) NOT NULL DEFAULT 0 CHECK (best_db >= 0 AND best_db <= 140),
  avatar_file TEXT NOT NULL DEFAULT '',
  avatar_emoji VARCHAR(8) NOT NULL DEFAULT '🐝',
  age_verified BOOLEAN NOT NULL DEFAULT TRUE,
  free_games_used INTEGER NOT NULL DEFAULT 0,
  free_games_date TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  type VARCHAR(16) NOT NULL CHECK (type IN ('credit', 'debit', 'info')),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  label VARCHAR(120) NOT NULL,
  ref_id VARCHAR(120) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_transactions_user_created ON transactions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tier_amount INTEGER NOT NULL CHECK (tier_amount IN (0, 30, 50, 100)),
  duration_sec INTEGER NOT NULL CHECK (duration_sec IN (7, 11, 17)),
  player1_id UUID NOT NULL REFERENCES users(id),
  player2_id UUID REFERENCES users(id),
  is_bot BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(24) NOT NULL CHECK (status IN ('countdown', 'shouting', 'settled', 'cancelled')),
  p1_peak_db NUMERIC(5, 1) NOT NULL DEFAULT 0,
  p2_peak_db NUMERIC(5, 1) NOT NULL DEFAULT 0,
  p1_avg_db NUMERIC(5, 1) NOT NULL DEFAULT 0,
  p2_avg_db NUMERIC(5, 1) NOT NULL DEFAULT 0,
  p1_cheated BOOLEAN NOT NULL DEFAULT FALSE,
  p2_cheated BOOLEAN NOT NULL DEFAULT FALSE,
  winner_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  event VARCHAR(64) NOT NULL,
  ip_hash VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_orders (
  order_id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  amount INTEGER NOT NULL CHECK (amount >= 100),
  provider VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL,
  payment_url TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  gross_amount INTEGER NOT NULL CHECK (gross_amount >= 240),
  fee_amount INTEGER NOT NULL CHECK (fee_amount >= 0),
  net_amount INTEGER NOT NULL CHECK (net_amount >= 0),
  upi_id VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending_24h',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS avatars (
  filename TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable Row Level Security (BOLA / IDOR database-level defense-in-depth)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;

-- Users can only read/update their own row
CREATE POLICY users_self_select ON users
  FOR SELECT
  USING (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

CREATE POLICY users_self_update ON users
  FOR UPDATE
  USING (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  WITH CHECK (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

-- Transactions are strictly owner-scoped and append-only (no UPDATE/DELETE for app role)
CREATE POLICY tx_owner_select ON transactions
  FOR SELECT
  USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

CREATE POLICY tx_owner_insert ON transactions
  FOR INSERT
  WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid);

-- Players can only view matches they participated in
CREATE POLICY matches_participant_select ON matches
  FOR SELECT
  USING (
    player1_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR player2_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
  );
