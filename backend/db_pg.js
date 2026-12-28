'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { getLevelInfo } = require('./security');

const ALLOWED_TIERS = [0, 30, 50, 100];
const DAILY_FREE_GAMES = 6;

function todayIstDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function isLocalConnectionString(connectionString) {
  try {
    const parsed = new URL(connectionString);
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  } catch {
    return /localhost|127\.0\.0\.1/.test(String(connectionString || ''));
  }
}

function createPgDatabase(connectionString, dataDir) {
  const safeDataDir = dataDir || path.join(__dirname, '..', 'data');
  const avatarsDir = path.join(safeDataDir, 'avatars');
  try {
    fs.mkdirSync(avatarsDir, { recursive: true });
  } catch {
    // Ephemeral/read-only FS fallback is fine since avatars live in PostgreSQL
  }

  const isLocal = isLocalConnectionString(connectionString);
  const pool = new Pool({
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 10,
  });

  const initSql = `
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
      best_db DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (best_db >= 0 AND best_db <= 140),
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
      p1_peak_db DOUBLE PRECISION NOT NULL DEFAULT 0,
      p2_peak_db DOUBLE PRECISION NOT NULL DEFAULT 0,
      p1_avg_db DOUBLE PRECISION NOT NULL DEFAULT 0,
      p2_avg_db DOUBLE PRECISION NOT NULL DEFAULT 0,
      p1_cheated INTEGER NOT NULL DEFAULT 0,
      p2_cheated INTEGER NOT NULL DEFAULT 0,
      winner_id TEXT,
      created_at TEXT NOT NULL,
      settled_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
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
  `;

  const ready = pool.query(initSql);

  async function withTransaction(fn) {
    await ready;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  function newId() {
    return crypto.randomUUID();
  }

  async function queryUserById(client, userId) {
    if (!userId) return null;
    const res = await client.query('SELECT * FROM users WHERE id = $1', [String(userId)]);
    return res.rows[0] || null;
  }

  async function getUserById(userId) {
    await ready;
    return queryUserById(pool, userId);
  }

  async function getUserByEmail(email) {
    if (!email) return null;
    await ready;
    const res = await pool.query('SELECT * FROM users WHERE email = $1', [String(email).toLowerCase()]);
    return res.rows[0] || null;
  }

  async function formatProfile(client, userRow) {
    if (!userRow) return null;
    const txsRes = await client.query(
      'SELECT id, type, amount, label, created_at FROM transactions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
      [userRow.id],
    );

    const levelInfo = getLevelInfo(Number(userRow.wins) || 0);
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
      transactions: txsRes.rows.map((t) => ({
        id: t.id,
        type: t.type,
        amount: Number(t.amount) || 0,
        label: t.label,
        at: t.created_at,
      })),
    };
  }

  async function queryUserProfile(client, userId) {
    const userRow = await queryUserById(client, userId);
    return formatProfile(client, userRow);
  }

  async function getUserProfile(userId) {
    await ready;
    return queryUserProfile(pool, userId);
  }

  async function createUser({ name, email, passwordHash, passwordSalt, ageVerified = true }) {
    await ready;
    const id = newId();
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO users (id, name, email, is_guest, password_hash, password_salt, balance, wins, losses, best_db, avatar_file, avatar_emoji, age_verified, created_at)
       VALUES ($1, $2, $3, 0, $4, $5, 0, 0, 0, 0, '', '🐝', $6, $7)`,
      [id, name, email.toLowerCase(), passwordHash, passwordSalt, ageVerified ? 1 : 0, now],
    );
    return queryUserById(pool, id);
  }

  async function createGuestUser() {
    await ready;
    const id = newId();
    const suffix = id.slice(0, 4).toUpperCase();
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO users (id, name, email, is_guest, balance, wins, losses, best_db, avatar_file, avatar_emoji, age_verified, created_at)
       VALUES ($1, $2, NULL, 1, 0, 0, 0, 0, '', '🐝', 1, $3)`,
      [id, `Guest_${suffix}`, now],
    );
    return queryUserById(pool, id);
  }

  async function updateAvatar(userId, { avatarFile, avatarEmoji }) {
    await ready;
    const current = await queryUserById(pool, userId);
    if (!current) return null;
    const nextFile = typeof avatarFile === 'string' ? avatarFile : current.avatar_file;
    const nextEmoji = typeof avatarEmoji === 'string' ? avatarEmoji : current.avatar_emoji;
    await pool.query('UPDATE users SET avatar_file = $1, avatar_emoji = $2 WHERE id = $3', [nextFile, nextEmoji, userId]);
    return queryUserProfile(pool, userId);
  }

  async function saveAvatarFile(filename, buffer) {
    await ready;
    const b64 = Buffer.from(buffer).toString('base64');
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO avatars (filename, data, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (filename) DO UPDATE SET data = EXCLUDED.data, created_at = EXCLUDED.created_at`,
      [String(filename), b64, now],
    );
  }

  async function getAvatarFile(filename) {
    await ready;
    const res = await pool.query('SELECT data FROM avatars WHERE filename = $1', [String(filename)]);
    if (res.rows[0] && res.rows[0].data) {
      return Buffer.from(res.rows[0].data, 'base64');
    }
    return null;
  }

  async function deleteAvatarFile(filename) {
    if (!filename) return;
    await ready;
    await pool.query('DELETE FROM avatars WHERE filename = $1', [String(filename)]);
  }

  async function setMfaPending(userId, secret) {
    await ready;
    await pool.query('UPDATE users SET mfa_pending_secret = $1 WHERE id = $2', [secret, userId]);
  }

  async function enableMfa(userId, secret) {
    await ready;
    await pool.query(
      'UPDATE users SET mfa_enabled = 1, mfa_secret = $1, mfa_pending_secret = NULL WHERE id = $2',
      [secret, userId],
    );
  }

  async function disableMfa(userId) {
    await ready;
    await pool.query(
      'UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, mfa_pending_secret = NULL WHERE id = $1',
      [userId],
    );
  }

  async function atomicDeposit({ userId, amount, label, refId }) {
    return withTransaction(async (client) => {
      if (refId) {
        const existing = await client.query('SELECT id FROM transactions WHERE ref_id = $1', [refId]);
        if (existing.rows.length > 0) {
          return { ok: true, idempotent: true, profile: await queryUserProfile(client, userId) };
        }
      }
      const user = await queryUserById(client, userId);
      if (!user) return { ok: false, error: 'Account not found.' };

      const clean = Math.floor(Number(amount));
      if (!Number.isSafeInteger(clean) || clean <= 0) {
        return { ok: false, error: 'Invalid deposit amount.' };
      }

      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [clean, userId]);
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, $5, $6)`,
        [newId(), userId, clean, String(label).slice(0, 120), refId || null, new Date().toISOString()],
      );

      return { ok: true, profile: await queryUserProfile(client, userId) };
    });
  }

  async function atomicWithdraw({ userId, amount, label, refId }) {
    return withTransaction(async (client) => {
      const user = await queryUserById(client, userId);
      if (!user) return { ok: false, error: 'Account not found.' };
      const clean = Math.floor(Number(amount));
      if (!Number.isSafeInteger(clean) || clean <= 0) {
        return { ok: false, error: 'Invalid withdrawal amount.' };
      }

      const update = await client.query(
        'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $3',
        [clean, userId, clean],
      );
      if (update.rowCount === 0) {
        return { ok: false, error: `Insufficient wallet balance (₹${Number(user.balance) || 0}).` };
      }

      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'debit', $3, $4, $5, $6)`,
        [newId(), userId, clean, String(label).slice(0, 120), refId || null, new Date().toISOString()],
      );

      return { ok: true, profile: await queryUserProfile(client, userId) };
    });
  }

  async function atomicConsumeFreeGame(userId) {
    return withTransaction(async (client) => {
      const res = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [String(userId)]);
      const user = res.rows[0] || null;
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
      await client.query('UPDATE users SET free_games_used = $1, free_games_date = $2 WHERE id = $3', [
        used + 1,
        today,
        userId,
      ]);
      return { ok: true, profile: await queryUserProfile(client, userId) };
    });
  }

  async function atomicRefundFreeGame(userId) {
    return withTransaction(async (client) => {
      const res = await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [String(userId)]);
      const user = res.rows[0] || null;
      if (!user) return null;
      const today = todayIstDate();
      if (user.free_games_date === today && (Number(user.free_games_used) || 0) > 0) {
        await client.query('UPDATE users SET free_games_used = GREATEST(0, free_games_used - 1) WHERE id = $1', [userId]);
      }
      return queryUserProfile(client, userId);
    });
  }

  async function atomicDeductEntry(userId, tierAmount) {
    const stake = Math.floor(Number(tierAmount));
    if (!ALLOWED_TIERS.includes(stake)) {
      return { ok: false, error: 'Invalid room amount.' };
    }
    return withTransaction(async (client) => {
      const user = await queryUserById(client, userId);
      if (!user) return { ok: false, error: 'Account not found.' };
      const update = await client.query(
        'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $3',
        [stake, userId, stake],
      );
      if (update.rowCount === 0) {
        return {
          ok: false,
          insufficient: true,
          error: `Insufficient balance (₹${Number(user.balance) || 0}). Deposit at least ₹100 in your Wallet to play.`,
        };
      }
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'debit', $3, $4, NULL, $5)`,
        [newId(), userId, stake, `Entered ₹${stake} Shout Room`, new Date().toISOString()],
      );
      return { ok: true, profile: await queryUserProfile(client, userId) };
    });
  }

  async function atomicRefundEntry(userId, tierAmount, reason = 'Refund') {
    const stake = Math.floor(Number(tierAmount));
    if (!ALLOWED_TIERS.includes(stake)) return null;
    return withTransaction(async (client) => {
      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [stake, userId]);
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, NULL, $5)`,
        [newId(), userId, stake, String(reason).slice(0, 120), new Date().toISOString()],
      );
      return queryUserProfile(client, userId);
    });
  }

  async function createMatch({ tierAmount, durationSec, player1Id, player2Id = null, isBot = false }) {
    await ready;
    const id = newId();
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO matches (id, tier_amount, duration_sec, player1_id, player2_id, is_bot, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'countdown', $7)`,
      [id, tierAmount, durationSec, player1Id, player2Id, isBot ? 1 : 0, now],
    );
    return id;
  }

  async function settlePlayerInTx(client, { userId, stake, outcome, peakDb, cheated }) {
    const safePeak = Math.max(0, Math.min(140, Number(Number(peakDb || 0).toFixed(1)) || 0));
    const now = new Date().toISOString();
    const user = await queryUserById(client, userId);
    if (!user) return;

    if (stake === 0) {
      if (!cheated && outcome === 'win') {
        await client.query(
          'UPDATE users SET wins = wins + 1, best_db = CASE WHEN $1 > best_db THEN $1 ELSE best_db END WHERE id = $2',
          [safePeak, userId],
        );
        await client.query(
          "INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES ($1, $2, 'info', 0, 'Free Battle Won', NULL, $3)",
          [newId(), userId, now],
        );
      } else if (!cheated && outcome === 'tie') {
        await client.query(
          'UPDATE users SET best_db = CASE WHEN $1 > best_db THEN $1 ELSE best_db END WHERE id = $2',
          [safePeak, userId],
        );
        await client.query(
          "INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES ($1, $2, 'info', 0, 'Free Battle Tie', NULL, $3)",
          [newId(), userId, now],
        );
      } else {
        await client.query(
          'UPDATE users SET losses = losses + 1, best_db = CASE WHEN $1 = 0 AND $2 > best_db THEN $2 ELSE best_db END WHERE id = $3',
          [cheated ? 1 : 0, safePeak, userId],
        );
        await client.query(
          "INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at) VALUES ($1, $2, 'info', 0, $3, NULL, $4)",
          [newId(), userId, cheated ? 'Disqualified in Free Battle' : 'Free Battle Played', now],
        );
      }
      return;
    }

    if (!cheated && outcome === 'win') {
      const payout = stake * 2;
      await client.query(
        `UPDATE users
         SET balance = balance + $1, wins = wins + 1, best_db = CASE WHEN $2 > best_db THEN $2 ELSE best_db END
         WHERE id = $3`,
        [payout, safePeak, userId],
      );
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, NULL, $5)`,
        [newId(), userId, payout, `Won ₹${stake} Battle (2x Payout)`, now],
      );
    } else if (!cheated && outcome === 'tie') {
      await client.query(
        `UPDATE users
         SET balance = balance + $1, best_db = CASE WHEN $2 > best_db THEN $2 ELSE best_db END
         WHERE id = $3`,
        [stake, safePeak, userId],
      );
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, NULL, $5)`,
        [newId(), userId, stake, `₹${stake} Battle Tie Refund`, now],
      );
    } else {
      await client.query(
        `UPDATE users
         SET losses = losses + 1, best_db = CASE WHEN $1 = 0 AND $2 > best_db THEN $2 ELSE best_db END
         WHERE id = $3`,
        [cheated ? 1 : 0, safePeak, userId],
      );
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'info', 0, $3, NULL, $4)`,
        [
          newId(),
          userId,
          cheated ? `Disqualified in ₹${stake} Room (₹0 payout)` : `Lost ₹${stake} Battle (₹0 payout)`,
          now,
        ],
      );
    }
  }

  async function settleMatchAtomic({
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
    return withTransaction(async (client) => {
      const existingRes = await client.query('SELECT status FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
      const existing = existingRes.rows[0] || null;
      if (!existing || existing.status === 'settled') {
        return {
          alreadySettled: true,
          p1Profile: await queryUserProfile(client, player1Id),
          p2Profile: !isBot && player2Id ? await queryUserProfile(client, player2Id) : null,
        };
      }

      const now = new Date().toISOString();
      await client.query(
        `UPDATE matches
         SET status = 'settled', p1_peak_db = $1, p2_peak_db = $2, p1_avg_db = $3, p2_avg_db = $4,
             p1_cheated = $5, p2_cheated = $6, winner_id = $7, settled_at = $8
         WHERE id = $9`,
        [
          p1PeakDb, p2PeakDb, p1AvgDb, p2AvgDb,
          p1Cheated ? 1 : 0, p2Cheated ? 1 : 0, winnerId || null, now, matchId,
        ],
      );

      await settlePlayerInTx(client, {
        userId: player1Id,
        stake: tierAmount,
        outcome: p1Outcome,
        peakDb: p1PeakDb,
        cheated: p1Cheated,
      });

      if (!isBot && player2Id) {
        await settlePlayerInTx(client, {
          userId: player2Id,
          stake: tierAmount,
          outcome: p2Outcome,
          peakDb: p2PeakDb,
          cheated: p2Cheated,
        });
      }

      return {
        alreadySettled: false,
        p1Profile: await queryUserProfile(client, player1Id),
        p2Profile: !isBot && player2Id ? await queryUserProfile(client, player2Id) : null,
      };
    });
  }

  async function createPaymentOrder({ orderId, userId, amount, provider = 'upi_gateway', paymentUrl = '' }) {
    await ready;
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO payment_orders (order_id, user_id, amount, provider, status, payment_url, created_at)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6)`,
      [String(orderId), String(userId), Math.floor(Number(amount)), String(provider), String(paymentUrl), now],
    );
    return getPaymentOrder(orderId);
  }

  async function getPaymentOrder(orderId) {
    if (!orderId) return null;
    await ready;
    const res = await pool.query('SELECT * FROM payment_orders WHERE order_id = $1', [String(orderId)]);
    return res.rows[0] || null;
  }

  async function getPendingPaymentOrders(userId, limit = 5) {
    if (!userId) return [];
    await ready;
    const safeLimit = Math.max(1, Math.min(20, Math.floor(Number(limit) || 5)));
    const res = await pool.query(
      "SELECT * FROM payment_orders WHERE user_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT $2",
      [String(userId), safeLimit],
    );
    return res.rows;
  }

  async function listPaymentOrders(status = 'all', limit = 100) {
    await ready;
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const allowed = ['pending', 'paid', 'rejected'];
    const filterStatus = allowed.includes(status) ? status : null;
    const res = filterStatus
      ? await pool.query(
        `SELECT p.*, u.name AS user_name, u.email AS user_email
         FROM payment_orders p
         LEFT JOIN users u ON u.id = p.user_id
         WHERE p.status = $1
         ORDER BY p.created_at DESC LIMIT $2`,
        [filterStatus, safeLimit],
      )
      : await pool.query(
        `SELECT p.*, u.name AS user_name, u.email AS user_email
         FROM payment_orders p
         LEFT JOIN users u ON u.id = p.user_id
         ORDER BY p.created_at DESC LIMIT $1`,
        [safeLimit],
      );
    return res.rows.map((r) => ({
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

  async function rejectPaymentOrder(orderId) {
    if (!orderId) return { ok: false, error: 'Missing order ID.' };
    await ready;
    const res = await pool.query(
      "UPDATE payment_orders SET status = 'rejected' WHERE order_id = $1 AND status = 'pending'",
      [String(orderId)],
    );
    if (res.rowCount === 0) {
      return { ok: false, error: 'Deposit order not found or already processed.' };
    }
    return { ok: true };
  }

  async function markOrderPaidAndCreditAtomic({ orderId, userId, amount }) {
    return withTransaction(async (client) => {
      const orderRes = await client.query('SELECT * FROM payment_orders WHERE order_id = $1 FOR UPDATE', [
        String(orderId),
      ]);
      const order = orderRes.rows[0] || null;
      if (!order) return { ok: false, error: 'Order not found.' };
      if (userId && order.user_id !== userId) return { ok: false, error: 'Order does not belong to this account.' };

      if (order.status === 'paid') {
        return { ok: true, idempotent: true, profile: await queryUserProfile(client, order.user_id) };
      }

      const creditAmount = Math.floor(Number(order.amount || amount));
      const now = new Date().toISOString();
      await client.query("UPDATE payment_orders SET status = 'paid', paid_at = $1 WHERE order_id = $2", [
        now,
        order.order_id,
      ]);
      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [creditAmount, order.user_id]);
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, $5, $6)`,
        [newId(), order.user_id, creditAmount, `UPI Deposit (${order.order_id})`, order.order_id, now],
      );

      return { ok: true, idempotent: false, profile: await queryUserProfile(client, order.user_id) };
    });
  }

  async function atomicRequestWithdrawal({ userId, grossAmount, feeAmount, netAmount, upiId, refId }) {
    return withTransaction(async (client) => {
      const user = await queryUserById(client, userId);
      if (!user) return { ok: false, error: 'Account not found.' };

      const gross = Math.floor(Number(grossAmount));
      const fee = Math.floor(Number(feeAmount));
      const net = Math.floor(Number(netAmount));

      const update = await client.query(
        'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $3',
        [gross, userId, gross],
      );
      if (update.rowCount === 0) {
        return { ok: false, error: `Insufficient wallet balance (₹${Number(user.balance) || 0}).` };
      }

      const now = new Date().toISOString();
      const id = refId || newId();
      await client.query(
        `INSERT INTO withdrawal_requests (id, user_id, gross_amount, fee_amount, net_amount, upi_id, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending_24h', $7)`,
        [id, userId, gross, fee, net, String(upiId).slice(0, 64), now],
      );

      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'debit', $3, $4, $5, $6)`,
        [
          newId(),
          userId,
          gross,
          `Withdraw ₹${gross} (6% fee ₹${fee} · Net ₹${net} in 24h) to ${upiId}`,
          id,
          now,
        ],
      );

      return { ok: true, withdrawalId: id, profile: await queryUserProfile(client, userId) };
    });
  }

  async function listWithdrawalRequests(status = 'all', limit = 100) {
    await ready;
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const allowed = ['pending_24h', 'paid', 'rejected'];
    const filterStatus = allowed.includes(status) ? status : null;
    const res = filterStatus
      ? await pool.query(
        `SELECT w.*, u.name AS user_name, u.email AS user_email
         FROM withdrawal_requests w
         LEFT JOIN users u ON u.id = w.user_id
         WHERE w.status = $1
         ORDER BY w.created_at DESC LIMIT $2`,
        [filterStatus, safeLimit],
      )
      : await pool.query(
        `SELECT w.*, u.name AS user_name, u.email AS user_email
         FROM withdrawal_requests w
         LEFT JOIN users u ON u.id = w.user_id
         ORDER BY w.created_at DESC LIMIT $1`,
        [safeLimit],
      );
    return res.rows.map((r) => ({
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

  async function markWithdrawalPaid(withdrawalId) {
    if (!withdrawalId) return { ok: false, error: 'Missing withdrawal ID.' };
    await ready;
    const res = await pool.query(
      "UPDATE withdrawal_requests SET status = 'paid' WHERE id = $1 AND status = 'pending_24h'",
      [String(withdrawalId)],
    );
    if (res.rowCount === 0) {
      return { ok: false, error: 'Withdrawal not found or already processed.' };
    }
    return { ok: true, updated: true };
  }

  async function rejectAndRefundWithdrawal(withdrawalId) {
    if (!withdrawalId) return { ok: false, error: 'Missing withdrawal ID.' };
    return withTransaction(async (client) => {
      const res = await client.query(
        "SELECT * FROM withdrawal_requests WHERE id = $1 AND status = 'pending_24h' FOR UPDATE",
        [String(withdrawalId)],
      );
      const row = res.rows[0] || null;
      if (!row) return { ok: false, error: 'Withdrawal not found or already processed.' };
      const gross = Math.floor(Number(row.gross_amount) || 0);
      await client.query("UPDATE withdrawal_requests SET status = 'rejected' WHERE id = $1", [row.id]);
      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [gross, row.user_id]);
      await client.query(
        `INSERT INTO transactions (id, user_id, type, amount, label, ref_id, created_at)
         VALUES ($1, $2, 'credit', $3, $4, $5, $6)`,
        [newId(), row.user_id, gross, `Withdrawal Refunded (${row.id})`, `refund_${row.id}`, new Date().toISOString()],
      );
      return { ok: true, refundedAmount: gross, userId: row.user_id, profile: await queryUserProfile(client, row.user_id) };
    });
  }

  async function writeAudit(userId, event, ipHash = '') {
    await ready;
    await pool.query(
      'INSERT INTO audit_logs (user_id, event, ip_hash, created_at) VALUES ($1, $2, $3, $4)',
      [userId || null, String(event).slice(0, 64), String(ipHash || '').slice(0, 64), new Date().toISOString()],
    );
  }

  async function close() {
    await pool.end();
  }

  return {
    mode: 'postgres',
    ready,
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

module.exports = { createPgDatabase, ALLOWED_TIERS, DAILY_FREE_GAMES };
