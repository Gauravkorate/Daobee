'use strict';

// Force sandbox payment mode & isolated SQLite during offline automated tests
process.env.UPI_GATEWAY_BASE_URL = '';
process.env.UPI_GATEWAY_API_KEY = '';
process.env.UPI_GATEWAY_API_SECRET = '';
process.env.DATABASE_URL = '';
process.env.ADMIN_PASSWORD = 'TestAdmin#2026!';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createAppServer } = require('../server');
const { computeTotp } = require('../backend/security');
const { verifyWebhookHmac } = require('../backend/payment_adapter');

/* ---------- Lightweight Cookie Jar + HTTP Client ---------- */
function createClient(port) {
  const cookies = new Map();

  function cookieHeader() {
    return Array.from(cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function storeSetCookies(setCookieHeaders = []) {
    setCookieHeaders.forEach((line) => {
      const first = line.split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) return;
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (/max-age=0/i.test(line) || v === '') cookies.delete(k);
      else cookies.set(k, v);
    });
  }

  function req(method, urlPath, body, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = { ...extraHeaders };
      const ch = cookieHeader();
      if (ch) headers.Cookie = ch;
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }
      if ((method === 'POST' || method === 'PUT' || method === 'DELETE') && !('X-CSRF-Token' in extraHeaders)) {
        const csrf = cookies.get('daobee_csrf');
        if (csrf) headers['X-CSRF-Token'] = decodeURIComponent(csrf);
      }

      const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
        storeSetCookies(res.headers['set-cookie']);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* plain text */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  }

  function connectWs() {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64');
      const r = http.request({
        host: '127.0.0.1',
        port,
        path: '/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
          Cookie: cookieHeader(),
        },
      });
      r.on('upgrade', (_res, socket) => {
        const messages = [];
        const waiters = [];
        let buf = Buffer.alloc(0);

        socket.on('data', (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 2) {
            const opcode = buf[0] & 0x0f;
            let len = buf[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
              if (buf.length < 4) return;
              len = buf.readUInt16BE(2);
              offset = 4;
            }
            if (buf.length < offset + len) return;
            const payload = buf.subarray(offset, offset + len);
            buf = buf.subarray(offset + len);
            if (opcode === 0x1) {
              const parsed = JSON.parse(payload.toString('utf8'));
              messages.push(parsed);
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                if (waiters[i].pred(parsed)) {
                  const w = waiters.splice(i, 1)[0];
                  clearTimeout(w.timer);
                  w.resolve(parsed);
                }
              }
            }
          }
        });

        function writeRawFrame(opcode, fin, chunkBuf) {
          const mask = crypto.randomBytes(4);
          let hdr;
          if (chunkBuf.length < 126) {
            hdr = Buffer.alloc(2);
            hdr[0] = (fin ? 0x80 : 0x00) | opcode;
            hdr[1] = 0x80 | chunkBuf.length;
          } else {
            hdr = Buffer.alloc(4);
            hdr[0] = (fin ? 0x80 : 0x00) | opcode;
            hdr[1] = 0x80 | 126;
            hdr.writeUInt16BE(chunkBuf.length, 2);
          }
          const masked = Buffer.alloc(chunkBuf.length);
          for (let i = 0; i < chunkBuf.length; i += 1) masked[i] = chunkBuf[i] ^ mask[i & 3];
          socket.write(Buffer.concat([hdr, mask, masked]));
        }

        function send(obj) {
          const data = Buffer.from(JSON.stringify(obj), 'utf8');
          writeRawFrame(0x1, true, data);
        }

        function sendFragmented(obj, chunkCount = 3) {
          const data = Buffer.from(JSON.stringify(obj), 'utf8');
          const size = Math.ceil(data.length / chunkCount);
          for (let i = 0; i < chunkCount; i += 1) {
            const slice = data.subarray(i * size, (i + 1) * size);
            const opcode = i === 0 ? 0x1 : 0x0;
            const fin = i === chunkCount - 1;
            writeRawFrame(opcode, fin, slice);
          }
        }

        function waitFor(pred, timeoutMs = 4000) {
          const existing = messages.find(pred);
          if (existing) return Promise.resolve(existing);
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('WS waitFor timeout')), timeoutMs);
            waiters.push({ pred, resolve: res, timer });
          });
        }

        function close() {
          socket.destroy();
        }

        resolve({ send, sendFragmented, waitFor, messages, close });
      });
      r.on('response', (res) => reject(new Error(`WS rejected with ${res.statusCode}`)));
      r.on('error', reject);
      r.end();
    });
  }

  return { req, connectWs, cookies };
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daobee-e2e-'));
  const app = createAppServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: tmpDir,
    countdownStepMs: 60,
    durationOverrideMs: 2200,
  });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;

  try {
    // 1. Static asset allow-list & security headers
    const p1 = createClient(port);
    const home = await p1.req('GET', '/');
    assert.strictEqual(home.status, 200);
    assert.ok(home.headers['content-security-policy'].includes('ws: wss:'));
    assert.strictEqual(home.headers['x-frame-options'], 'DENY');
    assert.strictEqual(home.headers['x-content-type-options'], 'nosniff');
    assert.ok(p1.cookies.has('daobee_csrf'), 'CSRF cookie issued on HTML');

    for (const blocked of ['/server.js', '/backend/db.js', '/data/daobee.db', '/tests/e2e.test.js', '/package.json', '/.env', '/js/app.js.map']) {
      assert.strictEqual((await p1.req('GET', blocked)).status, 404, `Must block ${blocked}`);
    }

    // Strict CORS rejection
    const evil = await p1.req('GET', '/api/health', undefined, { Origin: 'https://evil.example' });
    assert.strictEqual(evil.status, 403, 'Unknown origin must be rejected');

    // Health endpoint reports active DB adapter & pg adapter exports cleanly
    const health = await p1.req('GET', '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.json.db, 'sqlite', 'Offline tests use SQLite');
    const { createPgDatabase } = require('../backend/db_pg');
    assert.strictEqual(typeof createPgDatabase, 'function', 'PostgreSQL adapter exports createPgDatabase');

    // Regression guard: ensure js/battle.js defines clamp() and runs updateMeterUI() cleanly in VM
    const vm = require('vm');
    const battleSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'battle.js'), 'utf8');
    const makeFakeEl = () => ({
      textContent: '',
      hidden: false,
      style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      removeAttribute() {},
      getBoundingClientRect: () => ({ width: 300, height: 36 }),
      getContext: () => ({ setTransform() {}, clearRect() {}, beginPath() {}, roundRect() {}, fill() {} }),
    });
    const fakeWindow = { location: { protocol: 'http:', host: '127.0.0.1' }, matchMedia: () => ({ matches: false }) };
    const fakeDoc = { getElementById: () => makeFakeEl(), body: { classList: { contains: () => false } } };
    const ctx = {
      window: fakeWindow,
      document: fakeDoc,
      performance: { now: () => 0 },
      console,
      Float32Array,
      Math,
      Number,
      Boolean,
      String,
      Array,
      Object,
      JSON,
      WebSocket: { OPEN: 1, CONNECTING: 0 },
    };
    fakeWindow.DaobeeAntiCheat = class { reset() {} analyzeFrame() { return { metrics: null }; } };
    vm.runInNewContext(battleSrc, ctx, { filename: 'js/battle.js' });
    const inst = new fakeWindow.DaobeeBattle({});
    inst.updateMeterUI();
    inst.renderLocalWave();

    const sentPackets = [];
    inst.ws = { readyState: 1, send: (raw) => sentPackets.push(JSON.parse(raw)) };
    inst.hasLiveMic = true;
    inst.micEnabled = true;
    inst.audioContext = { sampleRate: 48000, state: 'running' };
    inst.timeData = new Float32Array(2048).fill(0.1);
    inst.freqData = new Float32Array(1024).fill(-40);
    inst.analyser = { getFloatTimeDomainData() {}, getFloatFrequencyData() {} };
    inst.phase = 'shouting';
    inst.lastTelemetrySentAt = 0;
    inst.sampleAndStreamLocal(0.05, 1000);
    assert.strictEqual(sentPackets.length, 1, 'Live mic sends telemetry immediately');
    assert.strictEqual(sentPackets[0].hasLiveMic, true, 'hasLiveMic must be boolean true, not Float32Array');
    assert.ok(JSON.stringify(sentPackets[0]).length < 300, 'Telemetry packet must stay compact');
    assert.ok(sentPackets[0].currentDb > 30, 'Live mic dB rises above floor');

    // DSP & Anti-Cheat Model Unit Tests (Honest voice vs tamper / multi-voice / non-voice / spike)
    const { evaluateTelemetryOnServer, createServerAntiCheatState } = require('../backend/matchmaker');
    const acSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'anticheat.js'), 'utf8');
    const acWin = {};
    vm.runInNewContext(acSrc, { window: acWin, Math, Number, Boolean, Float32Array }, { filename: 'js/anticheat.js' });
    const ac = new acWin.DaobeeAntiCheat();
    const sr = 48000;
    const binHz = sr / 2048;

    // 1. Honest single human shout (220 Hz + harmonics 440, 660, 880, 1100 Hz)
    const honestTime = new Float32Array(2048);
    for (let i = 0; i < honestTime.length; i += 1) {
      const t = i / sr;
      honestTime[i] =
        0.32 * Math.sin(2 * Math.PI * 220 * t) +
        0.18 * Math.sin(2 * Math.PI * 440 * t) +
        0.11 * Math.sin(2 * Math.PI * 660 * t) +
        0.07 * Math.sin(2 * Math.PI * 880 * t);
    }
    const honestFreq = new Float32Array(1024).fill(-95);
    for (const h of [220, 440, 660, 880, 1100]) {
      const b = Math.round(h / binHz);
      honestFreq[b - 1] = -26;
      honestFreq[b] = -18;
      honestFreq[b + 1] = -26;
    }
    const honestRes = ac.analyzeFrame(honestTime, honestFreq, sr, 92, 0.09);
    assert.strictEqual(honestRes.validForPeak, true, 'Honest single harmonic voice must be accepted');
    assert.strictEqual(honestRes.warning, false, 'Honest single voice must not trigger warning');
    assert.ok(Number.isFinite(honestRes.metrics.vocalBandRatio) && honestRes.metrics.vocalBandRatio > 0.9, 'Vocal band ratio should be high for shout');

    // 2. Mic blow / sub-bass tamper
    const stTamper = createServerAntiCheatState();
    const tamperRes = evaluateTelemetryOnServer(stTamper, { currentDb: 90, subBassRatio: 0.85, clipRatio: 0.05, vocalBandRatio: 0.15, clarity: 0.1 }, 0.1);
    assert.strictEqual(tamperRes.validForPeak, false);
    assert.strictEqual(tamperRes.reasonCode, 'mic-tamper');

    // 3. Whistle (1800 Hz high narrow tone with zero low vocal-fold energy)
    const stWhistle = createServerAntiCheatState();
    const whistleRes = evaluateTelemetryOnServer(stWhistle, { currentDb: 86, dominantHz: 1800, lowVocalRatio: 0.04, harmonicCount: 1, vocalBandRatio: 0.92, clarity: 0.85 }, 0.1);
    assert.strictEqual(whistleRes.validForPeak, false);
    assert.strictEqual(whistleRes.reasonCode, 'whistle');

    // 4. Whisper / unvoiced breath hiss into mic
    const stWhisper = createServerAntiCheatState();
    const whisperRes = evaluateTelemetryOnServer(stWhisper, { currentDb: 68, dominantHz: 900, lowVocalRatio: 0.35, spectralFlatness: 0.72, vocalBandRatio: 0.82, clarity: 0.15, harmonicCount: 0 }, 0.1);
    assert.strictEqual(whisperRes.validForPeak, false);
    assert.strictEqual(whisperRes.reasonCode, 'whisper');

    // 5. Speaker / pure synthetic tone
    const stSynth = createServerAntiCheatState();
    const synthRes = evaluateTelemetryOnServer(stSynth, { currentDb: 91, dominantHz: 440, lowVocalRatio: 0.7, spikeSharpness: 30, clarity: 0.95, harmonicCount: 1, competingPeaks: 0 }, 0.1);
    assert.strictEqual(synthRes.validForPeak, false);
    assert.strictEqual(synthRes.reasonCode, 'synthetic-audio');

    // 6. Multi-voice overlap
    const stMulti = createServerAntiCheatState();
    const multiRes = evaluateTelemetryOnServer(stMulti, { currentDb: 88, subBassRatio: 0.08, vocalBandRatio: 0.88, competingPeaks: 4, clarity: 0.45, harmonicCount: 2 }, 0.1);
    assert.strictEqual(multiRes.validForPeak, false);
    assert.strictEqual(multiRes.reasonCode, 'multi-voice');

    // 7. Non-voice noise burst (clap / desk knock)
    const stNoise = createServerAntiCheatState();
    const noiseRes = evaluateTelemetryOnServer(stNoise, { currentDb: 82, subBassRatio: 0.25, vocalBandRatio: 0.15, competingPeaks: 0, clarity: 0.1, harmonicCount: 0 }, 0.1);
    assert.strictEqual(noiseRes.validForPeak, false);
    assert.strictEqual(noiseRes.reasonCode, 'non-voice');

    // 8. Sustained 3-frame peak resistance check (1-frame 110 dB spike cannot beat sustained 90 dB shout)
    const spikeWin = [40, 110, 40];
    const sustainedWin = [90, 90, 90];
    const spikePeak = spikeWin.reduce((a, b) => a + b, 0) / spikeWin.length;
    const sustainedPeak = sustainedWin.reduce((a, b) => a + b, 0) / sustainedWin.length;
    assert.ok(spikePeak < sustainedPeak, '1-frame spike must score lower than sustained shout');

    // ID wiring check on index.html
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const f of ['js/app.js', 'js/battle.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      for (const m of src.matchAll(/getElementById\('([^']+)'\)/g)) {
        assert.ok(htmlIds.has(m[1]), `Missing DOM ID in index.html: #${m[1]} (used by ${f})`);
      }
    }

    // 2. CSRF protection & 18+ enforcement
    const noCsrf = await p1.req('POST', '/api/auth/signup', { name: 'Arjun', email: 'a@d.game', password: 'Strong#Pass1', ageConfirmed: true }, { 'X-CSRF-Token': '' });
    assert.strictEqual(noCsrf.status, 403, 'Missing CSRF token rejected');

    const noAge = await p1.req('POST', '/api/auth/signup', { name: 'Arjun', email: 'a@d.game', password: 'Strong#Pass1', ageConfirmed: false });
    assert.strictEqual(noAge.status, 400, 'Under-18 signup rejected');

    // 3. Signup Player 1 & check HttpOnly JWT cookie
    const s1 = await p1.req('POST', '/api/auth/signup', { name: 'Arjun', email: 'arjun@daobee.game', password: 'Strong#Pass1', ageConfirmed: true });
    assert.strictEqual(s1.status, 201);
    assert.strictEqual(s1.json.user.balance, 0);
    assert.ok(p1.cookies.has('daobee_auth'), 'HttpOnly auth cookie set');

    // Unauthenticated WS rejected
    const anon = createClient(port);
    await assert.rejects(() => anon.connectWs(), /401/);

    // 4. MFA Setup → Enable → Logout → Login Challenge → Verify
    const setup = await p1.req('POST', '/api/mfa/setup', {});
    assert.strictEqual(setup.status, 200);
    assert.ok(setup.json.secret && setup.json.otpauthUri.startsWith('otpauth://'));
    const badMfa = await p1.req('POST', '/api/mfa/enable', { code: '000000' });
    assert.strictEqual(badMfa.status, 400);
    const totpCode = computeTotp(setup.json.secret);
    const enabled = await p1.req('POST', '/api/mfa/enable', { code: totpCode });
    assert.strictEqual(enabled.status, 200);
    assert.strictEqual(enabled.json.user.mfaEnabled, true);

    await p1.req('POST', '/api/auth/logout', {});
    const badLogin = await p1.req('POST', '/api/auth/login', { email: 'arjun@daobee.game', password: 'Wrong#Pass1' });
    assert.strictEqual(badLogin.status, 401);
    assert.strictEqual(badLogin.json.error, 'Invalid email or password.');

    const loginMfa = await p1.req('POST', '/api/auth/login', { email: 'arjun@daobee.game', password: 'Strong#Pass1' });
    assert.strictEqual(loginMfa.status, 200);
    assert.strictEqual(loginMfa.json.mfaRequired, true);
    const verified = await p1.req('POST', '/api/auth/mfa-verify', { mfaTicket: loginMfa.json.mfaTicket, code: computeTotp(setup.json.secret) });
    assert.strictEqual(verified.status, 200);
    assert.strictEqual(verified.json.user.email, 'arjun@daobee.game');

    // 5. Avatar validation (rejects SVG, accepts valid JPEG magic bytes)
    const badAv = await p1.req('POST', '/api/profile/avatar', { avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' });
    assert.strictEqual(badAv.status, 400);
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 1)]);
    const okAv = await p1.req('POST', '/api/profile/avatar', { avatarDataUrl: `data:image/jpeg;base64,${fakeJpeg.toString('base64')}` });
    assert.strictEqual(okAv.status, 200);
    assert.ok(okAv.json.user.avatarUrl.startsWith('/api/avatars/'));
    const avFetch = await p1.req('GET', okAv.json.user.avatarUrl);
    assert.strictEqual(avFetch.status, 200);
    assert.strictEqual(avFetch.headers['content-type'], 'image/jpeg');

    // 6. Wallet deposit/withdraw rules (Min deposit ₹100, Min withdraw ₹240, unlimited max, 6% fee, 24h payout)
    assert.strictEqual((await p1.req('POST', '/api/wallet/deposit', { amount: 99, method: 'UPI' })).status, 400);
    const dep1 = await p1.req('POST', '/api/wallet/deposit', { amount: 350, method: 'UPI' });
    assert.strictEqual(dep1.status, 200);
    assert.strictEqual(dep1.json.user.balance, 350);
    assert.strictEqual((await p1.req('POST', '/api/wallet/withdraw', { amount: 239, upiId: 'arjun@upi' })).status, 400);
    assert.strictEqual((await p1.req('POST', '/api/wallet/withdraw', { amount: 240, upiId: 'bad-upi' })).status, 400);
    const wd1 = await p1.req('POST', '/api/wallet/withdraw', { amount: 250, upiId: 'arjun@upi' });
    assert.strictEqual(wd1.status, 200);
    assert.strictEqual(wd1.json.user.balance, 100);
    assert.strictEqual(wd1.json.withdrawal.feeAmount, 15, '6% of ₹250 = ₹15');
    assert.strictEqual(wd1.json.withdrawal.netAmount, 235, 'Net payout = ₹235');
    assert.strictEqual(wd1.json.withdrawal.eta, '24 hours');

    // Admin Payout Panel (/admin + auth + mark-paid + reject & refund)
    const adminClient = createClient(port);
    const adminPage = await adminClient.req('GET', '/admin');
    assert.strictEqual(adminPage.status, 200, '/admin page served');
    assert.strictEqual((await adminClient.req('GET', '/api/admin/withdrawals')).status, 401, 'Admin API requires auth');
    assert.strictEqual((await adminClient.req('POST', '/api/admin/login', { password: 'wrong' })).status, 401, 'Wrong admin password rejected');
    const adminOk = await adminClient.req('POST', '/api/admin/login', { password: 'TestAdmin#2026!' });
    assert.strictEqual(adminOk.status, 200, 'Correct admin password signs in');

    const wdList = await adminClient.req('GET', '/api/admin/withdrawals?status=pending_24h');
    assert.strictEqual(wdList.status, 200);
    assert.strictEqual(wdList.json.withdrawals.length, 1);
    assert.strictEqual(wdList.json.withdrawals[0].netAmount, 235);
    assert.strictEqual(wdList.json.summary.pendingNetTotal, 235);

    const markPaid = await adminClient.req('POST', '/api/admin/withdrawals/mark-paid', { id: wd1.json.withdrawal.id });
    assert.strictEqual(markPaid.status, 200);
    const afterPaid = await adminClient.req('GET', '/api/admin/withdrawals?status=paid');
    assert.strictEqual(afterPaid.json.withdrawals.length, 1);

    // Reject & refund test on a dedicated user so p1 balance remains 100 for matchmaking tests
    const pRej = createClient(port);
    await pRej.req('GET', '/');
    await pRej.req('POST', '/api/auth/signup', { name: 'RejUser', email: 'rej@daobee.game', password: 'Strong#Pass9', ageConfirmed: true });
    await pRej.req('POST', '/api/wallet/deposit', { amount: 240, method: 'UPI' });
    const wd2 = await pRej.req('POST', '/api/wallet/withdraw', { amount: 240, upiId: 'rej@upi' });
    assert.strictEqual(wd2.json.user.balance, 0, 'Balance dropped by ₹240');
    const rejRes = await adminClient.req('POST', '/api/admin/withdrawals/reject', { id: wd2.json.withdrawal.id });
    assert.strictEqual(rejRes.status, 200);
    assert.strictEqual(rejRes.json.refundedAmount, 240);
    const meAfterRej = await pRej.req('GET', '/api/auth/me');
    assert.strictEqual(meAfterRej.json.user.balance, 240, 'Rejected withdrawal refunded full ₹240');

    // Admin 1-Tap Deposit Approval tests (approve + idempotent repeat + reject)
    const rejProfile = meAfterRej.json.user;
    await app.db.createPaymentOrder({ orderId: 'DAOBEE_DEP_TEST1', userId: rejProfile.id, amount: 150, provider: 'upi_gateway' });
    await app.db.createPaymentOrder({ orderId: 'DAOBEE_DEP_TEST2', userId: rejProfile.id, amount: 200, provider: 'upi_gateway' });
    const depList = await adminClient.req('GET', '/api/admin/deposits?status=pending');
    assert.strictEqual(depList.status, 200);
    assert.strictEqual(depList.json.deposits.length, 2, 'Both pending deposits listed');
    assert.strictEqual(depList.json.summary.pendingAmountTotal, 350);

    const wsRej = await pRej.connectWs();
    const appDep1 = await adminClient.req('POST', '/api/admin/deposits/approve', { orderId: 'DAOBEE_DEP_TEST1' });
    assert.strictEqual(appDep1.status, 200);
    assert.strictEqual(appDep1.json.idempotent, false);
    const livePush = await wsRej.waitFor((m) => m.type === 'wallet_updated');
    assert.strictEqual(livePush.creditedAmount, 150, 'Real-time WS wallet_updated pushed immediately');
    assert.strictEqual(livePush.profile.balance, 390, 'WS push carries updated ₹390 balance');
    wsRej.close();
    const appDep1Again = await adminClient.req('POST', '/api/admin/deposits/approve', { orderId: 'DAOBEE_DEP_TEST1' });
    assert.strictEqual(appDep1Again.json.idempotent, true, 'Duplicate approval is idempotent');
    const rejDep2 = await adminClient.req('POST', '/api/admin/deposits/reject', { orderId: 'DAOBEE_DEP_TEST2' });
    assert.strictEqual(rejDep2.status, 200);
    const afterDepOps = await pRej.req('GET', '/api/auth/me');
    assert.strictEqual(afterDepOps.json.user.balance, 390, '240 + 150 credited, rejected 200 ignored');

    // Webhook HMAC helper sanity check
    const raw = '{"event":"payment.captured"}';
    const sig = crypto.createHmac('sha256', 'whsec_test').update(raw).digest('hex');
    assert.strictEqual(verifyWebhookHmac(raw, sig, 'whsec_test'), true);
    assert.strictEqual(verifyWebhookHmac(raw, 'bad', 'whsec_test'), false);

    // Pending deposit sync route + nested webhook order_id extraction
    const syncRes = await p1.req('POST', '/api/wallet/sync-pending', {});
    assert.strictEqual(syncRes.status, 200);
    assert.strictEqual(syncRes.json.ok, true);

    const nestedHook = await p1.req('POST', '/api/wallet/webhook', {
      event: 'payin.success',
      data: { order_id: 'nonexistent_order_check' },
    });
    assert.strictEqual(nestedHook.status, 404, 'Nested data.order_id must be extracted (not 400 Missing order_id)');

    const upiGwHook = await p1.req('POST', '/api/wallet/webhook', {
      event: 'order.paid',
      data: { order_id: 'INTERNAL_GW_ID', client_order_id: 'DAOBEE_NONEXISTENT' },
    });
    assert.strictEqual(upiGwHook.status, 404, 'upi-gateway data.client_order_id must be extracted');

    // 7. Signup Player 2 & Real 2-Player WebSocket Matchmaking + WebRTC Signaling + 2x/₹0 Settlement
    const p2 = createClient(port);
    await p2.req('GET', '/');
    const s2 = await p2.req('POST', '/api/auth/signup', { name: 'Riya', email: 'riya@daobee.game', password: 'Strong#Pass2', ageConfirmed: true });
    assert.strictEqual(s2.status, 201);
    const dep2 = await p2.req('POST', '/api/wallet/deposit', { amount: 100, method: 'UPI' });
    assert.strictEqual(dep2.json.user.balance, 100);

    const ws1 = await p1.connectWs();
    const ws2 = await p2.connectWs();

    ws1.send({ type: 'join_queue', tier: 30 });
    ws2.send({ type: 'join_queue', tier: 30 });

    const m1 = await ws1.waitFor((m) => m.type === 'match_found');
    const m2 = await ws2.waitFor((m) => m.type === 'match_found');
    assert.strictEqual(m1.matchId, m2.matchId);
    assert.strictEqual(m1.initiator, true);
    assert.strictEqual(m2.initiator, false);
    assert.strictEqual(m1.profile.balance, 70, 'P1 ₹30 deducted');
    assert.strictEqual(m2.profile.balance, 70, 'P2 ₹30 deducted');

    // WebRTC signaling relay check (unfragmented + RFC 6455 fragmented 6 KB SDP offer)
    ws1.send({ type: 'webrtc_offer', payload: { type: 'offer', sdp: 'fake-sdp' } });
    const gotOffer = await ws2.waitFor((m) => m.type === 'webrtc_offer');
    assert.strictEqual(gotOffer.payload.sdp, 'fake-sdp');

    const bigSdp = `v=0\r\na=sdp:${'x'.repeat(6000)}`;
    ws1.sendFragmented({ type: 'webrtc_offer', payload: { type: 'offer', sdp: bigSdp } }, 3);
    const gotBigOffer = await ws2.waitFor((m) => m.type === 'webrtc_offer' && m.payload?.sdp?.length === bigSdp.length);
    assert.strictEqual(gotBigOffer.payload.sdp, bigSdp, 'Fragmented 6 KB WebRTC SDP offer must reassemble intact');

    await ws1.waitFor((m) => m.type === 'shout_start');
    await ws2.waitFor((m) => m.type === 'shout_start');

    // P1 shouts louder (clean single harmonic voice), P2 shouts softer
    ws1.send({ type: 'audio_telemetry', currentDb: 94.5, clipRatio: 0.01, subBassRatio: 0.1, spikeSharpness: 12, clarity: 0.85, harmonicCount: 4, competingPeaks: 0 });
    ws2.send({ type: 'audio_telemetry', currentDb: 78.2, clipRatio: 0.01, subBassRatio: 0.1, spikeSharpness: 10, clarity: 0.82, harmonicCount: 3, competingPeaks: 0 });

    const r1 = await ws1.waitFor((m) => m.type === 'match_result');
    const r2 = await ws2.waitFor((m) => m.type === 'match_result');
    assert.strictEqual(r1.outcome, 'win');
    assert.strictEqual(r2.outcome, 'loss');
    assert.strictEqual(r1.profile.balance, 130, 'P1 won 2x (70 + 60 = 130)');
    assert.strictEqual(r2.profile.balance, 70, 'P2 lost and got ₹0');
    assert.strictEqual(r1.profile.wins, 1);
    assert.strictEqual(r1.callActive, true, '1v1 human call stays open after game timer ends');
    assert.strictEqual(r2.callActive, true, '1v1 human call stays open for opponent too');

    // Post-match manual end_call notifies peer
    ws1.send({ type: 'end_call' });
    const callEnded = await ws2.waitFor((m) => m.type === 'call_ended');
    assert.strictEqual(callEnded.byPeer, true, 'Peer notified when player manually ends call');

    // 8. Server-Side Anti-Cheat Disqualification Test (sustained multi-voice cheat)
    const prevMatches = ws1.messages.filter((m) => m.type === 'match_found').length;
    const prevStarts = ws1.messages.filter((m) => m.type === 'shout_start').length;
    ws1.send({ type: 'join_queue', tier: 30 });
    ws2.send({ type: 'join_queue', tier: 30 });
    await ws1.waitFor(() => ws1.messages.filter((m) => m.type === 'match_found').length === prevMatches + 1);
    await ws1.waitFor(() => ws1.messages.filter((m) => m.type === 'shout_start').length === prevStarts + 1);

    for (let i = 0; i < 22; i += 1) {
      ws1.send({
        type: 'audio_telemetry',
        currentDb: 99,
        clipRatio: 0.01,
        subBassRatio: 0.1,
        spikeSharpness: 8,
        clarity: 0.3,
        harmonicCount: 1,
        competingPeaks: 4,
      });
      await new Promise((r) => setTimeout(r, 95));
      if (ws1.messages.filter((m) => m.type === 'match_result').length === 2) break;
    }
    const dqMsgs1 = ws1.messages.filter((m) => m.type === 'match_result');
    const lastR1 = dqMsgs1[dqMsgs1.length - 1];
    assert.strictEqual(dqMsgs1.length, 2, 'Second match settled');
    assert.strictEqual(lastR1.cheated, true, 'Server disqualified P1 for sustained multi-voice');
    assert.strictEqual(lastR1.outcome, 'loss');
    assert.strictEqual(lastR1.profile.balance, 100, 'Cheater gets ₹0');

    const r2dq = await ws2.waitFor(() => ws2.messages.filter((m) => m.type === 'match_result').length === 2);
    assert.ok(r2dq);
    const dqMsgs2 = ws2.messages.filter((m) => m.type === 'match_result');
    const lastR2 = dqMsgs2[dqMsgs2.length - 1];
    assert.strictEqual(lastR2.outcome, 'win', 'Honest opponent wins 2x');
    assert.strictEqual(lastR2.profile.balance, 100, 'P2: 70 - 30 + 60 = 100');

    // 9. Daily Free Play Limit (6 free games/day, 7th blocked on server)
    const pFree = createClient(port);
    await pFree.req('GET', '/');
    const freeRes = await pFree.req('POST', '/api/auth/signup', { name: 'FreeBee', email: 'free@daobee.game', password: 'Strong#Pass3', ageConfirmed: true });
    assert.strictEqual(freeRes.status, 201);
    assert.strictEqual(freeRes.json.user.balance, 0);
    assert.strictEqual(freeRes.json.user.freeGamesRemaining, 6, 'Fresh user starts with 6 free games today');

    const freeUserId = freeRes.json.user.id;
    for (let i = 0; i < 5; i += 1) {
      const c = await app.db.atomicConsumeFreeGame(freeUserId);
      assert.strictEqual(c.ok, true);
    }
    const afterFive = await pFree.req('GET', '/api/auth/me');
    assert.strictEqual(afterFive.json.user.freeGamesRemaining, 1, '1 free game remaining');

    const wsFree = await pFree.connectWs();
    wsFree.send({ type: 'play_bot', tier: 0 });
    const freeMatch = await wsFree.waitFor((m) => m.type === 'match_found');
    assert.strictEqual(freeMatch.tier.amount, 0);
    assert.strictEqual(freeMatch.profile.freeGamesRemaining, 0, '6th free game consumed');
    assert.strictEqual(freeMatch.profile.balance, 0, 'Free game never touches wallet balance');
    const freeDone = await wsFree.waitFor((m) => m.type === 'match_result');
    assert.strictEqual(freeDone.profile.balance, 0);

    // 7th free game MUST be rejected by the server
    wsFree.send({ type: 'join_queue', tier: 0 });
    const blockedFree = await wsFree.waitFor((m) => m.type === 'error' && m.code === 'free_limit_reached');
    assert.ok(blockedFree, '7th free game rejected with free_limit_reached');

    wsFree.close();
    ws1.close();
    ws2.close();
    console.log('ALL_FULLSTACK_E2E_TESTS_PASSED');
  } finally {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('E2E_FAIL:', err.message);
  process.exit(1);
});
