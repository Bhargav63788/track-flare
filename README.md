# 🚌 Real-Time Bus Tracker (Cloudflare Workers + D1 + Durable Objects)

A real-time transit tracking system migrated to **Cloudflare Workers**, **Cloudflare D1 (SQLite)**, **Durable Objects (WebSocket Hibernation API)**, and **Workers Static Assets**—preserving all original HTML/CSS/JS frontend UI, Leaflet maps, Express.js API endpoints, multi-bus selection, road-snapping map matching, and strict route-restricted live GPS tracking.

---

## 🏗️ Architecture Overview

- **Frontend (`public/`)** — Served by Cloudflare Workers Static Assets:
  - `track.html` (`/`, `/track.html`) — Passenger Live Map (multi-bus selector, real-time WebSocket stream, smooth bearing animation, off-route shielding).
  - `conductor.html` (`/conductor.html`) — Conductor Dashboard (browser GPS tracking, route corridor verification, Start/Stop controls, wake lock).
  - `route-editor.html` (`/route-editor.html`, `/routes`, `/routes.html`) — Visual Road Route Planner (click-to-draw, OSRM road snapping, drag waypoints, bus stops, Undo/Redo).
  - `realtime.js` — Lightweight native WebSocket client exposing the exact `io()` API surface used by `track.html` and `conductor.html` (replaces Socket.IO).
  - `bus.png` — Static image asset.
- **Backend (`server.js`)** — Cloudflare Worker running **Express.js** via `cloudflare:node` (`httpServerHandler`):
  - Handles all REST endpoints (`/api/routes*`, `/api/buses`, `/api/status`, `/start-session`, `/stop-session`, `/update-location`, `/get-location`, `/clear-history`).
  - Routes WebSocket upgrades (`/ws`) directly to the `BusTrackerHub` Durable Object.
  - Serves page aliases (`/`, `/routes`, `/routes.html`) from the `ASSETS` binding.
- **Live Tracking (`trackerHub.js`)** — Durable Object (`BusTrackerHub`) using **WebSocket Hibernation API**:
  - Maintains authoritative multi-bus tracking state across all Worker isolates.
  - Runs strict corridor validation on session start (`403` if outside route tolerance).
  - Runs continuous road-level map matching (`mapMatcher.js`, `routeValidator.js`).
  - **Enforces off-route privacy shielding**: off-route coordinates are never broadcast, never stored in `location_history`, and never returned by `GET /get-location` or WebSocket events.
  - Uses zero-wake `ping`/`pong` auto-responses for hibernated WebSockets.
- **Database (`migrations/` + `routeStore.js`)** — **Cloudflare D1 (SQLite)**:
  - `routes` — Saved routes with metadata, waypoints, and road geometry JSON.
  - `bus_stops` — Normalized stops per route (`ON DELETE CASCADE`).
  - `buses` — Fleet registry (`BUS-01`, `BUS-02`, `BUS-03`, plus dynamic buses) and latest sanitized/live state.
  - `tracking_sessions` — Active and completed tracking sessions per bus.
  - `location_history` — On-route validated GPS points only (capped at 2,000 points per session).
  - `users` — Relational user accounts schema (admin/conductor/passenger) with parameterized D1 helpers (`createUserStore` in `routeStore.js`), keeping existing open UX unchanged.

### What Was Replaced / Migrated from Node/Render

| Original Component | Migrated Cloudflare Component | Reason |
|---|---|---|
| `server.listen(PORT)` (TCP server) | `httpServerHandler` from `cloudflare:node` | Workers do not open TCP listeners. Express.js runs inside the Worker using a virtual loopback port (`8080`). |
| `socket.io` / `socket.io-client` / `ws` | Durable Object (`BusTrackerHub`) + native WebSocket (`public/realtime.js`) | Socket.IO requires sticky stateful Node HTTP servers; Durable Objects with WebSocket Hibernation provide reliable global real-time fan-out. |
| `fs` read/write on `data/routes.json` | Cloudflare D1 SQLite (`migrations/` + `routeStore.js`) | Workers have no writable local filesystem. |
| `https.get` (OSRM) | Web `fetch()` with `AbortController` timeout | Native, faster, and standard in Workers runtime. |
| Static `res.sendFile(...)` | Workers Static Assets (`assets.directory: "./public"`) | Served from Cloudflare's edge CDN without filesystem access. |

---

## 💻 Local Testing Instructions

### 1. Install Dependencies
```bash
npm install
```

### 2. Apply D1 Schema & Seed Data Locally
```bash
npm run db:migrate:local
```
This creates the local D1 SQLite database inside `.wrangler/state/`, creates all 6 tables (`migrations/0001_initial_schema.sql`), and seeds your exact 2 original routes (`kundapura - udupi`, `siddapura - kundapura`) plus `BUS-01`, `BUS-02`, and `BUS-03` (`migrations/0002_seed_data.sql`).

### 3. (Optional) Local Secrets
If you want to protect `POST /update-location` with an API key locally, create `.dev.vars` (gitignored):
```dotenv
GPS_API_KEY=your-local-secret-key
ROUTE_TOLERANCE_METERS=100
```

