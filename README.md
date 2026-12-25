# Daobee — Live Video Shout Battle

Full-stack **Node.js 22** arcade battle platform with **zero third-party dependencies**.

## Features
- **Landing & Auth**: Smooth View Transitions, accessible autofill forms, `scrypt` password hashing, `HttpOnly; SameSite=Strict` HS256 JWT cookies, double-submit CSRF protection, server-side rate limiting, and **RFC-6238 TOTP MFA**.
- **Battle Rooms**:
  - **Free Play**: **6 free games per day** (7s, resets daily at midnight IST)
  - **₹30 Room (Quick Roar)**: 7 seconds shout window · 2x winner payout (`₹60`)
  - **₹50 Room (Power Scream)**: 11 seconds shout window · 2x winner payout (`₹100`)
  - **₹100 Room (Mega Roar)**: 17 seconds shout window · 2x winner payout (`₹200`)
- **Live 1v1 Video Call & Anti-Cheat**: Authenticated RFC-6455 WebSocket matchmaking (`/ws`), peer-to-peer WebRTC video signaling, server-authoritative timers, AI Practice Challenger fallback, and dual client/server **single-voice anti-cheat DSP** (detects multi-voice overlap, mic tapping/blowing, and synthetic tones).
- **Wallet & Profile**:
  - **Min Deposit**: `₹100` (RuPayX live adapter + Sandbox Mode fallback when `RUPAYX_API_TOKEN` is empty)
  - **Min Withdraw**: `₹240` · **No max limit** · **6% service charge** · **24-hour payout**
  - Profile photo upload (magic-byte verified & re-encoded to 160×160 JPEG) and win-based levels (`Lv. 1 Rookie Bee` → `Lv. 6 Golden Sovereign`).
- **Database**: Built-in `node:sqlite` (`data/daobee.db`) with atomic transactions and a ready-to-use PostgreSQL RLS schema in `backend/postgres_rls_schema.sql`.

## Requirements
- **Node.js >= 22** (uses built-in `node:sqlite`, `node:http`, `node:crypto`).

## Local Setup
1. Copy `.env.example` to `.env` and fill in your values (never commit `.env`):
   ```powershell
   Copy-Item .env.example .env
   ```
2. Start the server:
   ```powershell
   npm start
   ```
3. Open `http://localhost:4173`.

## Scripts
- `npm start` — Run the server (`node server.js`)
- `npm run check` — Syntax-check all backend, frontend, and test JS files
- `npm test` — Run the end-to-end test suite (`tests/e2e.test.js`, forced to offline Sandbox Mode)

## Security Notes
- Never commit `.env` or `data/` (both are ignored in `.gitignore`).
- Set a strong random `JWT_SECRET` and explicit `ALLOWED_ORIGIN` / `PUBLIC_BASE_URL` in production over HTTPS.
