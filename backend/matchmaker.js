'use strict';

const TIERS = {
  0: { amount: 0, duration: 7, prize: 0, name: 'Free Practice', isFree: true },
  30: { amount: 30, duration: 7, prize: 60, name: 'Quick Roar' },
  50: { amount: 50, duration: 11, prize: 100, name: 'Power Scream' },
  100: { amount: 100, duration: 17, prize: 200, name: 'Mega Roar' },
};

const AI_OPPONENTS = [
  { name: 'Aarav_99', city: 'Mumbai', hue: 195, avatarEmoji: '🦊' },
  { name: 'RiyaVibe', city: 'Bengaluru', hue: 330, avatarEmoji: '🦋' },
  { name: 'KabirRoar', city: 'Delhi', hue: 265, avatarEmoji: '🦁' },
  { name: 'ZoyaSpark', city: 'Pune', hue: 158, avatarEmoji: '⚡' },
  { name: 'VikramDash', city: 'Hyderabad', hue: 28, avatarEmoji: '🔥' },
  { name: 'MeeraBuzz', city: 'Jaipur', hue: 46, avatarEmoji: '🐝' },
];

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function safePublicPlayer(profile) {
  return {
    id: profile.id,
    name: profile.name,
    level: profile.level,
    levelTitle: profile.levelTitle,
    avatarUrl: profile.avatarUrl || '',
    avatarEmoji: profile.avatarEmoji || '🐝',
    isBot: false,
  };
}

/**
 * Server-Side Single-Voice Anti-Cheat Verifier
 * Mirrors frontend DSP checks authoritatively so clients cannot spoof peak dB
 * or bypass multi-voice / mic-tamper / synthetic-audio disqualification.
 */
function createServerAntiCheatState() {
  return {
    violationSec: 0,
    disqualified: false,
    reasonCode: '',
    reasonText: '',
    integrityScore: 100,
    steadyLoudFrames: 0,
    lastLoudDb: 0,
  };
}

function evaluateTelemetryOnServer(state, packet, dtSec) {
  if (state.disqualified) {
    return { validForPeak: false, warning: true, disqualified: true, reasonCode: state.reasonCode, reasonText: state.reasonText, integrityScore: 0 };
  }

  const currentDb = clamp(Number(packet.currentDb) || 30, 20, 118);
  const clipRatio = clamp(Number(packet.clipRatio) || 0, 0, 1);
  const subBassRatio = clamp(Number(packet.subBassRatio) || 0, 0, 1);
  const vocalBandRatio = packet.vocalBandRatio === undefined ? 1 : clamp(Number(packet.vocalBandRatio) || 0, 0, 1);
  const lowVocalRatio = packet.lowVocalRatio === undefined ? 0.5 : clamp(Number(packet.lowVocalRatio) || 0, 0, 1);
  const spectralFlatness = packet.spectralFlatness === undefined ? 0.2 : clamp(Number(packet.spectralFlatness) || 0, 0, 1);
  const dominantHz = packet.dominantHz === undefined ? 250 : clamp(Number(packet.dominantHz) || 0, 0, 8000);
  const spikeSharpness = Number(packet.spikeSharpness) || 0;
  const clarity = clamp(Number(packet.clarity) || 0, 0, 1);
  const harmonicCount = Math.max(0, Math.floor(Number(packet.harmonicCount) || 0));
  const competingPeaks = Math.max(0, Math.floor(Number(packet.competingPeaks) || 0));

  // Constant-volume speaker/gadget drone detector (machine-flat loudness over ~1.3s)
  if (currentDb >= 70 && Math.abs(currentDb - (state.lastLoudDb || 0)) <= 0.35 && clarity > 0.90) {
    state.steadyLoudFrames = (state.steadyLoudFrames || 0) + 1;
  } else {
    state.steadyLoudFrames = 0;
  }
  state.lastLoudDb = currentDb;

  let reasonCode = '';
  let reasonText = '';

  if (currentDb >= 48) {
    if (clipRatio > 0.14 || (subBassRatio > 0.58 && currentDb > 58)) {
      reasonCode = 'mic-tamper';
      reasonText = 'Mic blowing or tapping detected — use your real voice!';
    } else if (dominantHz > 750 && lowVocalRatio < 0.16 && harmonicCount <= 2) {
      reasonCode = 'whistle';
      reasonText = 'Whistling detected — speak and shout with your real voice!';
    } else if (
      (spikeSharpness > 20 && clarity > 0.88 && harmonicCount <= 1 && competingPeaks === 0) ||
      (state.steadyLoudFrames >= 14)
    ) {
      reasonCode = 'synthetic-audio';
      reasonText = state.steadyLoudFrames >= 14
        ? 'Constant speaker/gadget audio detected — use your real voice!'
        : 'Speaker or synthetic tone detected — use your real voice!';
    } else if (competingPeaks >= 3 && clarity < 0.72) {
      reasonCode = 'multi-voice';
      reasonText = 'Multiple voices detected — only 1 player allowed!';
    } else if (vocalBandRatio < 0.40 && clarity < 0.35) {
      reasonCode = 'non-voice';
      reasonText = 'Non-voice sound detected — shout with your voice!';
    } else if (clarity < 0.26 || (spectralFlatness > 0.55 && clarity < 0.42)) {
      reasonCode = 'whisper';
      reasonText = 'Whispering or breath noise does not count — shout out loud!';
    }
  }

  if (reasonCode) {
    const penaltyScale = (reasonCode === 'whisper' || reasonCode === 'non-voice') ? 0.35 : 1;
    state.violationSec += dtSec * penaltyScale;
    state.reasonCode = reasonCode;
    state.reasonText = reasonText;
  } else {
    state.violationSec = Math.max(0, state.violationSec - dtSec * 0.75);
  }

  state.integrityScore = Math.round(clamp(100 - (state.violationSec / 1.6) * 100, 0, 100));
  if (state.violationSec >= 1.6) {
    state.disqualified = true;
  }

  return {
    validForPeak: !reasonCode,
    warning: Boolean(reasonCode),
    disqualified: state.disqualified,
    reasonCode: reasonCode || state.reasonCode,
    reasonText: reasonCode ? reasonText : state.reasonText,
    integrityScore: state.integrityScore,
  };
}