### 4. Start Local Cloudflare Worker Dev Server
```bash
npm run dev
```
Open in your browser:
- **Passenger Live Map:** [http://127.0.0.1:8787/](http://127.0.0.1:8787/)
- **Conductor Dashboard:** [http://127.0.0.1:8787/conductor.html](http://127.0.0.1:8787/conductor.html)
- **Visual Route Planner:** [http://127.0.0.1:8787/route-editor.html](http://127.0.0.1:8787/route-editor.html) (or `/routes`)
- **API Status:** [http://127.0.0.1:8787/api/status](http://127.0.0.1:8787/api/status)

### 5. Run Automated Integration Tests
With `npm run dev` running in one terminal, run in another terminal:
```bash
npm test
```
Or run individual suites:
```bash
npm run test:routes
npm run test:multi-bus
npm run test:restricted
npm run test:gmaps
```
To run against a deployed production URL:
```bash
TEST_URL=https://bus-tracker.<your-subdomain>.workers.dev npm test
```

---

## ☁️ Creating & Binding the Production D1 Database

### 1. Authenticate Wrangler
```bash
npx wrangler login
```

### 2. Create the D1 Database
```bash
npm run db:create
```
Copy the printed `database_id` UUID from Wrangler's output.

### 3. Update `wrangler.jsonc`
Replace the placeholder `"database_id": "00000000-0000-0000-0000-000000000000"` in `wrangler.jsonc` with your real `database_id`.

### 4. Apply Schema & Seed Migrations to Remote D1
```bash
npm run db:migrate:remote
```

Verify tables & seeded rows in remote D1:
```bash
npx wrangler d1 execute bus-tracker-db --remote --command "SELECT id, name, is_active FROM routes;"
npx wrangler d1 execute bus-tracker-db --remote --command "SELECT id, name, default_route_id, status FROM buses;"
```

---

## 🚀 Production Deployment Steps

### 1. (Optional) Configure Secrets
Never hardcode API keys in `wrangler.jsonc` or source code. If enabling key authentication for `/update-location`:
```bash
npx wrangler secret put GPS_API_KEY
```
*(If you enable `GPS_API_KEY`, ensure your conductor client sends it via `x-api-key`, `Authorization: Bearer <key>`, or JSON body `apiKey`.)*

### 2. Deploy the Worker, Durable Object & Static Assets
```bash
npm run deploy
```
Wrangler will bundle `server.js` + `trackerHub.js`, upload `public/*` as Static Assets, run the Durable Object SQLite migration `v1` for `BusTrackerHub`, bind `DB`, and output your live `https://bus-tracker.<your-subdomain>.workers.dev` URL.

*(Note: Cloudflare requires HTTPS for browser Geolocation APIs (`navigator.geolocation`) on mobile devices—Cloudflare Workers provides HTTPS automatically!)*

---

## ✅ Production Testing Checklist

### APIs & D1 Persistence
- [ ] `GET /api/status` returns `{ "status": "ok", ... }` with `connectedClients` count.
- [ ] `GET /api/routes` returns both seeded routes (`kundapura - udupi` and `siddapura - kundapura`).
- [ ] `GET /api/routes/active` returns the active route.
- [ ] `GET /api/buses` lists `BUS-01`, `BUS-02`, and `BUS-03`.
- [ ] Create a new route with bus stops in `/route-editor.html`, refresh the page, confirm it persists in D1.
- [ ] Edit and delete the test route, confirm stops cascade-delete cleanly.

### Conductor GPS Tracking & Route Validation
- [ ] Open `/conductor.html` on mobile over HTTPS and allow Location permission.
- [ ] Select a route and click **Start Tracking** while **outside** the 100m corridor -> confirm tracking is blocked with HTTP `403` and message `"You are outside the selected bus route. Move to the route to start tracking."`.
- [ ] Start tracking while **on** the route (or test via `POST /start-session` using a route coordinate) -> confirm status turns green (`ON ROUTE`).
- [ ] Verify speed, accuracy, packet counter, and distance to route update live.
- [ ] Click **Stop Tracking** -> confirm session status changes to `stopped` and persists across reload.

### WebSockets & Off-Route Privacy Shielding
- [ ] Open `/track.html` in two browser windows -> confirm instant live updates without refreshing.
- [ ] Confirm browser DevTools -> Network -> WS shows `/ws` connected with status `101 Switching Protocols`.
- [ ] Send an off-route coordinate (>100m away) -> confirm passengers immediately receive `OFF ROUTE`, the bus marker disappears, and neither `/get-location` nor the WebSocket payload contains `lat` or `lng`.
- [ ] Send an on-route coordinate -> confirm live tracking resumes automatically.

### Multi-User & Multi-Bus Scenarios
- [ ] Track `BUS-01` on Route 1 and `BUS-02` on Route 2 simultaneously.
- [ ] Switch between `BUS-01`, `BUS-02`, and `BUS-03` via the dropdown and the **Available Buses** modal on `/track.html`.
- [ ] Confirm each bus retains independent status (`live`, `off_route`, `stopped`, `idle`), route, speed, and history.
- [ ] Confirm restarting/redeploying or letting the Durable Object hibernate preserves routes, buses, sessions, and on-route history from D1.

---

## 🔧 Environment Variables & Bindings

| Name | Type | Default | Purpose |
|---|---|---|---|
| `DB` | D1 Binding | `bus-tracker-db` | Persistent SQLite storage for routes, stops, buses, sessions, history, and users. |
| `TRACKER_HUB` | Durable Object Binding | `BusTrackerHub` | Global WebSocket hub and authoritative shared real-time tracking state. |
| `ASSETS` | Static Assets Binding | `./public` | Serves frontend HTML, images, and `realtime.js`. |
| `ROUTE_TOLERANCE_METERS` | Worker Var | `100` | Maximum permitted deviation (meters) before a bus is marked off-route. |
| `GPS_API_KEY` | Worker Secret | *(unset)* | Optional secret key for securing `POST /update-location`. |
