'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getLevelInfo } = require('./security');

const ALLOWED_TIERS = [0, 30, 50, 100];
const DAILY_FREE_GAMES = 6;

function todayIstDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function createDatabase(dataDir, options = {}) {
  if (!options.forceSqlite && process.env.DATABASE_URL && process.env.DATABASE_URL.trim()) {
    const { createPgDatabase } = require('./db_pg');
    return createPgDatabase(process.env.DATABASE_URL.trim(), dataDir);
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const avatarsDir = path.join(dataDir, 'avatars');
  fs.mkdirSync(avatarsDir, { recursive: true });

  const dbPath = path.join(dataDir, 'daobee.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE,
      is_guest INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      password_salt TEXT,
      mfa_enabled INTEGER NOT NULL DEFAULT 0,
      mfa_secret TEXT,
      mfa_pending_secret TEXT,
      balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
      wins INTEGER NOT NULL DEFAULT 0 CHECK (wins >= 0),
      losses INTEGER NOT NULL DEFAULT 0 CHECK (losses >= 0),
      best_db REAL NOT NULL DEFAULT 0 CHECK (best_db >= 0 AND best_db <= 140),
      avatar_file TEXT NOT NULL DEFAULT '',
      avatar_emoji TEXT NOT NULL DEFAULT '🐝',
      age_verified INTEGER NOT NULL DEFAULT 1,
      free_games_used INTEGER NOT NULL DEFAULT 0,
      free_games_date TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      type TEXT NOT NULL CHECK (type IN ('credit', 'debit', 'info')),
      amount INTEGER NOT NULL CHECK (amount >= 0),
      label TEXT NOT NULL,
      ref_id TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tx_user_created ON transactions (user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      tier_amount INTEGER NOT NULL CHECK (tier_amount IN (0, 30, 50, 100)),
      duration_sec INTEGER NOT NULL,
      player1_id TEXT NOT NULL,
      player2_id TEXT,
      is_bot INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      p1_peak_db REAL NOT NULL DEFAULT 0,
      p2_peak_db REAL NOT NULL DEFAULT 0,
      p1_avg_db REAL NOT NULL DEFAULT 0,
      p2_avg_db REAL NOT NULL DEFAULT 0,
      p1_cheated INTEGER NOT NULL DEFAULT 0,
      p2_cheated INTEGER NOT NULL DEFAULT 0,
      winner_id TEXT,
      created_at TEXT NOT NULL,
      settled_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      event TEXT NOT NULL,
      ip_hash TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS payment_orders (
      order_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      amount INTEGER NOT NULL CHECK (amount >= 100),
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      payment_url TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      paid_at TEXT
    );

    CREATE TABLE IF NOT EXISTS withdrawal_requests (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      gross_amount INTEGER NOT NULL CHECK (gross_amount >= 240),
      fee_amount INTEGER NOT NULL CHECK (fee_amount >= 0),
      net_amount INTEGER NOT NULL CHECK (net_amount >= 0),
      upi_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending_24h',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS avatars (
      filename TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Safe startup migrations for existing data/daobee.db files
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('free_games_used')) {
    db.exec('ALTER TABLE users ADD COLUMN free_games_used INTEGER NOT NULL DEFAULT 0');
  }
  if (!userCols.includes('free_games_date')) {
    db.exec("ALTER TABLE users ADD COLUMN free_games_date TEXT NOT NULL DEFAULT ''");
  }
  const matchesSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'matches'").get();
  if (matchesSchema && !matchesSchema.sql.includes('IN (0, 30, 50, 100)')) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE matches_v2 (
        id TEXT PRIMARY KEY,
        tier_amount INTEGER NOT NULL CHECK (tier_amount IN (0, 30, 50, 100)),
        duration_sec INTEGER NOT NULL,
        player1_id TEXT NOT NULL,
        player2_id TEXT,
        is_bot INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        p1_peak_db REAL NOT NULL DEFAULT 0,
        p2_peak_db REAL NOT NULL DEFAULT 0,
        p1_avg_db REAL NOT NULL DEFAULT 0,
        p2_avg_db REAL NOT NULL DEFAULT 0,
        p1_cheated INTEGER NOT NULL DEFAULT 0,
        p2_cheated INTEGER NOT NULL DEFAULT 0,
        winner_id TEXT,
        created_at TEXT NOT NULL,
        settled_at TEXT
      );
      INSERT INTO matches_v2 SELECT * FROM matches;
      DROP TABLE matches;
      ALTER TABLE matches_v2 RENAME TO matches;
      COMMIT;
    `);
  }

  function withTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function newId() {
    return crypto.randomUUID();
  }

  function getUserById(userId) {
    if (!userId) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(String(userId)) || null;
  }

  function getUserByEmail(email) {
    if (!email) return null;
    return db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase()) || null;
  }

  function formatProfile(userRow) {
    if (!userRow) return null;
    const txs = db
      .prepare('SELECT id, type, amount, label, created_at FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(userRow.id);

    const levelInfo = getLevelInfo(userRow.wins);
    const today = todayIstDate();
    const freeUsed = userRow.free_games_date === today ? Math.max(0, Number(userRow.free_games_used) || 0) : 0;
    const freeRemaining = Math.max(0, DAILY_FREE_GAMES - freeUsed);
    return {
      id: userRow.id,
      name: userRow.name,
      email: userRow.email || '',
      isGuest: Boolean(userRow.is_guest),
      mfaEnabled: Boolean(userRow.mfa_enabled),
      balance: Number(userRow.balance) || 0,
      wins: Number(userRow.wins) || 0,
      losses: Number(userRow.losses) || 0,
      bestDb: Number(userRow.best_db) || 0,
      freeGamesLimit: DAILY_FREE_GAMES,
      freeGamesUsed: freeUsed,
      freeGamesRemaining: freeRemaining,
      level: levelInfo.level,
      levelTitle: levelInfo.title,
      levelInfo,
      avatarUrl: userRow.avatar_file ? `/api/avatars/${userRow.avatar_file}` : '',
      avatarEmoji: userRow.avatar_emoji || '🐝',
      transactions: txs.map((t) => ({
        id: t.id,
        type: t.type,
        amount: Number(t.amount) || 0,
        label: t.label,
        at: t.created_at,
      })),
    };
  }

  function getUserProfile(userId) {
    return formatProfile(getUserById(userId));
  }

  function createUser({ name, email, passwordHash, passwordSalt, ageVerified = true }) {
    const id = newId();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, name, email, is_guest, password_hash, password_salt, balance, wins, losses, best_db, avatar_file, avatar_emoji, age_verified, created_at)
      VALUES (?, ?, ?, 0, ?, ?, 0, 0, 0, 0, '', '🐝', ?, ?)
    `).run(id, name, email.toLowerCase(), passwordHash, passwordSalt, ageVerified ? 1 : 0, now);
    return getUserById(id);
  }

  function createGuestUser() {
    const id = newId();
    const suffix = id.slice(0, 4).toUpperCase();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO users (id, name, email, is_guest, balance, wins, losses, best_db, avatar_file, avatar_emoji, age_verified, created_at)
      VALUES (?, ?, NULL, 1, 0, 0, 0, 0, '', '🐝', 1, ?)
    `).run(id, `Guest_${suffix}`, now);
    return getUserById(id);
  }

  function updateAvatar(userId, { avatarFile, avatarEmoji }) {
    const current = getUserById(userId);
    if (!current) return null;
    const nextFile = typeof avatarFile === 'string' ? avatarFile : current.avatar_file;
    const nextEmoji = typeof avatarEmoji === 'string' ? avatarEmoji : current.avatar_emoji;
    db.prepare('UPDATE users SET avatar_file = ?, avatar_emoji = ? WHERE id = ?').run(nextFile, nextEmoji, userId);
    return getUserProfile(userId);
  }

  function saveAvatarFile(filename, buffer) {
    const b64 = Buffer.from(buffer).toString('base64');
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO avatars (filename, data, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(filename) DO UPDATE SET data = excluded.data, created_at = excluded.created_at
    `).run(String(filename), b64, now);
  }

  function getAvatarFile(filename) {
    const row = db.prepare('SELECT data FROM avatars WHERE filename = ?').get(String(filename));
    if (row && row.data) {
      return Buffer.from(row.data, 'base64');
    }
    const full = path.join(avatarsDir, String(filename));
    if (full.startsWith(avatarsDir + path.sep) && fs.existsSync(full)) {
      return fs.readFileSync(full);
    }
    return null;
  }

  function deleteAvatarFile(filename) {
    if (!filename) return;
    db.prepare('DELETE FROM avatars WHERE filename = ?').run(String(filename));
    const full = path.join(avatarsDir, String(filename));
    if (full.startsWith(avatarsDir + path.sep) && fs.existsSync(full)) {
      try { fs.unlinkSync(full); } catch { /* ignore */ }
    }
  }

  function setMfaPending(userId, secret) {
    db.prepare('UPDATE users SET mfa_pending_secret = ? WHERE id = ?').run(secret, userId);
  }

  function enableMfa(userId, secret) {
    db.prepare('UPDATE users SET mfa_enabled = 1, mfa_secret = ?, mfa_pending_secret = NULL WHERE id = ?').run(secret, userId);
  }

  function disableMfa(userId) {
    db.prepare('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, mfa_pending_secret = NULL WHERE id = ?').run(userId);
  }

  function atomicDeposit({ userId, amount, label, refId }) {
    return withTransaction(() => {
      const existing = refId ? db.prepare('SELECT id FROM transactions WHERE ref_id = ?').get(refId) : null;
      if (existing) {
        return { ok: true, idempotent: true, profile: getUserProfile(userId) };
      }
      const user = getUserById(userId);
      if (!user) return { ok: false, error: 'Account not found.' };

      const clean = Math.floor(Number(amount));
      if (!Number.isSafeInteger(clean) || clean <= 0) {
        return { ok: false, error: 'Invalid deposit amount.' };
      }

      db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(clean, userId);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, ?, ?)
      `).run(newId(), userId, clean, String(label).slice(0, 120), refId || null, new Date().toISOString());

      return { ok: true, profile: getUserProfile(userId) };
    });
  }

  function atomicWithdraw({ userId, amount, label, refId }) {
    return withTransaction(() => {
      const user = getUserById(userId);
      if (!user) return { ok: false, error: 'Account not found.' };
      const clean = Math.floor(Number(amount));
      if (!Number.isSafeInteger(clean) || clean <= 0) {
        return { ok: false, error: 'Invalid withdrawal amount.' };
      }

      const update = db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').run(clean, userId, clean);
      if (update.changes === 0) {
        return { ok: false, error: `Insufficient wallet balance (₹${user.balance}).` };
      }

      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'debit', ?, ?, ?, ?)
      `).run(newId(), userId, clean, String(label).slice(0, 120), refId || null, new Date().toISOString());

      return { ok: true, profile: getUserProfile(userId) };
    });
  }

  function atomicConsumeFreeGame(userId) {
    return withTransaction(() => {
      const user = getUserById(userId);
      if (!user) return { ok: false, error: 'Account not found.' };
      const today = todayIstDate();
      const used = user.free_games_date === today ? Math.max(0, Number(user.free_games_used) || 0) : 0;
      if (used >= DAILY_FREE_GAMES) {
        return {
          ok: false,
          exhausted: true,
          error: `Daily limit reached (${DAILY_FREE_GAMES}/${DAILY_FREE_GAMES} free games used today). Come back tomorrow or deposit ₹100+ to play cash rooms!`,
        };
      }
      db.prepare('UPDATE users SET free_games_used = ?, free_games_date = ? WHERE id = ?').run(used + 1, today, userId);
      return { ok: true, profile: getUserProfile(userId) };
    });
  }

  function atomicRefundFreeGame(userId) {
    return withTransaction(() => {
      const user = getUserById(userId);
      if (!user) return null;
      const today = todayIstDate();
      if (user.free_games_date === today && (Number(user.free_games_used) || 0) > 0) {
        db.prepare('UPDATE users SET free_games_used = MAX(0, free_games_used - 1) WHERE id = ?').run(userId);
      }
      return getUserProfile(userId);
    });
  }

  function atomicDeductEntry(userId, tierAmount) {
    const stake = Math.floor(Number(tierAmount));
    if (!ALLOWED_TIERS.includes(stake)) {
      return { ok: false, error: 'Invalid room amount.' };
    }
    return withTransaction(() => {
      const user = getUserById(userId);
      if (!user) return { ok: false, error: 'Account not found.' };
      const update = db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').run(stake, userId, stake);
      if (update.changes === 0) {
        return {
          ok: false,
          insufficient: true,
          error: `Insufficient balance (₹${user.balance}). Deposit at least ₹100 in your Wallet to play.`,
        };
      }
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'debit', ?, ?, NULL, ?)
      `).run(newId(), userId, stake, `Entered ₹${stake} Shout Room`, new Date().toISOString());
      return { ok: true, profile: getUserProfile(userId) };
    });
  }

  function atomicRefundEntry(userId, tierAmount, reason = 'Refund') {
    const stake = Math.floor(Number(tierAmount));
    if (!ALLOWED_TIERS.includes(stake)) return null;
    return withTransaction(() => {
      db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(stake, userId);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, NULL, ?)
      `).run(newId(), userId, stake, String(reason).slice(0, 120), new Date().toISOString());
      return getUserProfile(userId);
    });
  }

  function createMatch({ tierAmount, durationSec, player1Id, player2Id = null, isBot = false }) {
    const id = newId();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO matches (id, tier_amount, duration_sec, player1_id, player2_id, is_bot, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'countdown', ?)
    `).run(id, tierAmount, durationSec, player1Id, player2Id, isBot ? 1 : 0, now);
    return id;
  }

  function settlePlayerInTx({ userId, stake, outcome, peakDb, cheated }) {
    const safePeak = Math.max(0, Math.min(140, Number(Number(peakDb || 0).toFixed(1)) || 0));
    const now = new Date().toISOString();
    const user = getUserById(userId);
    if (!user) return;

    if (stake === 0) {
      // Free practice battle: no wallet money changes, still tracks best dB & win/loss record
      if (!cheated && outcome === 'win') {
        db.prepare('UPDATE users SET wins = wins + 1, best_db = CASE WHEN ? > best_db THEN ? ELSE best_db END WHERE id = ?').run(safePeak, safePeak, userId);
        db.prepare("INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES (?, ?, 'info', 0, 'Free Battle Won', NULL, ?)").run(newId(), userId, now);
      } else if (!cheated && outcome === 'tie') {
        db.prepare('UPDATE users SET best_db = CASE WHEN ? > best_db THEN ? ELSE best_db END WHERE id = ?').run(safePeak, safePeak, userId);
        db.prepare("INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES (?, ?, 'info', 0, 'Free Battle Tie', NULL, ?)").run(newId(), userId, now);
      } else {
        db.prepare('UPDATE users SET losses = losses + 1, best_db = CASE WHEN ? = 0 AND ? > best_db THEN ? ELSE best_db END WHERE id = ?').run(cheated ? 1 : 0, safePeak, safePeak, userId);
        db.prepare("INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES (?, ?, 'info', 0, ?, NULL, ?)").run(
          newId(),
          userId,
          cheated ? 'Disqualified in Free Battle' : 'Free Battle Played',
          now,
        );
      }
      return;
    }

    if (!cheated && outcome === 'win') {
      const payout = stake * 2;
      db.prepare(`
        UPDATE users
        SET balance = balance + ?, wins = wins + 1, best_db = CASE WHEN ? > best_db THEN ? ELSE best_db END
        WHERE id = ?
      `).run(payout, safePeak, safePeak, userId);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, NULL, ?)
      `).run(newId(), userId, payout, `Won ₹${stake} Battle (2x Payout)`, now);
    } else if (!cheated && outcome === 'tie') {
      db.prepare(`
        UPDATE users
        SET balance = balance + ?, best_db = CASE WHEN ? > best_db THEN ? ELSE best_db END
        WHERE id = ?
      `).run(stake, safePeak, safePeak, userId);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, NULL, ?)
      `).run(newId(), userId, stake, `₹${stake} Battle Tie Refund`, now);
    } else {
      db.prepare(`
        UPDATE users
        SET losses = losses + 1, best_db = CASE WHEN ? = 0 AND ? > best_db THEN ? ELSE best_db END
        WHERE id = ?
      `).run(cheated ? 1 : 0, safePeak, safePeak, userId);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'info', 0, ?, NULL, ?)
      `).run(
        newId(),
        userId,
        cheated ? `Disqualified in ₹${stake} Room (₹0 payout)` : `Lost ₹${stake} Battle (₹0 payout)`,
        now,
      );
    }
  }

  function settleMatchAtomic({
    matchId,
    tierAmount,
    player1Id,
    player2Id,
    isBot,
    p1Outcome,
    p2Outcome,
    p1PeakDb,
    p2PeakDb,
    p1AvgDb,
    p2AvgDb,
    p1Cheated,
    p2Cheated,
    winnerId,
  }) {
    return withTransaction(() => {
      const existing = db.prepare('SELECT status FROM matches WHERE id = ?').get(matchId);
      if (!existing || existing.status === 'settled') {
        return {
          alreadySettled: true,
          p1Profile: getUserProfile(player1Id),
          p2Profile: !isBot && player2Id ? getUserProfile(player2Id) : null,
        };
      }

      const now = new Date().toISOString();
      db.prepare(`
        UPDATE matches
        SET status = 'settled', p1_peak_db = ?, p2_peak_db = ?, p1_avg_db = ?, p2_avg_db = ?,
            p1_cheated = ?, p2_cheated = ?, winner_id = ?, settled_at = ?
        WHERE id = ?
      `).run(
        p1PeakDb, p2PeakDb, p1AvgDb, p2AvgDb,
        p1Cheated ? 1 : 0, p2Cheated ? 1 : 0, winnerId || null, now, matchId,
      );

      settlePlayerInTx({
        userId: player1Id,
        stake: tierAmount,
        outcome: p1Outcome,
        peakDb: p1PeakDb,
        cheated: p1Cheated,
      });

      if (!isBot && player2Id) {
        settlePlayerInTx({
          userId: player2Id,
          stake: tierAmount,
          outcome: p2Outcome,
          peakDb: p2PeakDb,
          cheated: p2Cheated,
        });
      }

      return {
        alreadySettled: false,
        p1Profile: getUserProfile(player1Id),
        p2Profile: !isBot && player2Id ? getUserProfile(player2Id) : null,
      };
    });
  }

  function createPaymentOrder({ orderId, userId, amount, provider = 'upi_gateway', paymentUrl = '' }) {
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO payment_orders (order_id, user_id, amount, provider, status, payment_url, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `).run(String(orderId), String(userId), Math.floor(Number(amount)), String(provider), String(paymentUrl), now);
    return getPaymentOrder(orderId);
  }

  function getPaymentOrder(orderId) {
    if (!orderId) return null;
    return db.prepare('SELECT * FROM payment_orders WHERE order_id = ?').get(String(orderId)) || null;
  }

  function getPendingPaymentOrders(userId, limit = 5) {
    if (!userId) return [];
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));
    return db.prepare(
      "SELECT * FROM payment_orders WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT ?",
    ).all(String(userId), safeLimit);
  }

  function listPaymentOrders(status = 'all', limit = 100) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const allowed = ['pending', 'paid', 'rejected'];
    const filterStatus = allowed.includes(status) ? status : null;
    const sql = filterStatus
      ? `SELECT p.*, u.name AS user_name, u.email AS user_email
         FROM payment_orders p
         LEFT JOIN users u ON u.id = p.user_id
         WHERE p.status = ?
         ORDER BY p.created_at DESC LIMIT ?`
      : `SELECT p.*, u.name AS user_name, u.email AS user_email
         FROM payment_orders p
         LEFT JOIN users u ON u.id = p.user_id
         ORDER BY p.created_at DESC LIMIT ?`;
    const rows = filterStatus
      ? db.prepare(sql).all(filterStatus, safeLimit)
      : db.prepare(sql).all(safeLimit);
    return rows.map((r) => ({
      orderId: r.order_id,
      userId: r.user_id,
      userName: r.user_name || 'Player',
      userEmail: r.user_email || '',
      amount: Number(r.amount) || 0,
      provider: r.provider,
      status: r.status,
      paymentUrl: r.payment_url || '',
      createdAt: r.created_at,
      paidAt: r.paid_at || '',
    }));
  }

  function rejectPaymentOrder(orderId) {
    if (!orderId) return { ok: false, error: 'Missing order ID.' };
    const info = db.prepare("UPDATE payment_orders SET status = 'rejected' WHERE order_id = ? AND status = 'pending'").run(String(orderId));
    if (info.changes === 0) {
      return { ok: false, error: 'Deposit order not found or already processed.' };
    }
    return { ok: true };
  }

  function markOrderPaidAndCreditAtomic({ orderId, userId, amount }) {
    return withTransaction(() => {
      const order = getPaymentOrder(orderId);
      if (!order) return { ok: false, error: 'Order not found.' };
      if (userId && order.user_id !== userId) return { ok: false, error: 'Order does not belong to this account.' };

      if (order.status === 'paid') {
        return { ok: true, idempotent: true, profile: getUserProfile(order.user_id) };
      }

      const creditAmount = Math.floor(Number(order.amount || amount));
      const now = new Date().toISOString();
      db.prepare("UPDATE payment_orders SET status = 'paid', paid_at = ? WHERE order_id = ?").run(now, order.order_id);
      db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(creditAmount, order.user_id);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, ?, ?)
      `).run(newId(), order.user_id, creditAmount, `UPI Deposit (${order.order_id})`, order.order_id, now);

      return { ok: true, idempotent: false, profile: getUserProfile(order.user_id) };
    });
  }

  function atomicRequestWithdrawal({ userId, grossAmount, feeAmount, netAmount, upiId, refId }) {
    return withTransaction(() => {
      const user = getUserById(userId);
      if (!user) return { ok: false, error: 'Account not found.' };

      const gross = Math.floor(Number(grossAmount));
      const fee = Math.floor(Number(feeAmount));
      const net = Math.floor(Number(netAmount));

      const update = db.prepare('UPDATE users SET balance = balance - ? WHERE id = ? AND balance >= ?').run(gross, userId, gross);
      if (update.changes === 0) {
        return { ok: false, error: `Insufficient wallet balance (₹${user.balance}).` };
      }

      const now = new Date().toISOString();
      const id = refId || newId();
      db.prepare(`
        INSERT INTO withdrawal_requests (id, user_id, gross_amount, fee_amount, net_amount, upi_id, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending_24h', ?)
      `).run(id, userId, gross, fee, net, String(upiId).slice(0, 64), now);

      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'debit', ?, ?, ?, ?)
      `).run(
        newId(),
        userId,
        gross,
        `Withdraw ₹${gross} (6% fee ₹${fee} · Net ₹${net} in 24h) to ${upiId}`,
        id,
        now,
      );

      return { ok: true, withdrawalId: id, profile: getUserProfile(userId) };
    });
  }

  function listWithdrawalRequests(status = 'all', limit = 100) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const allowed = ['pending_24h', 'paid', 'rejected'];
    const filterStatus = allowed.includes(status) ? status : null;
    const sql = filterStatus
      ? `SELECT w.*, u.name AS user_name, u.email AS user_email
         FROM withdrawal_requests w
         LEFT JOIN users u ON u.id = w.user_id
         WHERE w.status = ?
         ORDER BY w.created_at DESC LIMIT ?`
      : `SELECT w.*, u.name AS user_name, u.email AS user_email
         FROM withdrawal_requests w
         LEFT JOIN users u ON u.id = w.user_id
         ORDER BY w.created_at DESC LIMIT ?`;
    const rows = filterStatus
      ? db.prepare(sql).all(filterStatus, safeLimit)
      : db.prepare(sql).all(safeLimit);
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      userName: r.user_name || 'Player',
      userEmail: r.user_email || '',
      grossAmount: Number(r.gross_amount) || 0,
      feeAmount: Number(r.fee_amount) || 0,
      netAmount: Number(r.net_amount) || 0,
      upiId: r.upi_id,
      status: r.status,
      createdAt: r.created_at,
    }));
  }

  function markWithdrawalPaid(withdrawalId) {
    if (!withdrawalId) return { ok: false, error: 'Missing withdrawal ID.' };
    const info = db.prepare("UPDATE withdrawal_requests SET status = 'paid' WHERE id = ? AND status = 'pending_24h'").run(String(withdrawalId));
    if (info.changes === 0) {
      return { ok: false, error: 'Withdrawal not found or already processed.' };
    }
    return { ok: true, updated: true };
  }

  function rejectAndRefundWithdrawal(withdrawalId) {
    if (!withdrawalId) return { ok: false, error: 'Missing withdrawal ID.' };
    return withTransaction(() => {
      const row = db.prepare("SELECT * FROM withdrawal_requests WHERE id = ? AND status = 'pending_24h'").get(String(withdrawalId));
      if (!row) return { ok: false, error: 'Withdrawal not found or already processed.' };
      const gross = Math.floor(Number(row.gross_amount) || 0);
      db.prepare("UPDATE withdrawal_requests SET status = 'rejected' WHERE id = ?").run(row.id);
      db.prepare('UPDATE users SET balance = balance + ? WHERE id = ?').run(gross, row.user_id);
      db.prepare(`
        INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
        VALUES (?, ?, 'credit', ?, ?, ?, ?)
      `).run(newId(), row.user_id, gross, `Withdrawal Refunded (${row.id})`, `refund_${row.id}`, new Date().toISOString());
      return { ok: true, refundedAmount: gross, userId: row.user_id, profile: getUserProfile(row.user_id) };
    });
  }

  function writeAudit(userId, event, ipHash = '') {
    db.prepare('INSERT INTO audit_logs (user_id, event, ip_hash, created_at) VALUES (?, ?, ?, ?)').run(
      userId || null,
      String(event).slice(0, 64),
      String(ipHash || '').slice(0, 64),
      new Date().toISOString(),
    );
  }

  function close() {
    db.close();
  }

  return {
    mode: 'sqlite',
    ready: Promise.resolve(),
    avatarsDir,
    getUserById,
    getUserByEmail,
    getUserProfile,
    createUser,
    createGuestUser,
    updateAvatar,
    saveAvatarFile,
    getAvatarFile,
    deleteAvatarFile,
    setMfaPending,
    enableMfa,
    disableMfa,
    atomicDeposit,
    atomicWithdraw,
    createPaymentOrder,
    getPaymentOrder,
    getPendingPaymentOrders,
    listPaymentOrders,
    rejectPaymentOrder,
    markOrderPaidAndCreditAtomic,
    atomicRequestWithdrawal,
    listWithdrawalRequests,
    markWithdrawalPaid,
    rejectAndRefundWithdrawal,
    atomicConsumeFreeGame,
    atomicRefundFreeGame,
    atomicDeductEntry,
    atomicRefundEntry,
    createMatch,
    settleMatchAtomic,
    writeAudit,
    close,
  };
}

module.exports = { createDatabase, ALLOWED_TIERS, DAILY_FREE_GAMES };