function createMatchmaker({ db, options = {} }) {
  const countdownStepMs = Number(options.countdownStepMs) || 900;
  const durationOverrideMs = Number(options.durationOverrideMs) || 0;

  const connectedLobby = new Set();
  const queues = {
    0: [],
    30: [],
    50: [],
    100: [],
  };
  const socketToMatch = new Map();
  const userToSocket = new Map();
  const activeMatches = new Map();
  const pairingLocks = new Set();
  const postCallPeers = new Map();

  function endPostCall(ws) {
    const info = postCallPeers.get(ws);
    if (!info) return;
    postCallPeers.delete(ws);
    if (info.peerWs) {
      postCallPeers.delete(info.peerWs);
      info.peerWs.send({
        type: 'call_ended',
        byPeer: true,
        message: `${ws.user?.name || 'Opponent'} ended the call.`,
      });
    }
  }

  function getRoomCounts() {
    return {
      0: queues[0].length + countActiveInTier(0),
      30: queues[30].length + countActiveInTier(30),
      50: queues[50].length + countActiveInTier(50),
      100: queues[100].length + countActiveInTier(100),
    };
  }

  function countActiveInTier(tierAmount) {
    let n = 0;
    activeMatches.forEach((m) => {
      if (m.tier.amount === tierAmount && m.phase !== 'settled') {
        n += m.isBot ? 1 : 2;
      }
    });
    return n;
  }

  function getOnlinePlayerNames() {
    const seen = new Set();
    const names = [];
    connectedLobby.forEach((client) => {
      const clean = String(client.user?.name || '').trim().slice(0, 28);
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.add(clean.toLowerCase());
        names.push(clean);
      }
    });
    return names.slice(-20).reverse();
  }

  function broadcastRoomCounts() {
    const payload = {
      type: 'room_counts',
      counts: getRoomCounts(),
      onlineNames: getOnlinePlayerNames(),
      totalOnline: connectedLobby.size,
    };
    connectedLobby.forEach((ws) => ws.send(payload));
  }

  function removeFromAllQueues(ws) {
    let changed = false;
    [0, 30, 50, 100].forEach((tier) => {
      const idx = queues[tier].indexOf(ws);
      if (idx !== -1) {
        queues[tier].splice(idx, 1);
        changed = true;
      }
    });
    if (changed) broadcastRoomCounts();
  }

  function clearMatchTimers(match) {
    match.timers.forEach((id) => clearTimeout(id));
    match.timers.clear();
    if (match.tickInterval) {
      clearInterval(match.tickInterval);
      match.tickInterval = null;
    }
  }

  function scheduleOnMatch(match, fn, delayMs) {
    const id = setTimeout(() => {
      match.timers.delete(id);
      fn();
    }, delayMs);
    match.timers.add(id);
  }

  function startMatchLifecycle(match) {
    const durationMs = durationOverrideMs > 0 ? durationOverrideMs : match.tier.duration * 1000;

    let count = 3;
    const emitCountdown = () => {
      if (match.phase === 'settled') return;
      if (count > 0) {
        match.p1.ws.send({ type: 'countdown_tick', value: count });
        if (match.p2?.ws) match.p2.ws.send({ type: 'countdown_tick', value: count });
        count -= 1;
        scheduleOnMatch(match, emitCountdown, countdownStepMs);
      } else {
        match.p1.ws.send({ type: 'countdown_tick', value: 'SHOUT!' });
        if (match.p2?.ws) match.p2.ws.send({ type: 'countdown_tick', value: 'SHOUT!' });
        scheduleOnMatch(match, () => beginShoutPhase(match, durationMs), Math.min(550, countdownStepMs));
      }
    };

    emitCountdown();
  }

  function beginShoutPhase(match, durationMs) {
    if (match.phase === 'settled') return;
    match.phase = 'shouting';
    match.startedAt = Date.now();
    match.endsAt = match.startedAt + durationMs;

    const startMsg = {
      type: 'shout_start',
      durationSec: match.tier.duration,
      durationMs,
      serverEndsAt: match.endsAt,
    };
    match.p1.ws.send(startMsg);
    if (match.p2?.ws) match.p2.ws.send(startMsg);

    match.tickInterval = setInterval(() => {
      if (match.phase !== 'shouting') return;
      const now = Date.now();
      const remainingMs = Math.max(0, match.endsAt - now);

      if (match.isBot) {
        stepAiOpponent(match, 0.1);
        match.p1.ws.send({
          type: 'opponent_meter',
          currentDb: Number(match.p2.currentDb.toFixed(1)),
          peakDb: Number(match.p2.peakDb.toFixed(1)),
        });
      }

      const tickPayload = { type: 'timer_tick', remainingMs };
      match.p1.ws.send(tickPayload);
      if (match.p2?.ws) match.p2.ws.send(tickPayload);

      if (remainingMs <= 0) {
        settleMatch(match, { reason: 'time_up' }).catch(() => {});
      }
    }, 100);
  }

  function stepAiOpponent(match, dt) {
    const p2 = match.p2;
    p2.elapsed += dt;
    if (Math.random() < dt * 1.6) {
      p2.burst = 0.68 + Math.random() * 0.32;
    } else {
      p2.burst = Math.max(0.28, p2.burst - dt * 0.35);
    }
    const wave = Math.sin(p2.elapsed * 9.5) * 4.5 + Math.cos(p2.elapsed * 17) * 2.8;
    const target = clamp(46 + (p2.targetPeak - 46) * p2.burst + wave, 36, 102);
    p2.currentDb += (target - p2.currentDb) * Math.min(1, dt * 8.5);
    if (p2.currentDb > p2.peakDb) p2.peakDb = p2.currentDb;
    p2.sumDb += p2.currentDb;
    p2.samples += 1;
  }

  async function settleMatch(match, { reason = 'time_up', disqualifiedSlot = null, forfeitSlot = null, cheatReason = '' } = {}) {
    if (match.phase === 'settled') return;
    match.phase = 'settled';
    clearMatchTimers(match);

    const p1Peak = Number((match.p1.peakDb > 0 ? match.p1.peakDb : (match.p1.fallbackPeakDb || 0)).toFixed(1));
    const p2Peak = Number((match.p2.peakDb > 0 ? match.p2.peakDb : (match.p2.fallbackPeakDb || 0)).toFixed(1));
    const p1Avg = Number((match.p1.samples > 0 ? match.p1.sumDb / match.p1.samples : 0).toFixed(1));
    const p2Avg = Number((match.p2.samples > 0 ? match.p2.sumDb / match.p2.samples : 0).toFixed(1));

    const p1Cheated = disqualifiedSlot === 'p1';
    const p2Cheated = disqualifiedSlot === 'p2';

    let p1Outcome = 'tie';
    let p2Outcome = 'tie';
    let winnerId = null;

    if (p1Cheated || forfeitSlot === 'p1') {
      p1Outcome = 'loss';
      p2Outcome = 'win';
      winnerId = match.isBot ? null : match.p2.userId;
    } else if (p2Cheated || forfeitSlot === 'p2') {
      p1Outcome = 'win';
      p2Outcome = 'loss';
      winnerId = match.p1.userId;
    } else if (p1Peak > p2Peak + 0.3) {
      p1Outcome = 'win';
      p2Outcome = 'loss';
      winnerId = match.p1.userId;
    } else if (p2Peak > p1Peak + 0.3) {
      p1Outcome = 'loss';
      p2Outcome = 'win';
      winnerId = match.isBot ? null : match.p2.userId;
    } else if (p1Avg > p2Avg + 0.3) {
      p1Outcome = 'win';
      p2Outcome = 'loss';
      winnerId = match.p1.userId;
    } else if (p2Avg > p1Avg + 0.3) {
      p1Outcome = 'loss';
      p2Outcome = 'win';
      winnerId = match.isBot ? null : match.p2.userId;
    }

    const dbRes = await db.settleMatchAtomic({
      matchId: match.id,
      tierAmount: match.tier.amount,
      player1Id: match.p1.userId,
      player2Id: match.isBot ? null : match.p2.userId,
      isBot: match.isBot,
      p1Outcome,
      p2Outcome,
      p1PeakDb: p1Peak,
      p2PeakDb: p2Peak,
      p1AvgDb: p1Avg,
      p2AvgDb: p2Avg,
      p1Cheated,
      p2Cheated,
      winnerId,
    });

    await db.writeAudit(match.p1.userId, p1Cheated ? 'match_dq' : `match_${p1Outcome}`);
    if (!match.isBot && match.p2.userId) {
      await db.writeAudit(match.p2.userId, p2Cheated ? 'match_dq' : `match_${p2Outcome}`);
    }

    const keepCallOpen = !match.isBot && !forfeitSlot && Boolean(match.p1.ws && match.p2?.ws);

    match.p1.ws.send({
      type: 'match_result',
      matchId: match.id,
      tier: match.tier,
      outcome: p1Outcome,
      reason,
      cheated: p1Cheated,
      opponentCheated: p2Cheated,
      opponentForfeited: forfeitSlot === 'p2',
      cheatReason: p1Cheated ? cheatReason : '',
      localPeak: p1Peak,
      localAvg: p1Avg,
      remotePeak: p2Peak,
      remoteAvg: p2Avg,
      opponentName: match.p2.publicInfo.name,
      callActive: keepCallOpen,
      profile: dbRes.p1Profile,
    });

    if (!match.isBot && match.p2.ws) {
      match.p2.ws.send({
        type: 'match_result',
        matchId: match.id,
        tier: match.tier,
        outcome: p2Outcome,
        reason,
        cheated: p2Cheated,
        opponentCheated: p1Cheated,
        opponentForfeited: forfeitSlot === 'p1',
        cheatReason: p2Cheated ? cheatReason : '',
        localPeak: p2Peak,
        localAvg: p2Avg,
        remotePeak: p1Peak,
        remoteAvg: p1Avg,
        opponentName: match.p1.publicInfo.name,
        callActive: keepCallOpen,
        profile: dbRes.p2Profile,
      });
    }

    socketToMatch.delete(match.p1.ws);
    if (!match.isBot && match.p2.ws) socketToMatch.delete(match.p2.ws);
    activeMatches.delete(match.id);
    if (keepCallOpen) {
      postCallPeers.set(match.p1.ws, { peerWs: match.p2.ws, peerName: match.p2.publicInfo.name });
      postCallPeers.set(match.p2.ws, { peerWs: match.p1.ws, peerName: match.p1.publicInfo.name });
    }
    broadcastRoomCounts();
  }

  async function createBotMatchForPlayer(ws, tierAmount) {
    const tier = TIERS[tierAmount];
    if (!tier) return;

    const deduct = tier.amount === 0
      ? await db.atomicConsumeFreeGame(ws.user.id)
      : await db.atomicDeductEntry(ws.user.id, tier.amount);
    if (!deduct.ok) {
      ws.send({
        type: 'error',
        code: tier.amount === 0 ? 'free_limit_reached' : 'insufficient_balance',
        message: deduct.error,
        profile: await db.getUserProfile(ws.user.id),
      });
      return;
    }

    const bot = AI_OPPONENTS[Math.floor(Math.random() * AI_OPPONENTS.length)];
    const matchId = await db.createMatch({
      tierAmount: tier.amount,
      durationSec: tier.duration,
      player1Id: ws.user.id,
      player2Id: null,
      isBot: true,
    });

    const match = {
      id: matchId,
      tier,
      isBot: true,
      phase: 'countdown',
      timers: new Set(),
      tickInterval: null,
      p1: {
        userId: ws.user.id,
        ws,
        publicInfo: safePublicPlayer(deduct.profile),
        currentDb: 30,
        peakDb: 0,
        fallbackPeakDb: 0,
        recentValidDbs: [],
        sumDb: 0,
        samples: 0,
        antiCheat: createServerAntiCheatState(),
        lastTelemetryAt: 0,
      },
      p2: {
        userId: null,
        ws: null,
        publicInfo: {
          id: 'ai',
          name: `${bot.name} (AI)`,
          city: bot.city,
          hue: bot.hue,
          level: 1 + Math.floor(Math.random() * 4),
          levelTitle: 'Practice Bot',
          avatarUrl: '',
          avatarEmoji: bot.avatarEmoji,
          isBot: true,
        },
        currentDb: 30,
        peakDb: 0,
        fallbackPeakDb: 0,
        recentValidDbs: [],
        sumDb: 0,
        samples: 0,
        elapsed: 0,
        burst: 0,
        targetPeak: 75 + Math.random() * 18,
      },
    };

    activeMatches.set(matchId, match);
    socketToMatch.set(ws, { match, slot: 'p1' });

    ws.send({
      type: 'match_found',
      matchId,
      tier,
      isBot: true,
      initiator: true,
      opponent: match.p2.publicInfo,
      profile: deduct.profile,
    });

    broadcastRoomCounts();
    startMatchLifecycle(match);
  }

  async function tryPairInTier(tierAmount) {
    if (pairingLocks.has(tierAmount)) return;
    pairingLocks.add(tierAmount);
    try {
      const queue = queues[tierAmount];
      const tier = TIERS[tierAmount];
      while (queue.length >= 2) {
        const ws1 = queue.shift();
        const ws2 = queue.shift();

        if (ws1.user.id === ws2.user.id) {
          // Prevent self-matching in two tabs of the same account
          queue.unshift(ws1);
          ws2.send({ type: 'error', code: 'self_match', message: 'You are already queued in another tab for this room.' });
          return;
        }

        const d1 = tier.amount === 0
          ? await db.atomicConsumeFreeGame(ws1.user.id)
          : await db.atomicDeductEntry(ws1.user.id, tier.amount);
        if (!d1.ok) {
          ws1.send({
            type: 'error',
            code: tier.amount === 0 ? 'free_limit_reached' : 'insufficient_balance',
            message: d1.error,
            profile: await db.getUserProfile(ws1.user.id),
          });
          queue.unshift(ws2);
          continue;
        }

        const d2 = tier.amount === 0
          ? await db.atomicConsumeFreeGame(ws2.user.id)
          : await db.atomicDeductEntry(ws2.user.id, tier.amount);
        if (!d2.ok) {
          if (tier.amount === 0) {
            await db.atomicRefundFreeGame(ws1.user.id);
          } else {
            await db.atomicRefundEntry(ws1.user.id, tier.amount, `Refund ₹${tier.amount} (opponent lacked balance)`);
          }
          ws2.send({
            type: 'error',
            code: tier.amount === 0 ? 'free_limit_reached' : 'insufficient_balance',
            message: d2.error,
            profile: await db.getUserProfile(ws2.user.id),
          });
          queue.unshift(ws1);
          continue;
        }

        const matchId = await db.createMatch({
          tierAmount: tier.amount,
          durationSec: tier.duration,
          player1Id: ws1.user.id,
          player2Id: ws2.user.id,
          isBot: false,
        });

        const match = {
          id: matchId,
          tier,
          isBot: false,
          phase: 'countdown',
          timers: new Set(),
          tickInterval: null,
          p1: {
            userId: ws1.user.id,
            ws: ws1,
            publicInfo: safePublicPlayer(d1.profile),
            currentDb: 30,
            peakDb: 0,
            fallbackPeakDb: 0,
            recentValidDbs: [],
            sumDb: 0,
            samples: 0,
            antiCheat: createServerAntiCheatState(),
            lastTelemetryAt: 0,
          },
          p2: {
            userId: ws2.user.id,
            ws: ws2,
            publicInfo: safePublicPlayer(d2.profile),
            currentDb: 30,
            peakDb: 0,
            fallbackPeakDb: 0,
            recentValidDbs: [],
            sumDb: 0,
            samples: 0,
            antiCheat: createServerAntiCheatState(),
            lastTelemetryAt: 0,
          },
        };

        activeMatches.set(matchId, match);
        socketToMatch.set(ws1, { match, slot: 'p1' });
        socketToMatch.set(ws2, { match, slot: 'p2' });

        ws1.send({
          type: 'match_found',
          matchId,
          tier,
          isBot: false,
          initiator: true,
          opponent: match.p2.publicInfo,
          profile: d1.profile,
        });
        ws2.send({
          type: 'match_found',
          matchId,
          tier,
          isBot: false,
          initiator: false,
          opponent: match.p1.publicInfo,
          profile: d2.profile,
        });

        broadcastRoomCounts();
        startMatchLifecycle(match);
      }
    } finally {
      pairingLocks.delete(tierAmount);
    }
  }

  async function handleCancelOrLeave(ws, isDisconnect = false) {
    removeFromAllQueues(ws);
    const active = socketToMatch.get(ws);
    if (!active) return;

    const { match, slot } = active;
    if (match.phase === 'countdown') {
      clearMatchTimers(match);
      match.phase = 'settled';
      const refund = (uid, msg) => (match.tier.amount === 0 ? db.atomicRefundFreeGame(uid) : db.atomicRefundEntry(uid, match.tier.amount, msg));
      const p1Prof = await refund(match.p1.userId, `Cancelled ₹${match.tier.amount} Room Refund`);
      match.p1.ws.send({ type: 'match_cancelled', message: 'Match cancelled before start. Your entry was refunded.', profile: p1Prof });
      if (!match.isBot && match.p2.ws) {
        const p2Prof = await refund(match.p2.userId, `Opponent cancelled — ₹${match.tier.amount} refunded`);
        match.p2.ws.send({ type: 'match_cancelled', message: 'Opponent left before start. Your entry was refunded.', profile: p2Prof });
      }
      socketToMatch.delete(match.p1.ws);
      if (!match.isBot && match.p2.ws) socketToMatch.delete(match.p2.ws);
      activeMatches.delete(match.id);
      broadcastRoomCounts();
    } else if (match.phase === 'shouting') {
      await settleMatch(match, {
        reason: isDisconnect ? 'opponent_disconnected' : 'opponent_forfeit',
        forfeitSlot: slot,
      });
    }
  }

  function handleConnection(ws) {
    // Allow only 1 active WS per user account for clean matchmaking
    const existing = userToSocket.get(ws.user.id);
    if (existing && existing !== ws) {
      existing.send({ type: 'error', code: 'session_replaced', message: 'Connected from another tab.' });
      existing.close(4000);
    }
    userToSocket.set(ws.user.id, ws);
    connectedLobby.add(ws);

    broadcastRoomCounts();

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      try {
        switch (msg.type) {
          case 'join_queue': {
            const tierAmount = Number(msg.tier);
            if (!TIERS[tierAmount]) {
              ws.send({ type: 'error', code: 'invalid_tier', message: 'Choose Free, ₹30, ₹50, or ₹100.' });
              return;
            }
            if (socketToMatch.has(ws)) return;
            const profile = await db.getUserProfile(ws.user.id);
            if (tierAmount === 0) {
              if (!profile || profile.freeGamesRemaining <= 0) {
                ws.send({
                  type: 'error',
                  code: 'free_limit_reached',
                  message: 'Daily limit reached (6/6 free games used today). Come back tomorrow or deposit ₹100+ to play cash rooms!',
                  profile,
                });
                return;
              }
            } else if (!profile || profile.balance < tierAmount) {
              ws.send({
                type: 'error',
                code: 'insufficient_balance',
                message: `Insufficient balance (₹${profile?.balance ?? 0}). Deposit at least ₹100 in your Wallet to play.`,
                profile,
              });
              return;
            }
            removeFromAllQueues(ws);
            endPostCall(ws);
            queues[tierAmount].push(ws);
            ws.send({ type: 'queue_joined', tier: TIERS[tierAmount], queueSize: queues[tierAmount].length });
            broadcastRoomCounts();
            await tryPairInTier(tierAmount);
            break;
          }

          case 'cancel_queue': {
            endPostCall(ws);
            await handleCancelOrLeave(ws, false);
            ws.send({ type: 'queue_cancelled' });
            break;
          }

          case 'play_bot': {
            if (socketToMatch.has(ws)) return;
            const tierAmount = Number(msg.tier);
            if (!TIERS[tierAmount]) return;
            endPostCall(ws);
            removeFromAllQueues(ws);
            await createBotMatchForPlayer(ws, tierAmount);
            break;
          }

          case 'webrtc_offer':
          case 'webrtc_answer':
          case 'webrtc_ice': {
            const active = socketToMatch.get(ws);
            const peerWs = active
              ? (!active.match.isBot ? (active.slot === 'p1' ? active.match.p2?.ws : active.match.p1?.ws) : null)
              : postCallPeers.get(ws)?.peerWs;
            if (!peerWs) return;
            // Relay strictly between the two paired players in this match or post-match call (BOLA-safe)
            peerWs.send({
              type: msg.type,
              matchId: active?.match?.id || null,
              payload: msg.payload,
            });
            break;
          }

          case 'end_call': {
            endPostCall(ws);
            break;
          }

          case 'audio_telemetry': {
            const active = socketToMatch.get(ws);
            if (!active || active.match.phase !== 'shouting') return;
            const me = active.slot === 'p1' ? active.match.p1 : active.match.p2;
            const peer = active.slot === 'p1' ? active.match.p2 : active.match.p1;

            const now = Date.now();
            const dtSec = me.lastTelemetryAt > 0 ? clamp((now - me.lastTelemetryAt) / 1000, 0.02, 0.25) : 0.1;
            me.lastTelemetryAt = now;

            const currentDb = clamp(Number(msg.currentDb) || 30, 20, 118);
            me.currentDb = currentDb;

            const verdict = evaluateTelemetryOnServer(me.antiCheat, msg, dtSec);
            if (verdict.disqualified) {
              await settleMatch(active.match, {
                reason: 'disqualified',
                disqualifiedSlot: active.slot,
                cheatReason: verdict.reasonText,
              });
              return;
            }

            if (verdict.validForPeak) {
              if (!Array.isArray(me.recentValidDbs)) me.recentValidDbs = [];
              me.recentValidDbs.push(currentDb);
              if (me.recentValidDbs.length > 3) me.recentValidDbs.shift();
              if (currentDb > (me.fallbackPeakDb || 0)) me.fallbackPeakDb = currentDb;
              if (me.recentValidDbs.length >= 3) {
                const sustainedAvg = (me.recentValidDbs[0] + me.recentValidDbs[1] + me.recentValidDbs[2]) / 3;
                if (sustainedAvg > me.peakDb) me.peakDb = sustainedAvg;
              }
              me.sumDb += currentDb;
              me.samples += 1;
            } else {
              me.recentValidDbs = [];
            }

            const displayedPeak = me.peakDb > 0 ? me.peakDb : (me.fallbackPeakDb || 0);
            ws.send({
              type: 'server_integrity',
              integrityScore: verdict.integrityScore,
              warning: verdict.warning,
              reasonText: verdict.reasonText,
              peakDb: Number(displayedPeak.toFixed(1)),
            });

            if (!active.match.isBot && peer?.ws) {
              peer.ws.send({
                type: 'opponent_meter',
                currentDb: Number(me.currentDb.toFixed(1)),
                peakDb: Number(displayedPeak.toFixed(1)),
              });
            }
            break;
          }

          case 'leave_match': {
            endPostCall(ws);
            await handleCancelOrLeave(ws, false);
            break;
          }

          default:
            break;
        }
      } catch {
        // Keep socket alive and avoid unhandled promise rejections
      }
    });

    ws.on('close', () => {
      connectedLobby.delete(ws);
      if (userToSocket.get(ws.user.id) === ws) {
        userToSocket.delete(ws.user.id);
      }
      endPostCall(ws);
      handleCancelOrLeave(ws, true).catch(() => {});
      broadcastRoomCounts();
    });
  }

  function notifyUser(userId, payload) {
    const ws = userToSocket.get(String(userId));
    if (ws) ws.send(payload);
  }

  return {
    handleConnection,
    getRoomCounts,
    notifyUser,
  };
}

module.exports = { createMatchmaker, TIERS, evaluateTelemetryOnServer, createServerAntiCheatState };
