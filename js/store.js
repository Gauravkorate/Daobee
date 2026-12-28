(() => {
  'use strict';

  /**
   * Daobee Backend API Client
   *  - Zero localStorage / sessionStorage tokens or balances.
   *  - Session lives exclusively in HttpOnly SameSite=Strict cookies set by the server.
   *  - Mutating requests attach X-CSRF-Token read from the double-submit cookie.
   */

  const MIN_DEPOSIT = 100;
  const MIN_WITHDRAW = 240;
  const WITHDRAW_FEE_PCT = 6;

  let currentUser = null;
  let serverConfig = {
    minDeposit: MIN_DEPOSIT,
    minWithdraw: MIN_WITHDRAW,
    maxWithdraw: null,
    withdrawFeePct: WITHDRAW_FEE_PCT,
    payoutWindowHours: 24,
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    paymentMode: 'sandbox',
  };

  function getCookie(name) {
    const prefix = `${name}=`;
    const parts = document.cookie ? document.cookie.split(';') : [];
    for (let i = 0; i < parts.length; i += 1) {
      const item = parts[i].trim();
      if (item.startsWith(prefix)) {
        try {
          return decodeURIComponent(item.slice(prefix.length));
        } catch {
          return item.slice(prefix.length);
        }
      }
    }
    return '';
  }

  async function apiFetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (method !== 'GET' && method !== 'HEAD') {
      headers['X-CSRF-Token'] = getCookie('daobee_csrf');
    }

    const res = await fetch(url, {
      method,
      headers,
      credentials: 'same-origin',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });

    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }

    return { ok: res.ok, status: res.status, data };
  }

  // Purge any old prototype keys if the user previously visited the static prototype
  try {
    window.localStorage.removeItem('daobee_session_v1');
    window.localStorage.removeItem('daobee_users_v1');
    window.localStorage.removeItem('daobee_guest_profile_v1');
    window.localStorage.removeItem('daobee_login_attempts_v1');
    window.sessionStorage.removeItem('daobee_session_v1');
  } catch {
    // ignore storage access issues
  }

  function setSessionCache(user) {
    currentUser = user || null;
    return currentUser;
  }

  function getSession() {
    return currentUser;
  }

  function getConfig() {
    return serverConfig;
  }

  function getLevelInfo(wins = 0) {
    if (currentUser?.levelInfo && currentUser.wins === wins) {
      return currentUser.levelInfo;
    }
    const tiers = [
      { level: 1, title: 'Rookie Bee', minWins: 0 },
      { level: 2, title: 'Hive Striker', minWins: 2 },
      { level: 3, title: 'Sonic Wasp', minWins: 5 },
      { level: 4, title: 'Thunder Swarm', minWins: 9 },
      { level: 5, title: 'Apex Roarer', minWins: 15 },
      { level: 6, title: 'Golden Sovereign', minWins: 23 },
    ];
    const clean = Math.max(0, Math.floor(Number(wins) || 0));
    let cur = tiers[0];
    let nxt = tiers[1];
    for (let i = 0; i < tiers.length; i += 1) {
      if (clean >= tiers[i].minWins) {
        cur = tiers[i];
        nxt = tiers[i + 1] || null;
      }
    }
    if (!nxt) {
      return { level: cur.level, title: cur.title, currentWins: clean, prevThreshold: cur.minWins, nextThreshold: cur.minWins, progressPct: 100, isMax: true };
    }
    const pct = Math.min(100, Math.max(0, Math.round(((clean - cur.minWins) / (nxt.minWins - cur.minWins)) * 100)));
    return { level: cur.level, title: cur.title, currentWins: clean, prevThreshold: cur.minWins, nextThreshold: nxt.minWins, progressPct: pct, isMax: false };
  }

  async function init() {
    const cfg = await apiFetch('/api/config');
    if (cfg.ok && cfg.data) {
      serverConfig = { ...serverConfig, ...cfg.data };
    }
    const me = await apiFetch('/api/auth/me');
    if (me.ok && me.data?.authenticated && me.data.user) {
      return setSessionCache(me.data.user);
    }
    return setSessionCache(null);
  }

  async function signUp({ name, email, password, ageConfirmed }) {
    const res = await apiFetch('/api/auth/signup', {
      method: 'POST',
      body: { name, email, password, ageConfirmed: Boolean(ageConfirmed) },
    });
    if (!res.ok) {
      throw new Error(res.data?.error || 'Unable to create account.');
    }
    return setSessionCache(res.data.user);
  }

  async function logIn({ email, password }) {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    });
    if (!res.ok) {
      throw new Error(res.data?.error || 'Invalid email or password.');
    }
    if (res.data?.mfaRequired) {
      return { mfaRequired: true, mfaTicket: res.data.mfaTicket };
    }
    return { mfaRequired: false, user: setSessionCache(res.data.user) };
  }

  async function verifyMfaLogin({ mfaTicket, code }) {
    const res = await apiFetch('/api/auth/mfa-verify', {
      method: 'POST',
      body: { mfaTicket, code },
    });
    if (!res.ok) {
      throw new Error(res.data?.error || 'Invalid authenticator code.');
    }
    return setSessionCache(res.data.user);
  }

  async function signOut() {
    await apiFetch('/api/auth/logout', { method: 'POST', body: {} });
    setSessionCache(null);
  }

  async function setupMfa() {
    const res = await apiFetch('/api/mfa/setup', { method: 'POST', body: {} });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Could not start MFA setup.' };
    }
    return { ok: true, secret: res.data.secret, otpauthUri: res.data.otpauthUri };
  }

  async function enableMfa(code) {
    const res = await apiFetch('/api/mfa/enable', { method: 'POST', body: { code } });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Invalid 6-digit code.' };
    }
    return { ok: true, session: setSessionCache(res.data.user) };
  }

  async function disableMfa(code) {
    const res = await apiFetch('/api/mfa/disable', { method: 'POST', body: { code } });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Invalid 6-digit code.' };
    }
    return { ok: true, session: setSessionCache(res.data.user) };
  }

  async function deposit(amount, method = 'UPI') {
    const res = await apiFetch('/api/wallet/deposit', {
      method: 'POST',
      body: { amount, method },
    });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Deposit failed.' };
    }
    if (res.data?.user) setSessionCache(res.data.user);
    return {
      ok: true,
      session: currentUser,
      mode: res.data.mode,
      orderId: res.data.orderId || '',
      paymentUrl: res.data.paymentUrl || '',
    };
  }

  async function verifyDepositOrder(orderId) {
    const res = await apiFetch('/api/wallet/verify-order', {
      method: 'POST',
      body: { orderId },
    });
    if (!res.ok) {
      return { ok: false, paid: false, error: res.data?.error || 'Could not verify payment.' };
    }
    if (res.data?.user) setSessionCache(res.data.user);
    return { ok: true, paid: Boolean(res.data.paid), status: res.data.status || '', session: currentUser };
  }

  async function syncPendingDeposits() {
    const res = await apiFetch('/api/wallet/sync-pending', {
      method: 'POST',
      body: {},
    });
    if (!res.ok) {
      return { ok: false, creditedCount: 0, creditedAmount: 0, pendingCount: 0, error: res.data?.error || 'Could not sync pending deposits.' };
    }
    if (res.data?.user) setSessionCache(res.data.user);
    return {
      ok: true,
      creditedCount: Number(res.data.creditedCount) || 0,
      creditedAmount: Number(res.data.creditedAmount) || 0,
      pendingCount: Number(res.data.pendingCount) || 0,
      session: currentUser,
    };
  }

  async function withdraw(amount, upiId) {
    const res = await apiFetch('/api/wallet/withdraw', {
      method: 'POST',
      body: { amount, upiId },
    });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Withdrawal failed.' };
    }
    return {
      ok: true,
      session: setSessionCache(res.data.user),
      mode: res.data.mode,
      withdrawal: res.data.withdrawal,
    };
  }

  async function updateAvatar({ avatarDataUrl = '', avatarEmoji = '🐝', removePhoto = false } = {}) {
    const res = await apiFetch('/api/profile/avatar', {
      method: 'POST',
      body: { avatarDataUrl, avatarEmoji, removePhoto },
    });
    if (!res.ok) {
      return { ok: false, error: res.data?.error || 'Could not update avatar.' };
    }
    return { ok: true, session: setSessionCache(res.data.user) };
  }

  window.DaobeeStore = Object.freeze({
    MIN_DEPOSIT,
    MIN_WITHDRAW,
    WITHDRAW_FEE_PCT,
    init,
    getConfig,
    getLevelInfo,
    getSession,
    setSessionCache,
    signUp,
    logIn,
    verifyMfaLogin,
    signOut,
    setupMfa,
    enableMfa,
    disableMfa,
    deposit,
    verifyDepositOrder,
    syncPendingDeposits,
    withdraw,
    updateAvatar,
  });
})();
