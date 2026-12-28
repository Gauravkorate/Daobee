(() => {
  'use strict';

  const VIEWS = {
    daobee: {
      el: document.getElementById('view-landing'),
      heading: document.getElementById('landing-heading'),
      hash: '#daobee',
    },
    auth: {
      el: document.getElementById('view-auth'),
      heading: document.getElementById('auth-heading'),
      hash: '#auth',
    },
    lobby: {
      el: document.getElementById('view-lobby'),
      heading: document.getElementById('lobby-heading'),
      hash: '#lobby',
    },
    battle: {
      el: document.getElementById('view-battle'),
      heading: document.getElementById('battle-heading'),
      hash: '#battle',
    },
  };

  let currentView = 'daobee';
  let activeTierAmount = 50;
  let pendingMfaTicket = '';
  let mfaDisableMode = false;
  let battleInstance = null;

  // Landing & Auth elements
  const motionToggle = document.getElementById('motion-toggle');
  const motionToggleLabel = document.getElementById('motion-toggle-label');
  const btnEnterHive = document.getElementById('btn-enter-hive');
  const btnBackLanding = document.getElementById('btn-back-landing');
  const landingSessionNote = document.getElementById('landing-session-note');

  const tabLogin = document.getElementById('tab-login');
  const tabSignup = document.getElementById('tab-signup');
  const panelLogin = document.getElementById('panel-login');
  const panelSignup = document.getElementById('panel-signup');
  const authHeading = document.getElementById('auth-heading');
  const authSubheading = document.getElementById('auth-subheading');

  const loginForm = document.getElementById('login-form');
  const loginMfaBox = document.getElementById('login-mfa-box');
  const loginMfaCode = document.getElementById('login-mfa-code');
  const btnVerifyMfaLogin = document.getElementById('btn-verify-mfa-login');
  const btnLoginSubmit = document.getElementById('btn-login-submit');
  const signupForm = document.getElementById('signup-form');
  const signupAgeConsent = document.getElementById('signup-age-consent');
  const loginAlert = document.getElementById('login-alert');
  const signupAlert = document.getElementById('signup-alert');
  const btnForgotPassword = document.getElementById('btn-forgot-password');
  const forgotPasswordNote = document.getElementById('forgot-password-note');

  // Lobby & Profile HUD elements
  const btnOpenProfile = document.getElementById('btn-open-profile');
  const hudAvatarImg = document.getElementById('hud-avatar-img');
  const hudAvatarEmoji = document.getElementById('hud-avatar-emoji');
  const lobbyPlayer = document.getElementById('lobby-player');
  const hudLevelBadge = document.getElementById('hud-level-badge');
  const lobbyBalance = document.getElementById('lobby-balance');
  const lobbyWins = document.getElementById('lobby-wins');
  const lobbyBestDb = document.getElementById('lobby-best-db');
  const lobbyAlert = document.getElementById('lobby-alert');
  const lobbyAlertText = document.getElementById('lobby-alert-text');
  const btnAlertDeposit = document.getElementById('btn-alert-deposit');
  const btnOpenWallet = document.getElementById('btn-open-wallet');
  const btnLobbySignout = document.getElementById('btn-lobby-signout');
  const tierButtons = document.querySelectorAll('.btn-join-tier');

  const lobbyFreeRemaining = document.getElementById('lobby-free-remaining');
  const btnJoinFree = document.getElementById('btn-join-free');

  // Battle elements
  const battleLevelChip = document.getElementById('battle-level-chip');
  const battleBalance = document.getElementById('battle-balance');
  const btnBattleSound = document.getElementById('btn-battle-sound');
  const btnLeaveBattle = document.getElementById('btn-leave-battle');
  const btnMatchAi = document.getElementById('btn-match-ai');
  const btnCancelMatch = document.getElementById('btn-cancel-match');
  const btnRematch = document.getElementById('btn-rematch');
  const btnContinueTalk = document.getElementById('btn-continue-talk');
  const btnShowResult = document.getElementById('btn-show-result');
  const btnEndCall = document.getElementById('btn-end-call');
  const btnChangeRoom = document.getElementById('btn-change-room');
  const btnToggleCam = document.getElementById('btn-toggle-cam');
  const btnToggleMic = document.getElementById('btn-toggle-mic');
  const btnDemoShout = document.getElementById('btn-demo-shout');

  // Wallet Dialog elements
  const walletDialog = document.getElementById('dialog-wallet');
  const walletModalBalance = document.getElementById('wallet-modal-balance');
  const tabDeposit = document.getElementById('tab-deposit');
  const tabWithdraw = document.getElementById('tab-withdraw');
  const panelDeposit = document.getElementById('panel-deposit');
  const panelWithdraw = document.getElementById('panel-withdraw');
  const walletFeedback = document.getElementById('wallet-feedback');
  const depositForm = document.getElementById('deposit-form');
  const depositAmountInput = document.getElementById('deposit-amount');
  const depositMethodSelect = document.getElementById('deposit-method');
  const depositPendingBox = document.getElementById('deposit-pending-box');
  const depositPendingText = document.getElementById('deposit-pending-text');
  const depositPaymentLink = document.getElementById('deposit-payment-link');
  const btnVerifyDeposit = document.getElementById('btn-verify-deposit');
  const withdrawForm = document.getElementById('withdraw-form');
  const withdrawAmountInput = document.getElementById('withdraw-amount');
  const withdrawFeeSummary = document.getElementById('withdraw-fee-summary');
  const withdrawUpiInput = document.getElementById('withdraw-upi');
  const walletTxList = document.getElementById('wallet-tx-list');
  const quickDepositButtons = document.querySelectorAll('.quick-deposit-btn');
  let pendingOrderId = '';
  let depositPollTimer = null;
  let depositPollAttempts = 0;
  let depositPollInFlight = false;
  const MAX_DEPOSIT_POLL_ATTEMPTS = 90;

  function stopDepositPolling() {
    if (depositPollTimer !== null) {
      window.clearInterval(depositPollTimer);
      depositPollTimer = null;
    }
    depositPollAttempts = 0;
  }

  async function checkPendingDepositOnce({ manual = false } = {}) {
    if (!pendingOrderId || depositPollInFlight) return;
    depositPollInFlight = true;
    try {
      const orderToCheck = pendingOrderId;
      const res = await window.DaobeeStore.verifyDepositOrder(orderToCheck);
      if (orderToCheck !== pendingOrderId) return;
      if (!res.ok) {
        if (manual) showInlineFeedback(walletFeedback, res.error, false);
        return;
      }
      if (res.paid) {
        stopDepositPolling();
        pendingOrderId = '';
        depositPendingBox.hidden = true;
        syncAllSessionViews();
        renderWalletModal();
        clearLobbyError();
        showInlineFeedback(walletFeedback, `Payment confirmed! Wallet updated to ₹${res.session.balance}.`, true);
      } else if (res.status === 'REVIEW') {
        showInlineFeedback(walletFeedback, 'UTR submitted! Waiting for instant confirmation — your wallet will update automatically.', true);
      } else if (manual) {
        showInlineFeedback(walletFeedback, `Payment status: ${res.status || 'PENDING'}. Complete payment and tap Verify again.`, false);
      }
    } finally {
      depositPollInFlight = false;
    }
  }

  function startDepositPolling() {
    stopDepositPolling();
    if (!pendingOrderId) return;
    depositPollTimer = window.setInterval(() => {
      if (!pendingOrderId) {
        stopDepositPolling();
        return;
      }
      depositPollAttempts += 1;
      if (depositPollAttempts > MAX_DEPOSIT_POLL_ATTEMPTS) {
        stopDepositPolling();
        return;
      }
      checkPendingDepositOnce({ manual: false });
    }, 2000);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pendingOrderId) {
      checkPendingDepositOnce({ manual: false });
    }
  });
  window.addEventListener('focus', () => {
    if (pendingOrderId) {
      checkPendingDepositOnce({ manual: false });
    }
  });

  // Profile Dialog elements
  const profileDialog = document.getElementById('dialog-profile');
  const profileAvatarImg = document.getElementById('profile-avatar-img');
  const profileAvatarEmoji = document.getElementById('profile-avatar-emoji');
  const profileName = document.getElementById('profile-name');
  const profileEmail = document.getElementById('profile-email');
  const profilePhotoInput = document.getElementById('profile-photo-input');
  const profilePhotoError = document.getElementById('profile-photo-error');
  const btnRemovePhoto = document.getElementById('btn-remove-photo');
  const presetAvatarButtons = document.querySelectorAll('.preset-avatar-btn');
  const profileLevelPill = document.getElementById('profile-level-pill');
  const profileLevelTitle = document.getElementById('profile-level-title');
  const profileLevelBar = document.getElementById('profile-level-bar');
  const profileLevelCaption = document.getElementById('profile-level-caption');
  const profileStatWins = document.getElementById('profile-stat-wins');
  const profileStatLosses = document.getElementById('profile-stat-losses');
  const profileStatDb = document.getElementById('profile-stat-db');
  const profileStatBalance = document.getElementById('profile-stat-balance');

  // Profile MFA elements
  const profileMfaBadge = document.getElementById('profile-mfa-badge');
  const profileMfaFeedback = document.getElementById('profile-mfa-feedback');
  const profileMfaSetupArea = document.getElementById('profile-mfa-setup-area');
  const profileMfaSecret = document.getElementById('profile-mfa-secret');
  const profileMfaCode = document.getElementById('profile-mfa-code');
  const btnMfaStart = document.getElementById('btn-mfa-start');
  const btnMfaConfirm = document.getElementById('btn-mfa-confirm');
  const btnMfaDisable = document.getElementById('btn-mfa-disable');

  const legalDialog = document.getElementById('dialog-legal');

  // Lobby Online Players & Worldwide Top 3 Leaderboard
  const onlineCountEls = {
    0: document.getElementById('online-count-0'),
    30: document.getElementById('online-count-30'),
    50: document.getElementById('online-count-50'),
    100: document.getElementById('online-count-100'),
  };
  const lobbyOnlineTotal = document.getElementById('lobby-online-total');
  const lobbyOnlineChips = document.getElementById('lobby-online-chips');
  const lbTop3List = document.getElementById('lb-top3-list');
  const lbRefreshTag = document.getElementById('lb-refresh-tag');

  const baseTierOnline = { 0: 148, 30: 124, 50: 176, 100: 112 };
  let liveRoomCounts = { 0: 0, 30: 0, 50: 0, 100: 0 };
  let liveOnlineNames = [];

  const ACTIVE_FALLBACK_NAMES = [
    'Aarav_99', 'RiyaVibe', 'KabirRoar', 'ZoyaSpark', 'VikramDash',
    'MeeraBuzz', 'DevLoud', 'NehaBeat', 'RohanMax', 'TanviGo',
    'ArjunPro', 'KritiX', 'SahilOP', 'Ananya_IN', 'YashKing',
  ];

  const LB_POOL = [
    { name: 'ThunderKaran', region: 'IN', baseWins: 64, baseDb: 106.4 },
    { name: 'SonicMaya', region: 'US', baseWins: 59, baseDb: 105.8 },
    { name: 'RoarMaster_X', region: 'IN', baseWins: 55, baseDb: 104.9 },
    { name: 'ApexLeo', region: 'UK', baseWins: 52, baseDb: 104.2 },
    { name: 'VibeSiren', region: 'BR', baseWins: 49, baseDb: 103.6 },
    { name: 'BlazeArjun', region: 'IN', baseWins: 47, baseDb: 103.1 },
    { name: 'EchoNova', region: 'JP', baseWins: 45, baseDb: 102.5 },
    { name: 'BassRiya', region: 'IN', baseWins: 43, baseDb: 101.9 },
    { name: 'StormKai', region: 'KR', baseWins: 41, baseDb: 101.4 },
    { name: 'GoldKabir', region: 'IN', baseWins: 39, baseDb: 100.8 },
    { name: 'PulseElena', region: 'DE', baseWins: 37, baseDb: 100.2 },
    { name: 'HyperZoya', region: 'AE', baseWins: 35, baseDb: 99.6 },
    { name: 'NitroVikram', region: 'IN', baseWins: 34, baseDb: 99.1 },
    { name: 'SkyTanya', region: 'CA', baseWins: 33, baseDb: 98.7 },
    { name: 'ShoutDiego', region: 'MX', baseWins: 32, baseDb: 98.2 },
    { name: 'LoudHarsh', region: 'IN', baseWins: 31, baseDb: 97.9 },
    { name: 'BoomChloe', region: 'AU', baseWins: 30, baseDb: 97.6 },
    { name: 'MaxSidd', region: 'SG', baseWins: 29, baseDb: 97.4 },
  ];

  function driftOnlineCounts() {
    [0, 30, 50, 100].forEach((tier) => {
      const delta = Math.floor(Math.random() * 11) - 4; // -4..+6
      baseTierOnline[tier] = Math.max(105, Math.min(249, baseTierOnline[tier] + delta));
    });
  }

  function renderOnlinePlayers() {
    let total = 0;
    [0, 30, 50, 100].forEach((tier) => {
      const count = Math.max(101, baseTierOnline[tier] + (Number(liveRoomCounts[tier]) || 0));
      total += count;
      if (onlineCountEls[tier]) {
        onlineCountEls[tier].textContent = `${count} Online`;
      }
    });
    if (lobbyOnlineTotal) {
      lobbyOnlineTotal.textContent = `${total} Online`;
    }
    if (!lobbyOnlineChips) return;

    lobbyOnlineChips.textContent = '';
    const seen = new Set();
    const addChip = (label, isReal) => {
      const key = String(label).toLowerCase();
      if (!label || seen.has(key)) return;
      seen.add(key);
      const chip = document.createElement('span');
      chip.className = isReal ? 'online-chip is-real' : 'online-chip';
      chip.textContent = label;
      lobbyOnlineChips.appendChild(chip);
    };

    const me = window.DaobeeStore.getSession();
    if (me?.name) addChip(`${me.name} (You)`, true);
    liveOnlineNames.forEach((name) => {
      if (me?.name && name.toLowerCase() === me.name.toLowerCase()) return;
      addChip(name, true);
    });
    ACTIVE_FALLBACK_NAMES.slice(0, 8).forEach((name) => addChip(name, false));
  }

  function renderLeaderboard() {
    if (!lbTop3List) return;
    const shuffled = [...LB_POOL]
      .map((p) => ({
        name: p.name,
        region: p.region,
        wins: p.baseWins + Math.floor(Math.random() * 14),
        peakDb: Number((p.baseDb + (Math.random() * 2.4 - 0.8)).toFixed(1)),
      }))
      .sort((a, b) => b.peakDb - a.peakDb)
      .slice(0, 3);

    lbTop3List.textContent = '';
    shuffled.forEach((player, idx) => {
      const rank = idx + 1;
      const card = document.createElement('article');
      card.className = `lb-row rank-${rank}`;
      card.setAttribute('role', 'listitem');

      const top = document.createElement('div');
      top.className = 'lb-row-top';
      const rankBadge = document.createElement('span');
      rankBadge.className = 'lb-rank';
      rankBadge.textContent = `#${rank}`;
      const regionEl = document.createElement('span');
      regionEl.className = 'lb-country';
      regionEl.textContent = player.region;
      top.append(rankBadge, regionEl);

      const userEl = document.createElement('strong');
      userEl.className = 'lb-username';
      userEl.textContent = player.name;

      const stats = document.createElement('div');
      stats.className = 'lb-stats';
      const winsEl = document.createElement('span');
      winsEl.className = 'text-emerald';
      winsEl.textContent = `${player.wins} Wins`;
      const dbEl = document.createElement('strong');
      dbEl.className = 'text-gold';
      dbEl.textContent = `${player.peakDb.toFixed(1)} dB`;
      stats.append(winsEl, dbEl);

      card.append(top, userEl, stats);
      lbTop3List.appendChild(card);
    });

    if (lbRefreshTag) {
      const now = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      lbRefreshTag.textContent = `Updated ${now}`;
    }
  }

  function showAlert(el, message) {
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  function clearAlert(el) {
    if (!el) return;
    el.textContent = '';
    el.hidden = true;
  }

  function showLobbyError(message, showDepositCta = false) {
    lobbyAlertText.textContent = message;
    btnAlertDeposit.hidden = !showDepositCta;
    lobbyAlert.hidden = false;
  }

  function clearLobbyError() {
    lobbyAlertText.textContent = '';
    lobbyAlert.hidden = true;
  }

  function renderAvatarPair(imgEl, emojiEl, session) {
    if (session.avatarUrl) {
      imgEl.src = session.avatarUrl;
      imgEl.hidden = false;
      emojiEl.hidden = true;
    } else {
      imgEl.hidden = true;
      imgEl.removeAttribute('src');
      emojiEl.textContent = session.avatarEmoji || '🐝';
      emojiEl.hidden = false;
    }
  }

  function updateLandingSessionNote() {
    const session = window.DaobeeStore.getSession();
    if (session && !session.isGuest) {
      const lvl = window.DaobeeStore.getLevelInfo(session.wins);
      landingSessionNote.textContent = `Signed in as ${session.name} (Lv. ${lvl.level}) · Wallet: ₹${session.balance}`;
      landingSessionNote.hidden = false;
    } else {
      landingSessionNote.hidden = true;
    }
  }

  function syncAllSessionViews() {
    const session = window.DaobeeStore.getSession();
    if (!session) return;

    const lvl = window.DaobeeStore.getLevelInfo(session.wins);
    lobbyPlayer.textContent = session.name;
    hudLevelBadge.textContent = `Lv. ${lvl.level}`;
    battleLevelChip.textContent = `Lv. ${lvl.level} · ${lvl.title}`;
    renderAvatarPair(hudAvatarImg, hudAvatarEmoji, session);

    lobbyBalance.textContent = `₹${session.balance}`;
    lobbyWins.textContent = String(session.wins);
    lobbyBestDb.textContent = `${Number(session.bestDb || 0).toFixed(1)} dB`;
    battleBalance.textContent = `₹${session.balance}`;
    walletModalBalance.textContent = `₹${session.balance}`;

    const freeLimit = session.freeGamesLimit ?? 6;
    const freeLeft = session.freeGamesRemaining ?? freeLimit;
    if (lobbyFreeRemaining) {
      lobbyFreeRemaining.textContent = `${freeLeft} / ${freeLimit} Free Games Left Today`;
    }
    if (btnJoinFree) {
      btnJoinFree.disabled = freeLeft <= 0;
      btnJoinFree.textContent = freeLeft <= 0 ? 'Limit Reached (0/6)' : 'Play Free · 7s';
    }
  }

  function renderWalletModal() {
    const session = window.DaobeeStore.getSession();
    if (!session) return;
    walletModalBalance.textContent = `₹${session.balance}`;

    walletTxList.replaceChildren();
    const txs = session.transactions || [];
    if (txs.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'tx-empty';
      empty.textContent = 'No wallet activity yet. Deposit funds to start playing.';
      walletTxList.appendChild(empty);
      return;
    }

    txs.forEach((tx) => {
      const li = document.createElement('li');
      li.className = 'tx-item';
      const label = document.createElement('span');
      label.textContent = tx.label;
      const amount = document.createElement('strong');
      if (tx.type === 'credit') {
        amount.className = 'text-emerald';
        amount.textContent = `+₹${tx.amount}`;
      } else if (tx.type === 'debit') {
        amount.className = 'text-danger';
        amount.textContent = `-₹${tx.amount}`;
      } else {
        amount.className = 'text-dim';
        amount.textContent = '₹0';
      }
      li.append(label, amount);
      walletTxList.appendChild(li);
    });
  }

  function renderProfileModal() {
    const session = window.DaobeeStore.getSession();
    if (!session) return;

    const lvl = window.DaobeeStore.getLevelInfo(session.wins);
    renderAvatarPair(profileAvatarImg, profileAvatarEmoji, session);

    profileName.textContent = session.name;
    profileEmail.textContent = session.isGuest ? 'Guest Pilot Profile' : session.email;
    profileLevelPill.textContent = `Lv. ${lvl.level}`;
    profileLevelTitle.textContent = lvl.title;
    profileLevelBar.style.width = `${lvl.progressPct}%`;
    profileLevelCaption.textContent = lvl.isMax
      ? `${lvl.currentWins} wins — Maximum Hive Rank reached!`
      : `${lvl.currentWins} / ${lvl.nextThreshold} wins to reach Level ${lvl.level + 1}`;

    profileStatWins.textContent = String(session.wins);
    profileStatLosses.textContent = String(session.losses);
    profileStatDb.textContent = `${Number(session.bestDb || 0).toFixed(1)} dB`;
    profileStatBalance.textContent = `₹${session.balance}`;

    profileMfaBadge.textContent = session.mfaEnabled ? 'Active' : 'Off';
    btnMfaStart.hidden = Boolean(session.mfaEnabled || session.isGuest);
    btnMfaDisable.hidden = !session.mfaEnabled;
    profileMfaSetupArea.hidden = true;
    profileMfaFeedback.hidden = true;
    mfaDisableMode = false;
  }

  function showInlineFeedback(el, message, isSuccess) {
    el.textContent = message;
    el.classList.toggle('is-success', isSuccess);
    el.classList.toggle('is-error', !isSuccess);
    el.hidden = false;
  }

  function switchWalletTab(mode) {
    const isDeposit = mode === 'deposit';
    tabDeposit.setAttribute('aria-selected', String(isDeposit));
    tabWithdraw.setAttribute('aria-selected', String(!isDeposit));
    tabDeposit.tabIndex = isDeposit ? 0 : -1;
    tabWithdraw.tabIndex = isDeposit ? -1 : 0;
    panelDeposit.hidden = !isDeposit;
    panelWithdraw.hidden = isDeposit;
    walletFeedback.hidden = true;
  }

  function openWalletModal(mode = 'deposit') {
    switchWalletTab(mode);
    renderWalletModal();
    walletDialog.showModal();
    const pm = window.DaobeeStore.getConfig().paymentMode;
    if (pm === 'upi_gateway') {
      window.DaobeeStore.syncPendingDeposits().then((res) => {
        if (res.ok && res.creditedCount > 0) {
          stopDepositPolling();
          pendingOrderId = '';
          depositPendingBox.hidden = true;
          syncAllSessionViews();
          renderWalletModal();
          clearLobbyError();
          showInlineFeedback(
            walletFeedback,
            `Confirmed ${res.creditedCount} pending deposit(s) (+₹${res.creditedAmount})! Wallet: ₹${res.session.balance}.`,
            true,
          );
        }
      }).catch(() => {});
    }
  }

  function openProfileModal() {
    renderProfileModal();
    profileDialog.showModal();
  }

  function ensureBattleInstance() {
    if (battleInstance) return battleInstance;
    battleInstance = new window.DaobeeBattle({
      onProfileUpdate: (profile) => {
        window.DaobeeStore.setSessionCache(profile);
        syncAllSessionViews();
      },
      onRoomCounts: (counts, onlineNames) => {
        if (counts && typeof counts === 'object') {
          liveRoomCounts = { ...liveRoomCounts, ...counts };
        }
        if (Array.isArray(onlineNames)) {
          liveOnlineNames = onlineNames;
        }
        renderOnlinePlayers();
      },
      onWalletUpdated: (msg) => {
        if (!msg?.profile) return;
        window.DaobeeStore.setSessionCache(msg.profile);
        stopDepositPolling();
        pendingOrderId = '';
        if (depositPendingBox) depositPendingBox.hidden = true;
        syncAllSessionViews();
        clearLobbyError();
        if (walletDialog.open) {
          renderWalletModal();
          const amt = Number(msg.creditedAmount) || 0;
          const label = amt > 0
            ? `Payment confirmed! +₹${amt} added · Wallet: ₹${msg.profile.balance}.`
            : `Wallet updated to ₹${msg.profile.balance}.`;
          showInlineFeedback(walletFeedback, label, true);
        }
      },
      onInsufficientBalance: (msg) => {
        navigateTo('lobby');
        showLobbyError(msg, true);
      },
      onMatchCancelled: (msg) => {
        navigateTo('lobby');
        showLobbyError(msg, false);
      },
      onError: (msg) => {
        if (currentView === 'battle') {
          navigateTo('lobby');
        }
        showLobbyError(msg, false);
      },
    });
    return battleInstance;
  }

  function resetLoginMfaUi() {
    pendingMfaTicket = '';
    loginMfaBox.hidden = true;
    loginMfaCode.value = '';
    btnLoginSubmit.hidden = false;
  }

  function applyViewDOM(viewName) {
    Object.entries(VIEWS).forEach(([key, config]) => {
      config.el.hidden = key !== viewName;
    });
    currentView = viewName;

    if (viewName !== 'battle') {
      battleInstance?.cleanupMatchResources();
    }

    if (viewName === 'daobee') {
      updateLandingSessionNote();
    } else if (viewName === 'auth') {
      clearAlert(loginAlert);
      clearAlert(signupAlert);
      resetLoginMfaUi();
    } else if (viewName === 'lobby') {
      clearLobbyError();
      syncAllSessionViews();
      renderOnlinePlayers();
      ensureBattleInstance().connectSocket();
    } else if (viewName === 'battle') {
      syncAllSessionViews();
      window.requestAnimationFrame(() => battleInstance?.resizeCanvases());
    }
  }

  function focusViewHeading(viewName) {
    VIEWS[viewName]?.heading?.focus({ preventScroll: true });
  }

  function navigateTo(viewName, { pushHash = true } = {}) {
    if (!VIEWS[viewName] || viewName === currentView) return;

    if ((viewName === 'lobby' || viewName === 'battle') && !window.DaobeeStore.getSession()) {
      navigateTo('auth', { pushHash });
      return;
    }

    if (pushHash && window.location.hash !== VIEWS[viewName].hash) {
      window.history.pushState({ view: viewName }, '', VIEWS[viewName].hash);
    }

    if (!document.startViewTransition) {
      applyViewDOM(viewName);
      focusViewHeading(viewName);
      return;
    }

    const transition = document.startViewTransition(() => {
      applyViewDOM(viewName);
    });
    transition.finished.finally(() => {
      focusViewHeading(viewName);
    });
  }

  function switchAuthTab(mode) {
    const isLogin = mode === 'login';
    tabLogin.setAttribute('aria-selected', String(isLogin));
    tabSignup.setAttribute('aria-selected', String(!isLogin));
    tabLogin.tabIndex = isLogin ? 0 : -1;
    tabSignup.tabIndex = isLogin ? -1 : 0;

    panelLogin.hidden = !isLogin;
    panelSignup.hidden = isLogin;
    authHeading.textContent = isLogin ? 'Log in to Daobee' : 'Create your Daobee account';
    authSubheading.textContent = isLogin
      ? 'Sign in to deposit and enter the ₹30, ₹50, and ₹100 shout rooms.'
      : 'Join the hive in seconds and battle players in your rupee tier.';

    clearAlert(loginAlert);
    clearAlert(signupAlert);
    resetLoginMfaUi();
    forgotPasswordNote.hidden = true;
  }

  function enterTierBattle(tierAmount) {
    clearLobbyError();
    const session = window.DaobeeStore.getSession();
    if (!session) {
      navigateTo('auth');
      return;
    }
    const stake = Number(tierAmount);
    if (stake === 0) {
      if ((session.freeGamesRemaining ?? 6) <= 0) {
        showLobbyError('Daily limit reached (6/6 free games used today). Come back tomorrow or deposit funds to play cash rooms!', true);
        return;
      }
    } else if (session.balance < stake) {
      showLobbyError(`Insufficient balance (₹${session.balance}). Deposit funds in your Wallet to play.`, true);
      return;
    }

    activeTierAmount = stake;
    const battle = ensureBattleInstance();
    navigateTo('battle');
    battle.startMatch(activeTierAmount, session);
  }

  function setupDialogLightDismissFallback() {
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const outside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
    });
  }

  const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
  const MAX_IMAGE_SIDE = 8000;

  function detectImageType(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return 'webp';
    return '';
  }

  async function processAvatarImage(file) {
    if (!file || file.size === 0) throw new Error('Choose an image file.');
    if (file.size > MAX_UPLOAD_BYTES) throw new Error('Image is too large. Max size is 3 MB.');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      throw new Error('Only JPG, PNG or WebP images are allowed.');
    }
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (!detectImageType(head)) throw new Error('That file is not a valid JPG, PNG or WebP image.');

    const bitmap = await createImageBitmap(file).catch(() => null);
    if (!bitmap) throw new Error('That image could not be read.');
    try {
      if (bitmap.width > MAX_IMAGE_SIDE || bitmap.height > MAX_IMAGE_SIDE) {
        throw new Error('Image dimensions are too large.');
      }
      const size = 160;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const minSide = Math.min(bitmap.width, bitmap.height);
      ctx.drawImage(bitmap, (bitmap.width - minSide) * 0.5, (bitmap.height - minSide) * 0.5, minSide, minSide, 0, 0, size, size);
      return canvas.toDataURL('image/jpeg', 0.82);
    } finally {
      bitmap.close?.();
    }
  }

  // Event listeners
  motionToggle.addEventListener('click', () => {
    const paused = document.body.classList.toggle('motion-paused');
    motionToggleLabel.textContent = paused ? 'Play Motion' : 'Pause Motion';
  });

  btnEnterHive.addEventListener('click', () => {
    if (window.DaobeeStore.getSession()) navigateTo('lobby');
    else navigateTo('auth');
  });
  btnBackLanding.addEventListener('click', () => navigateTo('daobee'));

  document.querySelectorAll('.btn-open-legal').forEach((btn) => {
    btn.addEventListener('click', () => legalDialog.showModal());
  });

  tabLogin.addEventListener('click', () => switchAuthTab('login'));
  tabSignup.addEventListener('click', () => switchAuthTab('signup'));

  [tabLogin, tabSignup].forEach((tab) => {
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextMode = tab === tabLogin ? 'signup' : 'login';
        switchAuthTab(nextMode);
        (nextMode === 'login' ? tabLogin : tabSignup).focus();
      }
    });
  });

  document.querySelectorAll('.toggle-password').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      btn.textContent = showing ? 'Show' : 'Hide';
      btn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    });
  });

  btnForgotPassword.addEventListener('click', () => {
    forgotPasswordNote.hidden = !forgotPasswordNote.hidden;
  });

  function setButtonBusy(btn, busy, busyLabel) {
    if (!btn) return;
    if (busy) {
      if (!btn.dataset.origLabel) btn.dataset.origLabel = btn.textContent;
      if (busyLabel) btn.textContent = busyLabel;
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    } else {
      if (btn.dataset.origLabel) {
        btn.textContent = btn.dataset.origLabel;
        delete btn.dataset.origLabel;
      }
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  }

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert(loginAlert);
    if (!window.DaobeeValidation.validateForm(loginForm)) return;

    const email = document.getElementById('login-email').value;
    const password = document.getElementById('login-password').value;
    setButtonBusy(btnLoginSubmit, true, 'Signing in...');
    try {
      const res = await window.DaobeeStore.logIn({ email, password });
      if (res.mfaRequired) {
        pendingMfaTicket = res.mfaTicket;
        loginMfaBox.hidden = false;
        btnLoginSubmit.hidden = true;
        loginMfaCode.focus();
        return;
      }
      loginForm.reset();
      window.DaobeeValidation.clearFormState(loginForm);
      navigateTo('lobby');
    } catch (err) {
      showAlert(loginAlert, err.message || 'Unable to log in. Please try again.');
    } finally {
      setButtonBusy(btnLoginSubmit, false);
    }
  });

  btnVerifyMfaLogin.addEventListener('click', async () => {
    clearAlert(loginAlert);
    try {
      await window.DaobeeStore.verifyMfaLogin({
        mfaTicket: pendingMfaTicket,
        code: loginMfaCode.value,
      });
      resetLoginMfaUi();
      loginForm.reset();
      window.DaobeeValidation.clearFormState(loginForm);
      navigateTo('lobby');
    } catch (err) {
      showAlert(loginAlert, err.message || 'Invalid authenticator code.');
    }
  });

  signupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAlert(signupAlert);
    if (!window.DaobeeValidation.validateForm(signupForm)) return;

    if (!signupAgeConsent.checked) {
      showAlert(signupAlert, 'Please confirm you are 18+ and accept the Fair Play terms.');
      return;
    }

    const name = document.getElementById('signup-name').value;
    const email = document.getElementById('signup-email').value;
    const password = document.getElementById('signup-password').value;
    const submitBtn = signupForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, 'Creating account...');
    try {
      await window.DaobeeStore.signUp({ name, email, password, ageConfirmed: true });
      signupForm.reset();
      window.DaobeeValidation.clearFormState(signupForm);
      navigateTo('lobby');
    } catch (err) {
      showAlert(signupAlert, err.message || 'Unable to create account. Please try again.');
    } finally {
      setButtonBusy(submitBtn, false);
    }
  });

  // Lobby & Modals
  btnOpenWallet.addEventListener('click', () => openWalletModal('deposit'));
  btnAlertDeposit.addEventListener('click', () => openWalletModal('deposit'));
  btnOpenProfile.addEventListener('click', () => openProfileModal());

  btnLobbySignout.addEventListener('click', () => {
    // Optimistic sign out: update UI immediately while server clears HttpOnly cookie
    battleInstance?.disconnectSocket();
    window.DaobeeStore.setSessionCache(null);
    updateLandingSessionNote();
    navigateTo('daobee');
    window.DaobeeStore.signOut().catch(() => {});
  });

  tierButtons.forEach((btn) => {
    btn.addEventListener('click', () => enterTierBattle(btn.dataset.tier));
  });

  // Wallet Modal Events
  tabDeposit.addEventListener('click', () => switchWalletTab('deposit'));
  tabWithdraw.addEventListener('click', () => switchWalletTab('withdraw'));

  quickDepositButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      depositAmountInput.value = btn.dataset.amount;
      walletFeedback.hidden = true;
    });
  });

  function updateWithdrawFeePreview() {
    const gross = Math.floor(Number(withdrawAmountInput.value) || 0);
    const feePct = window.DaobeeStore.WITHDRAW_FEE_PCT || 6;
    if (gross < 240) {
      withdrawFeeSummary.textContent = '6% service charge · Credited to your bank/UPI within 24 hrs.';
      return;
    }
    const fee = Math.round((gross * feePct) / 100);
    const net = gross - fee;
    withdrawFeeSummary.textContent = `Request: ₹${gross} · Service Charge (${feePct}%): ₹${fee} · You Receive: ₹${net} (within 24 hrs)`;
  }

  withdrawAmountInput.addEventListener('input', updateWithdrawFeePreview);

  depositForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    walletFeedback.hidden = true;
    depositPendingBox.hidden = true;
    if (!window.DaobeeValidation.validateForm(depositForm)) return;

    const amount = Number(depositAmountInput.value);
    const method = depositMethodSelect.value;
    const submitBtn = depositForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, 'Processing...');
    let res;
    try {
      res = await window.DaobeeStore.deposit(amount, method);
    } finally {
      setButtonBusy(submitBtn, false);
    }
    if (!res.ok) {
      showInlineFeedback(walletFeedback, res.error, false);
      return;
    }

    if (res.mode === 'upi_gateway' && res.paymentUrl) {
      pendingOrderId = res.orderId;
      depositPaymentLink.href = res.paymentUrl;
      depositPendingText.textContent = `Order ${res.orderId} (₹${Math.floor(amount)}) ready. If your UPI app says "out of limit", copy the UPI ID on the payment page and pay directly inside GPay/PhonePe.`;
      depositPendingBox.hidden = false;
      startDepositPolling();
      window.open(res.paymentUrl, '_blank', 'noopener,noreferrer');
      showInlineFeedback(walletFeedback, 'UPI Gateway payment link ready! Complete payment to auto-credit your wallet.', true);
      return;
    }

    syncAllSessionViews();
    renderWalletModal();
    clearLobbyError();
    showInlineFeedback(walletFeedback, `Deposited ₹${Math.floor(amount)} (Sandbox)! Wallet: ₹${res.session.balance}`, true);
  });

  btnVerifyDeposit.addEventListener('click', async () => {
    if (!pendingOrderId) return;
    walletFeedback.hidden = true;
    await checkPendingDepositOnce({ manual: true });
  });

  withdrawForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    walletFeedback.hidden = true;
    if (!window.DaobeeValidation.validateForm(withdrawForm)) return;

    const amount = Number(withdrawAmountInput.value);
    const upi = withdrawUpiInput.value;
    const submitBtn = withdrawForm.querySelector('button[type="submit"]');
    setButtonBusy(submitBtn, true, 'Requesting payout...');
    let res;
    try {
      res = await window.DaobeeStore.withdraw(amount, upi);
    } finally {
      setButtonBusy(submitBtn, false);
    }
    if (!res.ok) {
      showInlineFeedback(walletFeedback, res.error, false);
      return;
    }

    const wd = res.withdrawal;
    syncAllSessionViews();
    renderWalletModal();
    updateWithdrawFeePreview();
    showInlineFeedback(
      walletFeedback,
      `Withdrawal requested! ₹${wd.netAmount} (after 6% fee ₹${wd.feeAmount}) will be sent to ${wd.upiId} within ${wd.eta}.`,
      true,
    );
  });

  // Profile Modal Events (Optimistic UI updates with automatic rollback on failure)
  profilePhotoInput.addEventListener('change', async () => {
    const file = profilePhotoInput.files?.[0];
    if (!file) return;
    clearAlert(profilePhotoError);
    const prev = window.DaobeeStore.getSession();
    try {
      const dataUrl = await processAvatarImage(file);
      if (prev) {
        window.DaobeeStore.setSessionCache({ ...prev, avatarUrl: dataUrl });
        syncAllSessionViews();
        renderProfileModal();
      }
      const res = await window.DaobeeStore.updateAvatar({
        avatarDataUrl: dataUrl,
        avatarEmoji: prev?.avatarEmoji || '🐝',
      });
      if (!res.ok) throw new Error(res.error);
      syncAllSessionViews();
      renderProfileModal();
    } catch (err) {
      if (prev) {
        window.DaobeeStore.setSessionCache(prev);
        syncAllSessionViews();
        renderProfileModal();
      }
      showAlert(profilePhotoError, err?.message || 'Could not use that image.');
    } finally {
      profilePhotoInput.value = '';
    }
  });

  btnRemovePhoto.addEventListener('click', async () => {
    const prev = window.DaobeeStore.getSession();
    const currentEmoji = prev?.avatarEmoji || '🐝';
    if (prev) {
      window.DaobeeStore.setSessionCache({ ...prev, avatarUrl: '', avatarEmoji: currentEmoji });
      syncAllSessionViews();
      renderProfileModal();
    }
    const res = await window.DaobeeStore.updateAvatar({ removePhoto: true, avatarEmoji: currentEmoji });
    if (!res.ok && prev) {
      window.DaobeeStore.setSessionCache(prev);
    }
    syncAllSessionViews();
    renderProfileModal();
  });

  presetAvatarButtons.forEach((btn) => {
    btn.addEventListener('click', async () => {
      const prev = window.DaobeeStore.getSession();
      const nextEmoji = btn.dataset.emoji || '🐝';
      if (prev) {
        window.DaobeeStore.setSessionCache({ ...prev, avatarUrl: '', avatarEmoji: nextEmoji });
        syncAllSessionViews();
        renderProfileModal();
      }
      const res = await window.DaobeeStore.updateAvatar({ removePhoto: true, avatarEmoji: nextEmoji });
      if (!res.ok && prev) {
        window.DaobeeStore.setSessionCache(prev);
      }
      syncAllSessionViews();
      renderProfileModal();
    });
  });

  // Profile MFA Setup / Enable / Disable
  btnMfaStart.addEventListener('click', async () => {
    profileMfaFeedback.hidden = true;
    mfaDisableMode = false;
    const res = await window.DaobeeStore.setupMfa();
    if (!res.ok) {
      showInlineFeedback(profileMfaFeedback, res.error, false);
      return;
    }
    profileMfaSecret.textContent = res.secret;
    profileMfaCode.value = '';
    profileMfaSetupArea.hidden = false;
    profileMfaCode.focus();
  });

  btnMfaDisable.addEventListener('click', () => {
    profileMfaFeedback.hidden = true;
    mfaDisableMode = true;
    profileMfaSecret.textContent = 'Enter your current 6-digit authenticator code to disable MFA.';
    profileMfaCode.value = '';
    profileMfaSetupArea.hidden = false;
    profileMfaCode.focus();
  });

  btnMfaConfirm.addEventListener('click', async () => {
    profileMfaFeedback.hidden = true;
    const code = profileMfaCode.value;
    const res = mfaDisableMode
      ? await window.DaobeeStore.disableMfa(code)
      : await window.DaobeeStore.enableMfa(code);
    if (!res.ok) {
      showInlineFeedback(profileMfaFeedback, res.error, false);
      return;
    }
    renderProfileModal();
    showInlineFeedback(profileMfaFeedback, mfaDisableMode ? 'MFA disabled.' : 'Two-Factor Auth enabled!', true);
  });

  // Battle Controls
  btnToggleCam.addEventListener('click', () => battleInstance?.toggleCamera());
  btnToggleMic.addEventListener('click', () => battleInstance?.toggleMic());

  btnBattleSound.addEventListener('click', () => {
    const battle = ensureBattleInstance();
    const nextMuted = !battle.muted;
    battle.setMuted(nextMuted);
    btnBattleSound.textContent = nextMuted ? 'Sound Off' : 'Sound On';
  });

  btnMatchAi.addEventListener('click', () => battleInstance?.requestAiOpponent());

  function leaveBattleSafely() {
    const phase = battleInstance?.phase;
    if (phase === 'shouting') {
      const ok = window.confirm('Leave now? Your entry money will be forfeited.');
      if (!ok) return;
    }
    battleInstance?.cancelOrLeave();
    navigateTo('lobby');
  }

  btnCancelMatch.addEventListener('click', leaveBattleSafely);
  btnLeaveBattle.addEventListener('click', leaveBattleSafely);
  btnChangeRoom.addEventListener('click', leaveBattleSafely);
  btnContinueTalk.addEventListener('click', () => battleInstance?.continueTalking());
  btnShowResult.addEventListener('click', () => battleInstance?.showResultAgain());
  btnEndCall.addEventListener('click', () => battleInstance?.endCallManually());

  btnRematch.addEventListener('click', () => {
    const session = window.DaobeeStore.getSession();
    if (!session) {
      navigateTo('auth');
      return;
    }
    if (activeTierAmount === 0) {
      if ((session.freeGamesRemaining ?? 6) <= 0) {
        navigateTo('lobby');
        showLobbyError('Daily limit reached (6/6 free games used today). Come back tomorrow or deposit funds to play cash rooms!', true);
        return;
      }
    } else if (session.balance < activeTierAmount) {
      navigateTo('lobby');
      showLobbyError(`Insufficient balance (₹${session?.balance ?? 0}). Deposit funds in your Wallet to play.`, true);
      return;
    }
    battleInstance?.startMatch(activeTierAmount, session);
  });

  const startBoost = (e) => {
    if (currentView !== 'battle') return;
    e.preventDefault();
    battleInstance?.setDemoShout(true);
  };
  const stopBoost = () => battleInstance?.setDemoShout(false);

  btnDemoShout.addEventListener('pointerdown', startBoost);
  window.addEventListener('pointerup', stopBoost);
  window.addEventListener('pointercancel', stopBoost);

  window.addEventListener('keydown', (e) => {
    if (currentView === 'battle' && e.code === 'Space' && !e.repeat) {
      if (document.activeElement?.tagName !== 'BUTTON') e.preventDefault();
      battleInstance?.setDemoShout(true);
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') battleInstance?.setDemoShout(false);
  });

  window.addEventListener('resize', () => {
    if (currentView === 'battle') battleInstance?.resizeCanvases();
  });

  window.addEventListener('beforeunload', () => {
    battleInstance?.cleanup();
  });

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash;
    if (hash === '#auth') navigateTo('auth', { pushHash: false });
    else if (hash === '#lobby') navigateTo('lobby', { pushHash: false });
    else if (hash === '#battle') navigateTo('lobby', { pushHash: false });
    else navigateTo('daobee', { pushHash: false });
  });

  // Async Boot from Server
  async function boot() {
    // Activate non-render-blocking Google Fonts stylesheet without inline JS (CSP-safe)
    const gfLink = document.getElementById('google-fonts-css');
    if (gfLink) gfLink.media = 'all';

    window.DaobeeValidation.init(document);
    setupDialogLightDismissFallback();

    try {
      await window.DaobeeStore.init();
    } catch {
      // Server temporarily unreachable; stay on landing page
    }

    updateLandingSessionNote();
    const initialHash = window.location.hash;
    if (initialHash === '#auth') {
      applyViewDOM('auth');
    } else if (initialHash === '#lobby' && window.DaobeeStore.getSession()) {
      applyViewDOM('lobby');
    } else {
      applyViewDOM('daobee');
      if (initialHash !== '#daobee') {
        window.history.replaceState({ view: 'daobee' }, '', '#daobee');
      }
    }

    if (window.DaobeeStore.getSession() && window.DaobeeStore.getConfig().paymentMode === 'upi_gateway') {
      window.DaobeeStore.syncPendingDeposits().then((res) => {
        if (res.ok && res.creditedCount > 0) {
          syncAllSessionViews();
          if (walletDialog.open) renderWalletModal();
        }
      }).catch(() => {});
    }

    renderOnlinePlayers();
    renderLeaderboard();
    window.setInterval(() => {
      driftOnlineCounts();
      renderOnlinePlayers();
      renderLeaderboard();
    }, 25000);
  }

  boot();
})();
