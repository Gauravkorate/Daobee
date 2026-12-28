(() => {
  'use strict';

  const TIERS = {
    0: { amount: 0, duration: 7, prize: 0, name: 'Free Practice', isFree: true },
    30: { amount: 30, duration: 7, prize: 60, name: 'Quick Roar' },
    50: { amount: 50, duration: 11, prize: 100, name: 'Power Scream' },
    100: { amount: 100, duration: 17, prize: 200, name: 'Mega Roar' },
  };

  function clamp(v, min, max) {
    return Math.min(max, Math.max(min, v));
  }

  class DaobeeBattle {
    constructor(callbacks = {}) {
      this.callbacks = callbacks;

      this.el = {
        tierBadge: document.getElementById('battle-tier-badge'),
        prizeBadge: document.getElementById('battle-prize-badge'),
        battleStatus: document.getElementById('battle-status'),
        battleTimer: document.getElementById('battle-timer'),
        bannerLocalPeak: document.getElementById('banner-local-peak'),
        bannerRemotePeak: document.getElementById('banner-remote-peak'),
        tugLocalFill: document.getElementById('tug-local-fill'),

        tileLocal: document.getElementById('tile-local'),
        tileRemote: document.getElementById('tile-remote'),
        localVideo: document.getElementById('local-video'),
        localFallback: document.getElementById('local-avatar-fallback'),
        localFallbackImg: document.getElementById('local-fallback-img'),
        localFallbackEmoji: document.getElementById('local-fallback-emoji'),
        localFallbackNote: document.getElementById('local-fallback-note'),
        localName: document.getElementById('local-name'),
        localMicStatus: document.getElementById('local-mic-status'),
        localAnticheatStatus: document.getElementById('local-anticheat-status'),
        localWaveCanvas: document.getElementById('local-wave-canvas'),
        localCurrentDb: document.getElementById('local-current-db'),
        localPeakDb: document.getElementById('local-peak-db'),
        localMeterFill: document.getElementById('local-meter-fill'),

        remoteVideo: document.getElementById('remote-video'),
        remoteCanvas: document.getElementById('remote-video-canvas'),
        remoteName: document.getElementById('remote-name'),
        remoteTierTag: document.getElementById('remote-tier-tag'),
        remoteCurrentDb: document.getElementById('remote-current-db'),
        remotePeakDb: document.getElementById('remote-peak-db'),
        remoteMeterFill: document.getElementById('remote-meter-fill'),

        overlayMatching: document.getElementById('overlay-matching'),
        matchingTierPill: document.getElementById('matching-tier-pill'),
        matchingStatusText: document.getElementById('matching-status-text'),

        overlayCountdown: document.getElementById('overlay-countdown'),
        countdownMatchLabel: document.getElementById('countdown-match-label'),
        countdownNumber: document.getElementById('countdown-number'),
        countdownHint: document.getElementById('countdown-hint'),

        overlayResult: document.getElementById('overlay-result'),
        resultBadge: document.getElementById('result-badge'),
        resultTitle: document.getElementById('result-title'),
        resultSubtitle: document.getElementById('result-subtitle'),
        resultLocalPeak: document.getElementById('result-local-peak'),
        resultLocalAvg: document.getElementById('result-local-avg'),
        resultRemoteWho: document.getElementById('result-remote-who'),
        resultRemotePeak: document.getElementById('result-remote-peak'),
        resultRemoteAvg: document.getElementById('result-remote-avg'),
        resultPayoutBox: document.getElementById('result-payout-box'),
        btnRematch: document.getElementById('btn-rematch'),
        btnContinueTalk: document.getElementById('btn-continue-talk'),
        btnShowResult: document.getElementById('btn-show-result'),
        btnEndCall: document.getElementById('btn-end-call'),

        btnToggleCam: document.getElementById('btn-toggle-cam'),
        btnToggleMic: document.getElementById('btn-toggle-mic'),
        camStatePill: document.getElementById('cam-state-pill'),
        micStatePill: document.getElementById('mic-state-pill'),
        mediaPermissionNote: document.getElementById('media-permission-note'),
        btnDemoShout: document.getElementById('btn-demo-shout'),
      };

      this.localWaveCtx = this.el.localWaveCanvas.getContext('2d');
      this.remoteCtx = this.el.remoteCanvas.getContext('2d');
      this.antiCheat = new window.DaobeeAntiCheat();

      this.ws = null;
      this.peerConnection = null;
      this.remoteStream = null;
      this.pendingIce = [];
      this.hasRemoteVideoStream = false;
      this.inPostMatchCall = false;
      this.isInitiator = false;
      this.makingOffer = false;
      this.remoteVideoState = '';

      this.phase = 'idle'; // idle | matching | countdown | shouting | result
      this.tier = TIERS[50];
      this.playerName = 'You';
      this.opponent = { name: 'Opponent', city: 'Hive', hue: 195, avatarEmoji: '🦊', isBot: false };

      this.muted = false;
      this.sfxCtx = null;

      this.mediaStream = null;
      this.audioContext = null;
      this.analyser = null;
      this.timeData = null;
      this.freqData = null;
      this.camEnabled = true;
      this.micEnabled = true;
      this.hasLiveMic = false;
      this.hasLiveCam = false;

      this.demoShoutActive = false;
      this.demoShoutLevel = 0;

      this.localCurrentDb = 30;
      this.localPeakDb = 0;
      this.remoteCurrentDb = 30;
      this.remotePeakDb = 0;
      this.noiseFloorSamples = [];
      this.noiseFloorDbfs = -62;
      this.windowMaxDb = 30;

      this.remainingTime = 0;
      this.elapsed = 0;
      this.lastFrameTime = 0;
      this.lastTelemetrySentAt = 0;
      this.rafId = null;

      this.waveWidth = 300;
      this.waveHeight = 36;
      this.remoteWidth = 480;
      this.remoteHeight = 360;
    }

    static getTierConfig(amount) {
      return TIERS[Number(amount)] || TIERS[50];
    }

    connectSocket() {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws`;
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        this.handleServerMessage(msg);
      });

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null;
      });
    }

    disconnectSocket() {
      if (this.ws) {
        try {
          this.ws.close(1000);
        } catch {
          // ignore
        }
        this.ws = null;
      }
    }

    sendWs(payload) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify(payload));
        return true;
      }
      return false;
    }

    syncRemoteAudioMute() {
      if (!this.el.remoteVideo) return;
      // Auto-mute opponent speaker audio strictly during the active shout window
      // so speaker bleed never contaminates the player's mic or triggers multi-voice anti-cheat.
      this.el.remoteVideo.muted = Boolean(this.muted || this.phase === 'shouting');
      this.el.remoteVideo.volume = 1;
    }

    setMuted(muted) {
      this.muted = Boolean(muted);
      this.syncRemoteAudioMute();
    }

    setDemoShout(active) {
      // Boost is strictly a no-mic fallback. With a live mic attached it is disabled.
      if (active && this.hasLiveMic) active = false;
      this.demoShoutActive = Boolean(active);
      this.el.btnDemoShout.classList.toggle('is-shouting', this.demoShoutActive);
    }

    reducedMotion() {
      return (
        document.body.classList.contains('motion-paused') ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
    }

    playCue(freq, duration, type = 'sine', gainPeak = 0.08, slideTo = null) {
      if (this.muted) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!this.sfxCtx) this.sfxCtx = new AudioCtx();
      if (this.sfxCtx.state === 'suspended') {
        this.sfxCtx.resume().catch(() => {});
      }

      const now = this.sfxCtx.currentTime;
      const osc = this.sfxCtx.createOscillator();
      const gain = this.sfxCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, now + duration);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(gain);
      gain.connect(this.sfxCtx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    applyPlayerAvatarFallback(avatarUrl, avatarEmoji) {
      if (avatarUrl) {
        this.el.localFallbackImg.src = avatarUrl;
        this.el.localFallbackImg.hidden = false;
        this.el.localFallbackEmoji.hidden = true;
      } else {
        this.el.localFallbackImg.hidden = true;
        this.el.localFallbackImg.removeAttribute('src');
        this.el.localFallbackEmoji.textContent = avatarEmoji || '🐝';
        this.el.localFallbackEmoji.hidden = false;
      }
    }

    setAntiCheatBadge(mode, text) {
      const badge = this.el.localAnticheatStatus;
      if (!badge) return;
      badge.classList.remove('is-verified', 'is-warning', 'is-cheat');
      if (mode === 'verified') badge.classList.add('is-verified');
      else if (mode === 'warning') badge.classList.add('is-warning');
      else if (mode === 'cheat') badge.classList.add('is-cheat');
      badge.textContent = text;
    }

    async waitForSocketOpen() {
      this.connectSocket();
      if (this.ws?.readyState === WebSocket.OPEN) return true;
      return new Promise((resolve) => {
        const ws = this.ws;
        if (!ws) {
          resolve(false);
          return;
        }
        const timer = window.setTimeout(() => resolve(false), 5000);
        ws.addEventListener('open', () => {
          window.clearTimeout(timer);
          resolve(true);
        }, { once: true });
        ws.addEventListener('error', () => {
          window.clearTimeout(timer);
          resolve(false);
        }, { once: true });
      });
    }

    async startMatch(tierAmount, playerProfile = {}) {
      this.cleanupMatchResources();
      this.antiCheat.reset();

      this.tier = DaobeeBattle.getTierConfig(tierAmount);
      this.playerName = playerProfile.name || 'You';
      this.opponent = { name: 'Matching...', city: '', hue: 195, avatarEmoji: '🦊', isBot: false };
      this.applyPlayerAvatarFallback(playerProfile.avatarUrl, playerProfile.avatarEmoji);

      this.localCurrentDb = 30;
      this.localPeakDb = 0;
      this.remoteCurrentDb = 30;
      this.remotePeakDb = 0;
      this.noiseFloorSamples = [];
      this.noiseFloorDbfs = -62;
      this.windowMaxDb = 30;
      this.remainingTime = this.tier.duration;
      this.elapsed = 0;
      this.lastTelemetrySentAt = 0;
      this.hasRemoteVideoStream = false;
      this.remoteVideoState = '';
      this.isInitiator = false;
      this.makingOffer = false;
      this.queuedAfterMedia = false;
      this.phase = 'matching';

      this.el.remoteVideo.hidden = true;
      this.el.remoteVideo.srcObject = null;
      this.el.remoteCanvas.hidden = false;

      const roomLabel = this.tier.amount === 0 ? 'Free Room' : `₹${this.tier.amount} Room`;
      const prizeLabel = this.tier.amount === 0 ? 'FREE' : `₹${this.tier.prize}`;
      this.el.tierBadge.textContent = `${roomLabel} · ${this.tier.duration}s`;
      this.el.prizeBadge.textContent = prizeLabel;
      this.el.localName.textContent = `${this.playerName} (You)`;
      this.el.remoteName.textContent = 'Searching...';
      this.el.remoteTierTag.textContent = this.tier.amount === 0 ? 'LIVE • FREE' : `LIVE • ₹${this.tier.amount}`;
      this.el.battleStatus.textContent = `Queueing ${roomLabel}`;
      this.el.battleTimer.textContent = `${this.tier.duration.toFixed(1)}s`;
      this.el.matchingTierPill.textContent = `${roomLabel} · ${this.tier.duration}s`;
      this.el.matchingStatusText.textContent = `Waiting for another real ${roomLabel} player — or tap "Match AI Challenger" below to test solo.`;
      this.el.btnRematch.textContent = this.tier.amount === 0 ? 'Rematch (Free)' : `Rematch (₹${this.tier.amount})`;

      this.el.tileLocal.classList.remove('is-leading');
      this.el.tileRemote.classList.remove('is-leading');
      this.setAntiCheatBadge('verified', 'Server Voice Shield Ready');
      this.setMediaPermissionNote('');

      this.updateMeterUI();
      this.setOverlay('matching');
      this.resizeCanvases();

      this.lastFrameTime = performance.now();
      this.rafId = window.requestAnimationFrame((t) => this.loop(t));

      await this.initMedia();
      const ready = await this.waitForSocketOpen();
      if (!ready) {
        this.callbacks.onError?.('Could not connect to matchmaking server. Please refresh.');
        return;
      }

      if (this.phase === 'matching') {
        if (!this.hasRequiredMedia()) {
          this.queuedAfterMedia = false;
          this.el.matchingStatusText.textContent = 'Camera & Mic are mandatory to play face-to-face. Tap Camera & Mic ON below to start matching!';
          this.setMediaPermissionNote('Allow both Camera and Microphone to join the live video shout battle.');
        } else {
          this.queuedAfterMedia = true;
          this.sendWs({ type: 'join_queue', tier: this.tier.amount });
        }
      }
    }

    hasRequiredMedia() {
      return Boolean(this.hasLiveCam && this.camEnabled && this.hasLiveMic && this.micEnabled);
    }

    tryAutoJoinQueueAfterMedia() {
      if (this.phase === 'matching' && !this.queuedAfterMedia && this.hasRequiredMedia()) {
        this.queuedAfterMedia = true;
        this.setMediaPermissionNote('');
        this.el.matchingStatusText.textContent = 'Camera & Mic ready! Searching for a same-tier challenger...';
        this.sendWs({ type: 'join_queue', tier: this.tier.amount });
      }
    }

    requestAiOpponent() {
      if (this.phase !== 'matching') return;
      if (!this.hasRequiredMedia()) {
        this.setMediaPermissionNote('Turn BOTH Camera and Mic ON first before starting a match!');
        return;
      }
      this.el.matchingStatusText.textContent = 'Starting server-arbitrated AI practice match...';
      this.sendWs({ type: 'play_bot', tier: this.tier.amount });
    }

    syncPostCallControls() {
      const resultHidden = Boolean(this.el.overlayResult?.hidden);
      if (this.el.btnContinueTalk) {
        this.el.btnContinueTalk.hidden = !(this.inPostMatchCall && this.phase === 'result');
      }
      if (this.el.btnEndCall) {
        this.el.btnEndCall.hidden = !this.inPostMatchCall;
      }
      if (this.el.btnShowResult) {
        this.el.btnShowResult.hidden = !(this.inPostMatchCall && this.phase === 'result' && resultHidden);
      }
    }

    continueTalking() {
      if (!this.inPostMatchCall) return;
      this.setOverlay('none');
      this.syncRemoteAudioMute();
      this.el.battleStatus.textContent = 'Post-Match Call Live · End call manually anytime';
      this.el.battleTimer.textContent = 'LIVE';
      this.syncPostCallControls();
    }

    showResultAgain() {
      if (this.phase !== 'result') return;
      this.setOverlay('result');
      this.syncPostCallControls();
    }

    endCallManually() {
      if (this.inPostMatchCall) {
        this.sendWs({ type: 'end_call' });
      }
      this.inPostMatchCall = false;
      this.closePeerConnection();
      this.el.battleStatus.textContent = 'Call Ended';
      this.syncPostCallControls();
      if (this.phase === 'result') {
        this.setOverlay('result');
      }
    }

    cancelOrLeave() {
      if (this.inPostMatchCall) {
        this.sendWs({ type: 'end_call' });
      }
      if (this.phase === 'matching') {
        this.sendWs({ type: 'cancel_queue' });
      } else if (this.phase === 'countdown' || this.phase === 'shouting') {
        this.sendWs({ type: 'leave_match' });
      }
      this.cleanupMatchResources();
    }

    async initMedia() {
      this.hasLiveCam = false;
      this.hasLiveMic = false;
      this.camEnabled = true;
      this.micEnabled = true;

      if (!navigator.mediaDevices?.getUserMedia) {
        this.applyMediaFallbackUI('Browser media unavailable — use Shout Boost');
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
        if (this.phase === 'idle') {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        this.attachStream(stream);
      } catch {
        try {
          const audioOnly = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
          if (this.phase === 'idle') {
            audioOnly.getTracks().forEach((t) => t.stop());
            return;
          }
          this.attachStream(audioOnly);
        } catch {
          this.applyMediaFallbackUI('Mic/Cam off — Hold Space or Shout Boost!');
        }
      }
    }

    setMediaPermissionNote(text) {
      if (!this.el.mediaPermissionNote) return;
      if (text) {
        this.el.mediaPermissionNote.textContent = text;
        this.el.mediaPermissionNote.hidden = false;
      } else {
        this.el.mediaPermissionNote.textContent = '';
        this.el.mediaPermissionNote.hidden = true;
      }
    }

    setupAudioAnalyser(stream) {
      try {
        if (this.audioContext) {
          this.audioContext.close().catch(() => {});
          this.audioContext = null;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        this.audioContext = new AudioCtx();
        if (this.audioContext.state === 'suspended') {
          this.audioContext.resume().catch(() => {});
        }
        const source = this.audioContext.createMediaStreamSource(stream);
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 2048;
        this.analyser.smoothingTimeConstant = 0.22;
        source.connect(this.analyser);
        this.timeData = new Float32Array(this.analyser.fftSize);
        this.freqData = new Float32Array(this.analyser.frequencyBinCount);
      } catch {
        this.hasLiveMic = false;
      }
    }

    async syncTrackToPeerConnection(track) {
      if (!this.peerConnection || !track || !this.mediaStream) return;
      try {
        const sender = this.peerConnection.getSenders().find((s) => s.track && s.track.kind === track.kind);
        if (sender) {
          await sender.replaceTrack(track);
        } else {
          this.peerConnection.addTrack(track, this.mediaStream);
          if (this.peerConnection.signalingState === 'stable') {
            const offer = await this.peerConnection.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
            await this.peerConnection.setLocalDescription(offer);
            this.sendWs({ type: 'webrtc_offer', payload: this.serializeDescription(offer) });
          }
        }
      } catch {
        // ignore renegotiation error
      }
    }

    attachStream(stream) {
      this.mediaStream = stream;
      this.hasLiveCam = stream.getVideoTracks().length > 0;
      this.hasLiveMic = stream.getAudioTracks().length > 0;

      if (this.hasLiveCam) {
        this.el.localVideo.srcObject = stream;
        this.el.localVideo.hidden = false;
        this.el.localFallback.hidden = true;
        this.el.localVideo.play?.().catch(() => {});
      } else {
        this.el.localVideo.hidden = true;
        this.el.localFallback.hidden = false;
        this.el.localFallbackNote.textContent = 'Audio-only mode';
      }

      if (this.hasLiveMic) {
        this.setupAudioAnalyser(stream);
      }

      if (this.peerConnection) {
        stream.getTracks().forEach((track) => {
          this.syncTrackToPeerConnection(track);
        });
      }

      this.setMediaPermissionNote('');
      this.syncMediaControlButtons();
    }

    applyMediaFallbackUI(note) {
      this.el.localVideo.hidden = true;
      this.el.localFallback.hidden = false;
      this.el.localFallbackNote.textContent = note;
      this.syncMediaControlButtons();
    }

    syncMediaControlButtons() {
      const camActive = this.hasLiveCam && this.camEnabled;
      const micActive = this.hasLiveMic && this.micEnabled;

      this.el.btnToggleCam.classList.toggle('is-on', camActive);
      this.el.btnToggleCam.classList.toggle('is-off', !camActive);
      this.el.btnToggleCam.setAttribute('aria-pressed', String(camActive));
      if (this.el.camStatePill) this.el.camStatePill.textContent = camActive ? 'ON' : 'OFF';

      this.el.btnToggleMic.classList.toggle('is-on', micActive);
      this.el.btnToggleMic.classList.toggle('is-off', !micActive);
      this.el.btnToggleMic.setAttribute('aria-pressed', String(micActive));
      if (this.el.micStatePill) this.el.micStatePill.textContent = micActive ? 'ON' : 'OFF';
      if (this.el.btnDemoShout) this.el.btnDemoShout.hidden = micActive;

      if (micActive) {
        this.el.localMicStatus.textContent = 'MIC LIVE';
        this.el.localMicStatus.style.color = '#38e8b0';
        this.setAntiCheatBadge('verified', 'Single Voice Shield · 100%');
      } else {
        this.el.localMicStatus.textContent = 'DEMO BOOST READY';
        this.el.localMicStatus.style.color = '#ffd452';
        this.setAntiCheatBadge('verified', 'Demo Mode · Attach Mic for Shield');
      }
    }

    async toggleCamera() {
      if (!this.hasLiveCam) {
        if (!navigator.mediaDevices?.getUserMedia) {
          this.setMediaPermissionNote('Camera is unavailable in this browser.');
          this.syncMediaControlButtons();
          return;
        }
        // Optimistic UI: show connecting ON state instantly while permission prompt resolves
        this.el.btnToggleCam.classList.add('is-on');
        this.el.btnToggleCam.classList.remove('is-off');
        this.el.btnToggleCam.setAttribute('aria-pressed', 'true');
        if (this.el.camStatePill) this.el.camStatePill.textContent = '...';
        try {
          const camStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
            audio: false,
          });
          const videoTrack = camStream.getVideoTracks()[0];
          if (!videoTrack) throw new Error('No video track');
          if (!this.mediaStream) this.mediaStream = new MediaStream();
          this.mediaStream.addTrack(videoTrack);
          this.hasLiveCam = true;
          this.camEnabled = true;
          this.el.localVideo.srcObject = this.mediaStream;
          this.el.localVideo.hidden = false;
          this.el.localFallback.hidden = true;
          this.el.localVideo.play?.().catch(() => {});
          this.syncTrackToPeerConnection(videoTrack);
          this.setMediaPermissionNote('');
          this.syncMediaControlButtons();
          this.tryAutoJoinQueueAfterMedia();
        } catch {
          this.setMediaPermissionNote('Camera permission blocked or no camera found. Click the site settings icon in your address bar to Allow Camera, then tap Camera again.');
          this.syncMediaControlButtons();
        }
        return;
      }

      if (this.camEnabled && (this.phase === 'countdown' || this.phase === 'shouting')) {
        this.setMediaPermissionNote('Camera and Mic must stay ON during a live match!');
        return;
      }

      this.camEnabled = !this.camEnabled;
      this.mediaStream.getVideoTracks().forEach((t) => { t.enabled = this.camEnabled; });
      this.el.localVideo.hidden = !this.camEnabled;
      this.el.localFallback.hidden = this.camEnabled;
      this.el.localFallbackNote.textContent = this.camEnabled ? '' : 'Camera paused';
      this.setMediaPermissionNote('');
      this.syncMediaControlButtons();
      this.tryAutoJoinQueueAfterMedia();
    }

    async toggleMic() {
      if (!this.hasLiveMic) {
        if (!navigator.mediaDevices?.getUserMedia) {
          this.setMediaPermissionNote('Microphone is unavailable in this browser.');
          this.syncMediaControlButtons();
          return;
        }
        // Optimistic UI: show connecting ON state instantly while permission prompt resolves
        this.el.btnToggleMic.classList.add('is-on');
        this.el.btnToggleMic.classList.remove('is-off');
        this.el.btnToggleMic.setAttribute('aria-pressed', 'true');
        if (this.el.micStatePill) this.el.micStatePill.textContent = '...';
        try {
          const micStream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          });
          const audioTrack = micStream.getAudioTracks()[0];
          if (!audioTrack) throw new Error('No audio track');
          if (!this.mediaStream) this.mediaStream = new MediaStream();
          this.mediaStream.addTrack(audioTrack);
          this.hasLiveMic = true;
          this.micEnabled = true;
          this.setupAudioAnalyser(this.mediaStream);
          this.syncTrackToPeerConnection(audioTrack);
          this.setMediaPermissionNote('');
          this.syncMediaControlButtons();
          this.tryAutoJoinQueueAfterMedia();
        } catch {
          this.setMediaPermissionNote('Microphone permission blocked or no mic found. Click the site settings icon in your address bar to Allow Microphone, then tap Mic again.');
          this.syncMediaControlButtons();
        }
        return;
      }

      if (this.micEnabled && (this.phase === 'countdown' || this.phase === 'shouting')) {
        this.setMediaPermissionNote('Camera and Mic must stay ON during a live match!');
        return;
      }

      this.micEnabled = !this.micEnabled;
      this.mediaStream.getAudioTracks().forEach((t) => { t.enabled = this.micEnabled; });
      if (this.micEnabled && this.audioContext?.state === 'suspended') {
        this.audioContext.resume().catch(() => {});
      }
      this.setMediaPermissionNote('');
      this.syncMediaControlButtons();
      this.tryAutoJoinQueueAfterMedia();
    }

    /* ---------- WebRTC Face-to-Face Video Call ---------- */
    playRemoteVideo() {
      const vid = this.el.remoteVideo;
      if (!vid || typeof vid.play !== 'function') return;
      const p = vid.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Autoplay fallback: if browser blocks unmuted playback before tap,
          // mute audio temporarily so the opponent's live video ALWAYS renders.
          if (!vid.muted) {
            vid.muted = true;
            vid.play?.().catch(() => {});
          }
        });
      }
    }

    serializeDescription(desc) {
      return desc ? { type: desc.type, sdp: desc.sdp } : null;
    }

    createPeerConnection({ preservePendingIce = false } = {}) {
      const savedIce = preservePendingIce ? [...this.pendingIce] : [];
      const savedPostCall = this.inPostMatchCall;
      const savedInitiator = this.isInitiator;
      const savedState = this.remoteVideoState;
      this.closePeerConnection();
      this.pendingIce = savedIce;
      this.inPostMatchCall = savedPostCall;
      this.isInitiator = savedInitiator;
      this.remoteVideoState = savedState || 'connecting';

      const iceServers = window.DaobeeStore.getConfig().iceServers || [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' },
      ];
      const pc = new RTCPeerConnection({ iceServers });
      this.peerConnection = pc;

      if (this.mediaStream) {
        this.mediaStream.getTracks().forEach((track) => {
          pc.addTrack(track, this.mediaStream);
        });
      }

      pc.addEventListener('icecandidate', (event) => {
        if (event.candidate) {
          const payload = typeof event.candidate.toJSON === 'function' ? event.candidate.toJSON() : event.candidate;
          this.sendWs({ type: 'webrtc_ice', payload });
        }
      });

      pc.addEventListener('iceconnectionstatechange', () => {
        if (this.peerConnection !== pc) return;
        const st = pc.iceConnectionState;
        if (st === 'connected' || st === 'completed') {
          if (!this.hasRemoteVideoStream) this.remoteVideoState = 'audio-only';
        } else if (st === 'failed') {
          this.remoteVideoState = 'failed';
          if (this.isInitiator && !pc.__iceRestarted) {
            pc.__iceRestarted = true;
            this.makingOffer = true;
            pc.createOffer({ iceRestart: true, offerToReceiveAudio: true, offerToReceiveVideo: true })
              .then((offer) => pc.setLocalDescription(offer).then(() => offer))
              .then((offer) => this.sendWs({ type: 'webrtc_offer', payload: this.serializeDescription(offer) }))
              .catch(() => {})
              .finally(() => { this.makingOffer = false; });
          }
        }
      });

      pc.addEventListener('track', (event) => {
        let targetStream = event.streams && event.streams[0];
        if (!targetStream) {
          if (!this.remoteStream) this.remoteStream = new MediaStream();
          if (!this.remoteStream.getTracks().some((t) => t.id === event.track.id)) {
            this.remoteStream.addTrack(event.track);
          }
          targetStream = this.remoteStream;
        } else {
          this.remoteStream = targetStream;
        }

        if (this.el.remoteVideo) {
          if (this.el.remoteVideo.srcObject !== targetStream) {
            this.el.remoteVideo.srcObject = targetStream;
          }
          this.syncRemoteAudioMute();
          const hasVideo = event.track.kind === 'video' || targetStream.getVideoTracks().length > 0;
          if (hasVideo) {
            this.el.remoteVideo.hidden = false;
            this.el.remoteCanvas.hidden = true;
            this.hasRemoteVideoStream = true;
            this.remoteVideoState = 'connected';
          }
          this.playRemoteVideo();
        }

        if (event.track && typeof event.track.addEventListener === 'function') {
          event.track.addEventListener('unmute', () => {
            if (event.track.kind === 'video' && this.el.remoteVideo) {
              this.el.remoteVideo.hidden = false;
              this.el.remoteCanvas.hidden = true;
              this.hasRemoteVideoStream = true;
              this.remoteVideoState = 'connected';
            }
            this.playRemoteVideo();
          });
        }
      });

      return pc;
    }

    ensurePeerConnection() {
      const state = this.peerConnection?.connectionState;
      if (this.peerConnection && state !== 'closed' && state !== 'failed') {
        return this.peerConnection;
      }
      return this.createPeerConnection({ preservePendingIce: true });
    }

    async startWebRtcOffer() {
      if (typeof RTCPeerConnection === 'undefined') return;
      try {
        const pc = this.ensurePeerConnection();
        this.makingOffer = true;
        const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
        await pc.setLocalDescription(offer);
        this.sendWs({ type: 'webrtc_offer', payload: this.serializeDescription(offer) });
      } catch {
        // Fallback canvas remains visible if WebRTC fails
      } finally {
        this.makingOffer = false;
      }
    }

    async handleWebRtcOffer(offer) {
      if (typeof RTCPeerConnection === 'undefined') return;
      try {
        const pc = this.ensurePeerConnection();
        const polite = !this.isInitiator;
        const offerCollision = this.makingOffer || pc.signalingState !== 'stable';
        if (offerCollision) {
          if (!polite) return;
          await pc.setLocalDescription({ type: 'rollback' });
        }

        await pc.setRemoteDescription(offer);
        if (this.mediaStream) {
          const senders = pc.getSenders();
          this.mediaStream.getTracks().forEach((track) => {
            if (!senders.some((s) => s.track && s.track.id === track.id)) {
              pc.addTrack(track, this.mediaStream);
            }
          });
        }
        await this.flushPendingIce(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendWs({ type: 'webrtc_answer', payload: this.serializeDescription(answer) });
      } catch {
        // ignore
      }
    }

    async handleWebRtcAnswer(answer) {
      if (!this.peerConnection) return;
      try {
        await this.peerConnection.setRemoteDescription(answer);
        await this.flushPendingIce(this.peerConnection);
      } catch {
        // ignore
      }
    }

    async handleWebRtcIce(candidate) {
      if (!candidate) return;
      if (this.peerConnection?.remoteDescription) {
        try {
          await this.peerConnection.addIceCandidate(candidate);
        } catch {
          // ignore
        }
      } else {
        this.pendingIce.push(candidate);
      }
    }

    async flushPendingIce(pc) {
      while (this.pendingIce.length > 0) {
        const cand = this.pendingIce.shift();
        try {
          await pc.addIceCandidate(cand);
        } catch {
          // ignore
        }
      }
    }

    closePeerConnection() {
      this.pendingIce = [];
      this.remoteStream = null;
      this.hasRemoteVideoStream = false;
      this.inPostMatchCall = false;
      this.makingOffer = false;
      this.remoteVideoState = '';
      if (this.peerConnection) {
        try {
          this.peerConnection.close();
        } catch {
          // ignore
        }
        this.peerConnection = null;
      }
      if (this.el.remoteVideo) {
        this.el.remoteVideo.srcObject = null;
        this.el.remoteVideo.hidden = true;
      }
      if (this.el.remoteCanvas) {
        this.el.remoteCanvas.hidden = false;
      }
    }

    /* ---------- WebSocket Server Message Router ---------- */
    handleServerMessage(msg) {
      switch (msg.type) {
        case 'room_counts':
          this.callbacks.onRoomCounts?.(msg.counts, msg.onlineNames, msg.totalOnline);
          break;

        case 'wallet_updated':
          this.callbacks.onWalletUpdated?.(msg);
          break;

        case 'queue_joined':
          this.el.matchingStatusText.textContent = `In ₹${msg.tier.amount} queue (${msg.queueSize} waiting). Tap "Match AI Challenger" anytime to practice solo.`;
          break;

        case 'error':
          if (msg.profile) this.callbacks.onProfileUpdate?.(msg.profile);
          if (msg.code === 'insufficient_balance' || msg.code === 'free_limit_reached') {
            this.cleanupMatchResources();
            this.callbacks.onInsufficientBalance?.(msg.message);
          } else {
            this.callbacks.onError?.(msg.message);
          }
          break;

        case 'match_found':
          if (msg.profile) this.callbacks.onProfileUpdate?.(msg.profile);
          this.phase = 'countdown';
          this.tier = msg.tier || this.tier;
          this.opponent = msg.opponent || this.opponent;
          this.isInitiator = Boolean(msg.initiator);
          this.remoteVideoState = msg.isBot ? '' : 'connecting';
          this.el.remoteName.textContent = `${this.opponent.name} (Lv. ${this.opponent.level || 1})`;
          this.el.battleStatus.textContent = msg.isBot ? 'Matched with AI Practice Bot' : 'Live 1v1 Video Call Connected';
          this.el.countdownMatchLabel.textContent = `Matched with ${this.opponent.name} · ₹${this.tier.amount} Room`;
          this.syncRemoteAudioMute();
          this.playCue(523.25, 0.14, 'triangle', 0.08, 659.25);
          this.setOverlay('countdown');

          if (!msg.isBot && msg.initiator) {
            this.startWebRtcOffer();
          }
          break;

        case 'countdown_tick':
          this.el.countdownNumber.textContent = String(msg.value);
          if (msg.value === 'SHOUT!') {
            this.playCue(784, 0.25, 'triangle', 0.09, 987.77);
          } else {
            this.playCue(440, 0.11, 'sine', 0.07);
          }
          break;

        case 'shout_start':
          this.phase = 'shouting';
          this.antiCheat.reset();
          if (this.audioContext?.state === 'suspended') {
            this.audioContext.resume().catch(() => {});
          }
          this.localPeakDb = 0;
          this.remotePeakDb = 0;
          this.windowMaxDb = 30;
          this.lastTelemetrySentAt = 0;
          this.remainingTime = Number(msg.durationSec) || this.tier.duration;
          this.setOverlay('none');
          this.syncRemoteAudioMute();
          this.el.battleStatus.textContent = 'SHOUT NOW! (1 VOICE · Opponent audio muted for clean score)';
          break;

        case 'timer_tick':
          this.remainingTime = Math.max(0, Number(msg.remainingMs || 0) / 1000);
          this.el.battleTimer.textContent = `${this.remainingTime.toFixed(1)}s`;
          break;

        case 'opponent_meter':
          this.remoteCurrentDb = Number(msg.currentDb) || 30;
          this.remotePeakDb = Number(msg.peakDb) || this.remotePeakDb;
          break;

        case 'server_integrity':
          if (typeof msg.peakDb === 'number') {
            this.localPeakDb = msg.peakDb;
          }
          if (msg.warning) {
            this.setAntiCheatBadge('warning', `⚠ ${msg.reasonText}`);
          } else if (this.hasLiveMic && this.micEnabled) {
            this.setAntiCheatBadge('verified', `Single Voice Verified · ${msg.integrityScore}%`);
          }
          break;

        case 'webrtc_offer':
          this.handleWebRtcOffer(msg.payload);
          break;

        case 'webrtc_answer':
          this.handleWebRtcAnswer(msg.payload);
          break;

        case 'webrtc_ice':
          this.handleWebRtcIce(msg.payload);
          break;

        case 'match_cancelled':
          if (msg.profile) this.callbacks.onProfileUpdate?.(msg.profile);
          this.cleanupMatchResources();
          this.callbacks.onMatchCancelled?.(msg.message);
          break;

        case 'match_result':
          this.phase = 'result';
          this.setDemoShout(false);
          if (msg.callActive) {
            this.inPostMatchCall = true;
          } else {
            this.inPostMatchCall = false;
            this.closePeerConnection();
          }
          this.syncRemoteAudioMute();
          if (msg.profile) this.callbacks.onProfileUpdate?.(msg.profile);

          if (msg.cheated) {
            this.setAntiCheatBadge('cheat', `DISQUALIFIED: ${msg.cheatReason}`);
            this.playCue(311, 0.24, 'sawtooth', 0.06, 175);
          } else if (msg.outcome === 'win') {
            this.playCue(523.25, 0.16, 'triangle', 0.09, 783.99);
            window.setTimeout(() => this.playCue(783.99, 0.25, 'triangle', 0.09, 1046.5), 140);
          } else if (msg.outcome === 'loss') {
            this.playCue(311, 0.24, 'sawtooth', 0.06, 175);
          } else {
            this.playCue(440, 0.2, 'sine', 0.07);
          }

          this.el.battleStatus.textContent = msg.cheated
            ? 'Disqualified · Cheat Detected'
            : (msg.callActive ? 'Result Ready · Live Call Still Open' : 'Verdict Settled by Server');
          this.renderResultOverlay(msg);
          this.setOverlay('result');
          this.syncPostCallControls();
          break;

        case 'call_ended':
          this.inPostMatchCall = false;
          this.closePeerConnection();
          this.el.battleStatus.textContent = msg.message || 'Opponent ended the call';
          this.syncPostCallControls();
          if (this.phase === 'result') {
            this.setOverlay('result');
          }
          break;

        default:
          break;
      }
    }

    setOverlay(mode) {
      this.el.overlayMatching.hidden = mode !== 'matching';
      this.el.overlayCountdown.hidden = mode !== 'countdown';
      this.el.overlayResult.hidden = mode !== 'result';
    }

    resizeCanvases() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      const waveRect = this.el.localWaveCanvas.getBoundingClientRect();
      if (waveRect.width > 0 && waveRect.height > 0) {
        this.waveWidth = waveRect.width;
        this.waveHeight = waveRect.height;
        this.el.localWaveCanvas.width = Math.round(waveRect.width * dpr);
        this.el.localWaveCanvas.height = Math.round(waveRect.height * dpr);
        this.localWaveCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }

      const remoteRect = this.el.remoteCanvas.getBoundingClientRect();
      if (remoteRect.width > 0 && remoteRect.height > 0) {
        this.remoteWidth = remoteRect.width;
        this.remoteHeight = remoteRect.height;
        this.el.remoteCanvas.width = Math.round(remoteRect.width * dpr);
        this.el.remoteCanvas.height = Math.round(remoteRect.height * dpr);
        this.remoteCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }

    sampleAndStreamLocal(dt, nowMs) {
      let micDb = 30;
      const liveMicReady = Boolean(this.hasLiveMic && this.micEnabled && this.analyser && this.timeData && this.freqData);

      if (liveMicReady) {
        this.analyser.getFloatTimeDomainData(this.timeData);
        this.analyser.getFloatFrequencyData(this.freqData);

        let sumSquares = 0;
        for (let i = 0; i < this.timeData.length; i += 1) {
          const sample = this.timeData[i];
          sumSquares += sample * sample;
        }
        const rms = Math.sqrt(sumSquares / this.timeData.length);
        const dbfs = 20 * Math.log10(Math.max(rms, 0.0005));

        if (this.phase === 'countdown' && this.noiseFloorSamples.length < 40) {
          this.noiseFloorSamples.push(dbfs);
          const sorted = [...this.noiseFloorSamples].sort((a, b) => a - b);
          const median = sorted[Math.floor(sorted.length / 2)];
          this.noiseFloorDbfs = clamp(median, -68, -40);
        }

        // Vocal-band weighting (100-3400 Hz) + sub-bass suppression so rumble/blowing/hiss don't inflate dB
        const sr = this.audioContext?.sampleRate || 48000;
        const binHz = sr / (this.freqData.length * 2);
        const subMax = Math.min(this.freqData.length - 1, Math.floor(95 / binHz));
        const vMin = Math.max(1, Math.floor(100 / binHz));
        const vMax = Math.min(this.freqData.length - 1, Math.floor(3400 / binHz));
        const hMax = Math.min(this.freqData.length - 1, Math.floor(8000 / binHz));
        let subE = 0;
        let vEnergy = 0;
        let tEnergy = 0;
        for (let b = 1; b <= hMax; b += 1) {
          const e = Math.pow(10, clamp(this.freqData[b], -120, 0) / 10);
          tEnergy += e;
          if (b <= subMax) subE += e;
          if (b >= vMin && b <= vMax) vEnergy += e;
        }
        const vRatio = tEnergy > 1e-12 ? clamp(vEnergy / tEnergy, 0, 1) : 1;
        const subRatio = (subE + vEnergy) > 1e-12 ? subE / (subE + vEnergy) : 0;
        const gatedDbfs = dbfs < this.noiseFloorDbfs + 5 ? this.noiseFloorDbfs : dbfs;
        const weightedRaw = 100 + gatedDbfs * 1.15;
        const weightFactor = 0.65 + 0.35 * vRatio;
        const blowFactor = subRatio > 0.55 ? 0.25 : 1;
        micDb = dbfs < this.noiseFloorDbfs + 5
          ? 30
          : clamp(30 + (weightedRaw - 30) * weightFactor * blowFactor, 30, 116);
      }

      if (this.demoShoutActive) {
        this.demoShoutLevel = Math.min(1, this.demoShoutLevel + dt * 4.5);
      } else {
        this.demoShoutLevel = Math.max(0, this.demoShoutLevel - dt * 5.0);
      }

      const boostDb = this.demoShoutLevel > 0
        ? 45 + this.demoShoutLevel * (54 + Math.sin(this.elapsed * 19) * 5 + Math.random() * 6)
        : 30;

      const rawTarget = Math.max(micDb, boostDb);
      this.localCurrentDb += (rawTarget - this.localCurrentDb) * Math.min(1, dt * 16);

      if (this.phase === 'shouting' && rawTarget > this.windowMaxDb) {
        this.windowMaxDb = rawTarget;
      }

      if (this.phase === 'shouting' && nowMs - this.lastTelemetrySentAt >= 90) {
        this.lastTelemetrySentAt = nowMs;

        let metrics = {
          clipRatio: 0,
          subBassRatio: 0,
          vocalBandRatio: 1,
          lowVocalRatio: 0.5,
          spectralFlatness: 0.2,
          dominantHz: 250,
          spikeSharpness: 0,
          clarity: 0,
          harmonicCount: 0,
          competingPeaks: 0,
        };

        const reportedDb = Math.max(this.localCurrentDb, this.windowMaxDb);
        this.windowMaxDb = this.localCurrentDb;

        if (liveMicReady) {
          const check = this.antiCheat.analyzeFrame(
            this.timeData,
            this.freqData,
            this.audioContext.sampleRate,
            reportedDb,
            0.09,
          );
          if (check.metrics) metrics = check.metrics;
        }

        this.sendWs({
          type: 'audio_telemetry',
          currentDb: Number(reportedDb.toFixed(1)),
          hasLiveMic: liveMicReady,
          ...metrics,
        });
      }
    }

    loop(now) {
      if (this.phase === 'idle') return;
      const dt = Math.min((now - this.lastFrameTime) / 1000, 0.05);
      this.lastFrameTime = now;
      this.elapsed += dt;

      this.sampleAndStreamLocal(dt, now);
      this.updateMeterUI();
      this.renderLocalWave();
      if (!this.hasRemoteVideoStream) {
        this.renderRemoteCanvas();
      }

      this.rafId = window.requestAnimationFrame((t) => this.loop(t));
    }

    updateMeterUI() {
      const localPct = clamp(((this.localCurrentDb - 30) / 85) * 100, 0, 100);
      const remotePct = clamp(((this.remoteCurrentDb - 30) / 85) * 100, 0, 100);

      this.el.localCurrentDb.textContent = `${this.localCurrentDb.toFixed(1)} dB`;
      this.el.localPeakDb.textContent = `${this.localPeakDb.toFixed(1)} dB`;
      this.el.localMeterFill.style.width = `${localPct.toFixed(1)}%`;

      this.el.remoteCurrentDb.textContent = `${this.remoteCurrentDb.toFixed(1)} dB`;
      this.el.remotePeakDb.textContent = `${this.remotePeakDb.toFixed(1)} dB`;
      this.el.remoteMeterFill.style.width = `${remotePct.toFixed(1)}%`;

      this.el.bannerLocalPeak.textContent = `${this.localPeakDb.toFixed(1)} dB`;
      this.el.bannerRemotePeak.textContent = `${this.remotePeakDb.toFixed(1)} dB`;

      const totalPeak = this.localPeakDb + this.remotePeakDb;
      const tugPct = totalPeak > 1 ? clamp((this.localPeakDb / totalPeak) * 100, 12, 88) : 50;
      this.el.tugLocalFill.style.width = `${tugPct.toFixed(1)}%`;

      const localLeading = this.phase === 'shouting' && this.localPeakDb > this.remotePeakDb + 0.5;
      const remoteLeading = this.phase === 'shouting' && this.remotePeakDb > this.localPeakDb + 0.5;
      this.el.tileLocal.classList.toggle('is-leading', localLeading);
      this.el.tileRemote.classList.toggle('is-leading', remoteLeading);
    }

    renderLocalWave() {
      const ctx = this.localWaveCtx;
      const w = this.waveWidth || 300;
      const h = this.waveHeight || 36;
      ctx.clearRect(0, 0, w, h);

      const bars = 28;
      const gap = 3;
      const barW = Math.max(2, (w - gap * (bars - 1)) / bars);
      const liveMicReady = Boolean(this.hasLiveMic && this.micEnabled && this.freqData && this.audioContext);

      if (liveMicReady) {
        const binHz = this.audioContext.sampleRate / (this.freqData.length * 2);
        const startBin = Math.max(1, Math.floor(100 / binHz));
        const endBin = Math.min(this.freqData.length - 1, Math.floor(3400 / binHz));
        const span = Math.max(1, endBin - startBin);
        for (let i = 0; i < bars; i += 1) {
          const b0 = startBin + Math.floor((i / bars) * span);
          const b1 = Math.max(b0 + 1, startBin + Math.floor(((i + 1) / bars) * span));
          let maxBinDb = -100;
          for (let b = b0; b < b1 && b < this.freqData.length; b += 1) {
            const v = clamp(this.freqData[b], -100, 0);
            if (v > maxBinDb) maxBinDb = v;
          }
          const barEnergy = clamp((maxBinDb + 88) / 68, 0.05, 1);
          const barH = Math.max(4, h * barEnergy);
          const x = i * (barW + gap);
          const y = (h - barH) * 0.5;
          ctx.fillStyle = barEnergy > 0.72 ? '#ff6b72' : barEnergy > 0.42 ? '#ffd452' : '#38e8b0';
          ctx.beginPath();
          ctx.roundRect(x, y, barW, barH, 2);
          ctx.fill();
        }
        return;
      }

      const energy = clamp((this.localCurrentDb - 30) / 80, 0.06, 1);
      for (let i = 0; i < bars; i += 1) {
        const wave = Math.abs(Math.sin(this.elapsed * 12 + i * 0.55));
        const barH = Math.max(4, h * energy * (0.3 + 0.7 * wave));
        const x = i * (barW + gap);
        const y = (h - barH) * 0.5;

        ctx.fillStyle = energy > 0.72 ? '#ff6b72' : energy > 0.42 ? '#ffd452' : '#38e8b0';
        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, 2);
        ctx.fill();
      }
    }

    renderRemoteCanvas() {
      const ctx = this.remoteCtx;
      const w = this.remoteWidth || 480;
      const h = this.remoteHeight || 360;
      ctx.clearRect(0, 0, w, h);

      const hue = this.opponent.hue || 195;
      const bg = ctx.createRadialGradient(w * 0.5, h * 0.42, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.7);
      bg.addColorStop(0, `hsla(${hue}, 55%, 24%, 1)`);
      bg.addColorStop(1, '#090d18');
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      if (this.phase === 'matching') {
        ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.font = '600 15px "Space Grotesk", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(`Waiting for ₹${this.tier.amount} challenger...`, w * 0.5, h * 0.5);
        return;
      }

      const cx = w * 0.5;
      const cy = h * 0.44;
      const energy = clamp((this.remoteCurrentDb - 32) / 76, 0, 1);
      const bob = this.reducedMotion() ? 0 : Math.sin(this.elapsed * 4.5) * 4;

      if (!this.reducedMotion() && energy > 0.15) {
        for (let r = 0; r < 2; r += 1) {
          const radius = 58 + r * 24 + energy * 34;
          ctx.beginPath();
          ctx.arc(cx, cy + bob, radius, 0, Math.PI * 2);
          ctx.strokeStyle = `hsla(${hue}, 85%, 65%, ${0.28 * energy})`;
          ctx.lineWidth = 2.5;
          ctx.stroke();
        }
      }

      ctx.fillStyle = `hsla(${hue}, 40%, 16%, 0.95)`;
      ctx.beginPath();
      ctx.ellipse(cx, cy + 88 + bob * 0.5, 86, 54, 0, Math.PI, Math.PI * 2);
      ctx.fill();

      ctx.beginPath();
      ctx.arc(cx, cy + bob, 48, 0, Math.PI * 2);
      ctx.fillStyle = `hsla(${hue}, 55%, 30%, 1)`;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = energy > 0.55 ? '#ffd452' : `hsla(${hue}, 80%, 66%, 0.85)`;
      ctx.stroke();

      ctx.fillStyle = '#0b0e17';
      const mouthOpen = 4 + energy * 18;
      ctx.beginPath();
      ctx.ellipse(cx, cy + 14 + bob, 13 + energy * 6, mouthOpen, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.arc(cx - 15, cy - 8 + bob, 4.5, 0, Math.PI * 2);
      ctx.arc(cx + 15, cy - 8 + bob, 4.5, 0, Math.PI * 2);
      ctx.fill();

      if (!this.opponent?.isBot && this.remoteVideoState) {
        const labels = {
          connecting: 'Connecting live video...',
          'audio-only': 'Connected · Opponent camera is OFF',
          failed: 'Direct video blocked by network — TURN relay needed',
        };
        const statusText = labels[this.remoteVideoState];
        if (statusText) {
          ctx.fillStyle = this.remoteVideoState === 'failed' ? '#ffd452' : 'rgba(226, 232, 240, 0.85)';
          ctx.font = '600 12px "Space Grotesk", sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(statusText, cx, h - 68);
        }
      }
    }

    renderResultOverlay(summary) {
      const margin = Math.abs(summary.localPeak - summary.remotePeak).toFixed(1);
      const balance = summary.profile?.balance ?? 0;
      const isFree = summary.tier.amount === 0;
      const freeLeft = summary.profile?.freeGamesRemaining ?? 0;

      if (summary.cheated) {
        this.el.resultBadge.textContent = 'Server Anti-Cheat Disqualification';
        this.el.resultTitle.textContent = 'Cheating Detected!';
        this.el.resultSubtitle.textContent = summary.cheatReason || 'Only 1 genuine player voice is allowed.';
        this.el.resultPayoutBox.textContent = isFree
          ? `Disqualified · Free Games Left Today: ${freeLeft}/6`
          : `Disqualified · Payout: ₹0 · Wallet: ₹${balance}`;
      } else if (isFree) {
        if (summary.outcome === 'win') {
          this.el.resultBadge.textContent = 'Free Practice Win!';
          this.el.resultTitle.textContent = 'You Shouted Loudest!';
          this.el.resultSubtitle.textContent = `You beat ${summary.opponentName} by ${margin} dB in Free Play.`;
        } else if (summary.outcome === 'loss') {
          this.el.resultBadge.textContent = 'Free Practice Result';
          this.el.resultTitle.textContent = `${summary.opponentName} Was Louder`;
          this.el.resultSubtitle.textContent = `${summary.opponentName} edged ahead by ${margin} dB. Try another free game!`;
        } else {
          this.el.resultBadge.textContent = 'Photo Finish';
          this.el.resultTitle.textContent = "It's a Decibel Tie!";
          this.el.resultSubtitle.textContent = `Both players hit ${summary.localPeak.toFixed(1)} dB.`;
        }
        this.el.resultPayoutBox.textContent = `Free Play · ${freeLeft} / 6 Free Games Left Today`;
      } else if (summary.opponentCheated) {
        this.el.resultBadge.textContent = 'Opponent Disqualified';
        this.el.resultTitle.textContent = 'You Win (2x Payout)!';
        this.el.resultSubtitle.textContent = `${summary.opponentName} failed the single-voice anti-cheat check.`;
        this.el.resultPayoutBox.textContent = `Won 2x (₹${summary.tier.prize}) · Wallet: ₹${balance}`;
      } else if (summary.opponentForfeited) {
        this.el.resultBadge.textContent = 'Opponent Left';
        this.el.resultTitle.textContent = 'You Win by Forfeit!';
        this.el.resultSubtitle.textContent = `${summary.opponentName} disconnected during the shout window.`;
        this.el.resultPayoutBox.textContent = `Won 2x (₹${summary.tier.prize}) · Wallet: ₹${balance}`;
      } else if (summary.outcome === 'win') {
        this.el.resultBadge.textContent = '2x Pot Winner!';
        this.el.resultTitle.textContent = 'You Shouted Loudest!';
        this.el.resultSubtitle.textContent = `You beat ${summary.opponentName} by ${margin} dB in the ₹${summary.tier.amount} (${summary.tier.duration}s) duel.`;
        this.el.resultPayoutBox.textContent = `Won 2x (₹${summary.tier.prize}) · Wallet: ₹${balance}`;
      } else if (summary.outcome === 'loss') {
        this.el.resultBadge.textContent = 'System Verdict';
        this.el.resultTitle.textContent = `${summary.opponentName} Was Louder`;
        this.el.resultSubtitle.textContent = `${summary.opponentName} edged ahead by ${margin} dB. Loser gets ₹0.`;
        this.el.resultPayoutBox.textContent = `Payout: ₹0 · Wallet: ₹${balance}`;
      } else {
        this.el.resultBadge.textContent = 'Photo Finish';
        this.el.resultTitle.textContent = "It's a Decibel Tie!";
        this.el.resultSubtitle.textContent = `Both players hit ${summary.localPeak.toFixed(1)} dB. Your ₹${summary.tier.amount} entry was refunded.`;
        this.el.resultPayoutBox.textContent = `Refunded ₹${summary.tier.amount} · Wallet: ₹${balance}`;
      }

      this.el.resultLocalPeak.textContent = `${summary.localPeak.toFixed(1)} dB`;
      this.el.resultLocalAvg.textContent = `Avg: ${summary.localAvg.toFixed(1)} dB`;
      this.el.resultRemoteWho.textContent = summary.opponentName;
      this.el.resultRemotePeak.textContent = `${summary.remotePeak.toFixed(1)} dB`;
      this.el.resultRemoteAvg.textContent = `Avg: ${summary.remoteAvg.toFixed(1)} dB`;
    }

    cleanupMatchResources() {
      if (this.inPostMatchCall) {
        this.sendWs({ type: 'end_call' });
      }
      this.inPostMatchCall = false;
      this.phase = 'idle';
      this.setDemoShout(false);
      this.setMediaPermissionNote('');
      this.closePeerConnection();
      this.syncPostCallControls();

      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }

      if (this.mediaStream) {
        this.mediaStream.getTracks().forEach((track) => track.stop());
        this.mediaStream = null;
      }

      if (this.el.localVideo) {
        this.el.localVideo.srcObject = null;
      }

      if (this.audioContext) {
        this.audioContext.close().catch(() => {});
        this.audioContext = null;
        this.analyser = null;
        this.timeData = null;
        this.freqData = null;
      }
    }

    cleanup() {
      this.cleanupMatchResources();
    }
  }

  window.DaobeeBattle = DaobeeBattle;
})();
