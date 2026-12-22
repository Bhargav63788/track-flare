/**
 * BusTrackerHub Durable Object
 *
 * Manages:
 * 1. Persistent WebSocket connections via Cloudflare's WebSocket Hibernation API.
 * 2. Authoritative real-time multi-bus tracking state across all Worker isolates.
 * 3. Strict start-session corridor validation & continuous route-aware map matching.
 * 4. Automatic off-route privacy shielding (never broadcasts, stores, or exposes off-route lat/lng).
 * 5. Cloudflare D1 persistence for buses, tracking_sessions, and location_history.
 */

import { DurableObject } from "cloudflare:workers";
import { createRouteStore } from "./routeStore.js";
import routeValidator from "./routeValidator.js";
import mapMatcher from "./mapMatcher.js";

const MAX_SESSION_HISTORY = 2000;

const DEFAULT_BUSES = [
  { id: "BUS-01", name: "BUS-01", defaultRouteId: "route_1793686398582" },
  { id: "BUS-02", name: "BUS-02", defaultRouteId: "route_1793685867911" },
  { id: "BUS-03", name: "BUS-03", defaultRouteId: null }
];

// Haversine distance in kilometers
function getDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function getSessionDistanceKm(points) {
  if (!points || points.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    total += getDistanceKm(points[i].lat, points[i].lng, points[i + 1].lat, points[i + 1].lng);
  }
  return Math.round(total * 100) / 100;
}

export class BusTrackerHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.routeStore = createRouteStore(env.DB);
    this.busStates = new Map();
    this.activeBusId = "BUS-01";
    this.initialized = false;

    // Zero-wake ping/pong keepalive response for hibernated WebSockets
    if (typeof this.ctx.setWebSocketAutoResponse === "function") {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }

    this.ctx.blockConcurrencyWhile(async () => {
      await this.hydrateFromDatabase();
    });
  }

  getToleranceMeters() {
    const parsed = parseInt(this.env.ROUTE_TOLERANCE_METERS, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : mapMatcher.DEFAULT_ROUTE_TOLERANCE_METERS;
  }

  async ensureInitialized() {
    if (!this.initialized) {
      await this.hydrateFromDatabase();
    }
  }

  async hydrateFromDatabase() {
    const now = Date.now();
    const storedActiveBusId = await this.ctx.storage.get("activeBusId");
    if (storedActiveBusId) {
      this.activeBusId = storedActiveBusId;
    }

    const storedMatchStates = (await this.ctx.storage.get("mapMatchStates")) || {};

    // Load buses from the manually created & migrated D1 database
    const busesRes = await this.env.DB.prepare("SELECT * FROM buses ORDER BY id ASC").all();
    const busRows = busesRes.results || [];

    this.busStates.clear();

    for (const row of busRows) {
      // Load latest tracking session for this bus
      let sessionRow = null;
      if (row.active_session_id) {
        sessionRow = await this.env.DB.prepare("SELECT * FROM tracking_sessions WHERE id = ?")
          .bind(row.active_session_id)
          .first();
      }
      if (!sessionRow) {
        sessionRow = await this.env.DB.prepare(
          "SELECT * FROM tracking_sessions WHERE bus_id = ? ORDER BY created_at DESC LIMIT 1"
        )
          .bind(row.id)
          .first();
      }

      let history = [];
      if (sessionRow) {
        const histRes = await this.env.DB.prepare(
          `SELECT lat, lng, speed, heading, timestamp
           FROM location_history
           WHERE session_id = ?
           ORDER BY timestamp ASC, id ASC
           LIMIT ?`
        )
          .bind(sessionRow.id, MAX_SESSION_HISTORY)
          .all();
        history = (histRes.results || []).map((p) => ({
          lat: Number(p.lat),
          lng: Number(p.lng),
          speed: p.speed !== null ? Number(p.speed) : 0,
          heading: p.heading !== null ? Number(p.heading) : 0,
          timestamp: Number(p.timestamp)
        }));
      }

      const defaultRouteId = row.default_route_id || null;
      const defaultRoute = defaultRouteId ? await this.routeStore.getById(defaultRouteId) : null;

      const session = sessionRow
        ? {
            id: sessionRow.id,
            busId: row.id,
            status: sessionRow.status,
            startTime: sessionRow.start_time ? Number(sessionRow.start_time) : null,
            stopTime: sessionRow.stop_time ? Number(sessionRow.stop_time) : null,
            routeId: sessionRow.route_id || (defaultRoute ? defaultRoute.id : null),
            routeName: sessionRow.route_name || (defaultRoute ? defaultRoute.name : null),
            isOffRoute: Boolean(sessionRow.is_off_route),
            offRouteCount: Number(sessionRow.off_route_count || 0),
            history
          }
        : {
            id: "session_" + row.id + "_" + now,
            busId: row.id,
            status: "stopped",
            startTime: null,
            stopTime: null,
            routeId: defaultRoute ? defaultRoute.id : null,
            routeName: defaultRoute ? defaultRoute.name : null,
            isOffRoute: false,
            offRouteCount: 0,
            history: []
          };

      let latestLocation = null;
      if (row.last_updated_at) {
        if (row.is_off_route) {
          latestLocation = {
            isOffRoute: true,
            status: "off_route",
            busId: row.id,
            routeId: session.routeId,
            routeName: session.routeName,
            distanceToRouteMeters:
              row.last_distance_to_route_m !== null ? Number(row.last_distance_to_route_m) : null,
            effectiveToleranceMeters:
              row.last_effective_tolerance_m !== null
                ? Number(row.last_effective_tolerance_m)
                : this.getToleranceMeters(),
            updatedAt: Number(row.last_updated_at),
            sessionId: session.id
          };
        } else if (row.last_lat !== null && row.last_lng !== null) {
          latestLocation = {
            lat: Number(row.last_lat),
            lng: Number(row.last_lng),
            rawLat: row.last_raw_lat !== null ? Number(row.last_raw_lat) : Number(row.last_lat),
            rawLng: row.last_raw_lng !== null ? Number(row.last_raw_lng) : Number(row.last_lng),
            accuracy: row.last_accuracy !== null ? Number(row.last_accuracy) : null,
            speed: row.last_speed !== null ? Number(row.last_speed) : 0,
            heading: row.last_heading !== null ? Number(row.last_heading) : 0,
            busId: row.id,
            source: row.last_source || "conductor_mobile",
            updatedAt: Number(row.last_updated_at),
            clientTimestamp: row.last_client_timestamp
              ? Number(row.last_client_timestamp)
              : Number(row.last_updated_at),
            sessionId: session.id,
            sessionStatus: session.status,
            routeId: session.routeId,
            routeName: session.routeName,
            isOffRoute: false,
            distanceToRouteMeters:
              row.last_distance_to_route_m !== null ? Number(row.last_distance_to_route_m) : 0,
            effectiveToleranceMeters:
              row.last_effective_tolerance_m !== null
                ? Number(row.last_effective_tolerance_m)
                : this.getToleranceMeters(),
            segmentIndex: row.last_segment_index !== null ? Number(row.last_segment_index) : -1
          };
        }
      }

      this.busStates.set(row.id, {
        busId: row.id,
        name: row.name || row.id,
        defaultRouteId,
        session,
        latestLocation,
        mapMatchState: storedMatchStates[row.id] || null
      });
    }

    this.initialized = true;
  }

  async persistMapMatchStates() {
    const mapMatchStates = {};
    for (const [id, state] of this.busStates.entries()) {
      if (state.mapMatchState) {
        mapMatchStates[id] = state.mapMatchState;
      }
    }
    await this.ctx.storage.put("mapMatchStates", mapMatchStates);
  }

  async getOrCreateBusState(busId = "BUS-01") {
    await this.ensureInitialized();
    const safeBusId = String(busId || "BUS-01").toUpperCase();
    if (!this.busStates.has(safeBusId)) {
      const now = Date.now();
      const config = DEFAULT_BUSES.find((b) => b.id === safeBusId) || {
        id: safeBusId,
        name: safeBusId,
        defaultRouteId: null
      };
      const defaultRoute = config.defaultRouteId
        ? await this.routeStore.getById(config.defaultRouteId)
        : null;

      await this.env.DB.prepare(
        `INSERT OR IGNORE INTO buses (id, name, default_route_id, status, is_off_route, created_at, updated_at)
         VALUES (?, ?, ?, 'idle', 0, ?, ?)`
      )
        .bind(safeBusId, config.name, config.defaultRouteId, now, now)
        .run();

      this.busStates.set(safeBusId, {
        busId: safeBusId,
        name: config.name,
        defaultRouteId: config.defaultRouteId,
        session: {
          id: "session_" + safeBusId + "_" + now,
          busId: safeBusId,
          status: "stopped",
          startTime: null,
          stopTime: null,
          routeId: defaultRoute ? defaultRoute.id : null,
          routeName: defaultRoute ? defaultRoute.name : null,
          isOffRoute: false,
          offRouteCount: 0,
          history: []
        },
        latestLocation: null,
        mapMatchState: null
      });
    }
    return this.busStates.get(safeBusId);
  }

  getActiveBusState() {
    return this.busStates.get(this.activeBusId) || this.busStates.get("BUS-01") || null;
  }

  async getAvailableBusesSummary() {
    await this.ensureInitialized();
    // Fetch routes once to avoid N+1 D1 queries
    const allRoutes = await this.routeStore.getAll();
    const routeById = new Map(allRoutes.map((r) => [r.id, r]));

    const list = [];
    for (const [id, state] of this.busStates.entries()) {
      const route = state.session.routeId ? routeById.get(state.session.routeId) : null;
      let status = "idle";
      if (state.session.status === "running") {
        status = state.session.isOffRoute ? "off_route" : "live";
      } else if (state.session.status === "stopped" && state.session.history.length > 0) {
        status = "stopped";
      }

      list.push({
        busId: id,
        name: state.name || id,
        status,
        isOffRoute: Boolean(state.session.isOffRoute),
        sessionStatus: state.session.status,
        routeId: route ? route.id : state.session.routeId || null,
        routeName: route ? route.name : state.session.routeName || "Unassigned Route",
        distanceTraveledKm: getSessionDistanceKm(state.session.history),
        hasLocation: Boolean(state.latestLocation && !state.latestLocation.isOffRoute),
        speed:
          state.latestLocation && !state.latestLocation.isOffRoute
            ? state.latestLocation.speed
            : null,
        lastUpdate: state.latestLocation ? state.latestLocation.updatedAt : null
      });
    }
    return list;
  }

  // ----------------------------------------------------
  // WebSocket Broadcasting Helpers
  // ----------------------------------------------------
  sendEvent(ws, event, data) {
    try {
      ws.send(JSON.stringify({ event, data }));
    } catch {
      // Socket may have just closed
    }
  }

  broadcast(event, data) {
    const payload = JSON.stringify({ event, data });
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        // Ignore dead socket; webSocketClose/Error handles cleanup
      }
    }
  }

  async broadcastEvent(event, data) {
    this.broadcast(event, data);
    return { ok: true };
  }

  // ----------------------------------------------------
  // HTTP Upgrade Entrypoint (for /ws)
  // ----------------------------------------------------
  async fetch(request) {
    const upgradeHeader = request.headers.get("Upgrade");
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket Upgrade", { status: 426 });
    }

    await this.ensureInitialized();

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);

    // Attach Worker-verified session identity (survives WebSocket hibernation)
    const authUserId = request.headers.get("x-auth-user-id") || null;
    const authRole = request.headers.get("x-auth-role") || null;
    const authBusId = request.headers.get("x-auth-bus-id") || null;
    if (typeof server.serializeAttachment === "function") {
      server.serializeAttachment({
        userId: authUserId,
        role: authRole,
        assignedBusId: authBusId
      });
    }

    // Build and emit initial state_init (strictly shielding off-route coordinates)
    const activeState = this.getActiveBusState();
    const latestLoc = activeState ? activeState.latestLocation : null;
    const sanitizedLocation = latestLoc && !latestLoc.isOffRoute ? latestLoc : null;

    const currentRoute =
      activeState && activeState.session.routeId
        ? await this.routeStore.getById(activeState.session.routeId)
        : await this.routeStore.getActive();

    const summary = await this.getAvailableBusesSummary();

    this.sendEvent(server, "state_init", {
      availableBuses: summary,
      busLocation: sanitizedLocation,
      isOffRoute: latestLoc ? Boolean(latestLoc.isOffRoute) : false,
      activeRoute: currentRoute,
      session: activeState
        ? {
            id: activeState.session.id,
            busId: activeState.busId,
            status: activeState.session.status,
            routeId: activeState.session.routeId,
            routeName: activeState.session.routeName,
            isOffRoute: activeState.session.isOffRoute,
            startTime: activeState.session.startTime,
            stopTime: activeState.session.stopTime,
            history: activeState.session.history,
            distanceTraveledKm: getSessionDistanceKm(activeState.session.history)
          }
        : null,
      serverTime: Date.now()
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  // ----------------------------------------------------
  // WebSocket Hibernation API Event Handlers
  // ----------------------------------------------------
  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    if (message === "ping") {
      this.sendEvent(ws, "pong", Date.now());
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }

    const { event, data } = parsed || {};
    if (!event) return;

    if (event === "query_bus") {
      const busId = typeof data === "string" ? data : data && data.busId;
      const statePayload = await this.getBusStateForSocket(busId || "BUS-01");
      this.sendEvent(ws, "bus_state", statePayload);
      return;
    }

    const meta =
      typeof ws.deserializeAttachment === "function" ? ws.deserializeAttachment() || {} : {};
    const isAuthority = meta.role === "conductor" || meta.role === "admin";

    if (event === "conductor_start_session") {
      if (!isAuthority) {
        this.sendEvent(ws, "conductor_session_error", {
          error: "Forbidden: Conductor or admin authorization required.",
          status: 403
        });
        return;
      }
      const result = await this.startNewTrackingSession(data || {});
      if (result.error) {
        this.sendEvent(ws, "conductor_session_error", result);
      }
      return;
    }

    if (event === "conductor_stop_session") {
      if (!isAuthority) {
        this.sendEvent(ws, "conductor_session_error", {
          error: "Forbidden: Conductor or admin authorization required.",
          status: 403
        });
        return;
      }
      await this.stopActiveTrackingSession(data || {});
      return;
    }

    if (event === "conductor_location_update") {
      if (!isAuthority) {
        this.sendEvent(ws, "conductor_session_error", {
          error: "Forbidden: Conductor or admin authorization required.",
          status: 403
        });
        return;
      }
      await this.processLocationUpdate(data || {});
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close(1000, "Closed");
    } catch {
      // Already closed
    }
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed
    }
  }

  // ----------------------------------------------------
  // Session Control RPC Methods
  // ----------------------------------------------------
  async getBusStateForSocket(busId = "BUS-01") {
    const state = await this.getOrCreateBusState(busId);
    const loc = state.latestLocation && !state.latestLocation.isOffRoute ? state.latestLocation : null;
    const route = state.session.routeId ? await this.routeStore.getById(state.session.routeId) : null;

    return {
      busId: state.busId,
      busLocation: loc,
      isOffRoute: Boolean(state.session.isOffRoute),
      activeRoute: route,
      session: {
        id: state.session.id,
        busId: state.busId,
        status: state.session.status,
        routeId: state.session.routeId,
        routeName: state.session.routeName,
        isOffRoute: state.session.isOffRoute,
        history: state.session.history,
        distanceTraveledKm: getSessionDistanceKm(state.session.history)
      }
    };
  }

  async startNewTrackingSession(options = {}) {
    await this.ensureInitialized();
    const busId = String(options.busId || "BUS-01").toUpperCase();
    const busState = await this.getOrCreateBusState(busId);
    const { routeId, lat, lng, accuracy } = options;

    let assignedRoute = null;
    if (routeId) {
      assignedRoute = await this.routeStore.getById(routeId);
      if (!assignedRoute) {
        return {
          error: "Selected bus route not found",
          status: 404
        };
      }
    } else if (busState.session.routeId) {
      assignedRoute = await this.routeStore.getById(busState.session.routeId);
    } else {
      assignedRoute = await this.routeStore.getActive();
    }

    if (!assignedRoute) {
      return {
        error: "Please select a bus route before starting tracking.",
        status: 400
      };
    }

    // Strict route check: Conductor must be inside or sufficiently close to the route
    if (typeof lat === "number" && typeof lng === "number") {
      const validation = routeValidator.validatePointOnRoute(lat, lng, assignedRoute.geometry, {
        accuracy,
        toleranceMeters: this.getToleranceMeters()
      });
      if (!validation.isWithinRoute) {
        return {
          error: "You are outside the selected bus route. Move to the route to start tracking.",
          status: 403,
          distanceMeters: validation.distanceMeters,
          effectiveToleranceMeters: validation.effectiveTolerance,
          routeId: assignedRoute.id,
          routeName: assignedRoute.name,
          busId
        };
      }
    }

    // Activate selected route in D1
    const activatedRoute = await this.routeStore.setActive(assignedRoute.id);
    const routeToUse = activatedRoute || assignedRoute;

    const now = Date.now();
    const newSessionId = "session_" + busId + "_" + now;

    busState.session = {
      id: newSessionId,
      busId,
      status: "running",
      startTime: now,
      stopTime: null,
      routeId: routeToUse.id,
      routeName: routeToUse.name,
      isOffRoute: false,
      offRouteCount: 0,
      history: []
    };
    busState.mapMatchState = null;
    this.activeBusId = busId;

    await Promise.all([
      this.ctx.storage.put("activeBusId", busId),
      this.persistMapMatchStates(),
      this.env.DB.batch([
        this.env.DB.prepare(
          `INSERT INTO tracking_sessions (
            id, bus_id, route_id, route_name, status, is_off_route, off_route_count,
            distance_traveled_km, start_time, stop_time, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'running', 0, 0, 0, ?, NULL, ?, ?)`
        ).bind(newSessionId, busId, routeToUse.id, routeToUse.name, now, now, now),
        this.env.DB.prepare(
          `UPDATE buses SET active_session_id = ?, status = 'live', is_off_route = 0, updated_at = ?
           WHERE id = ?`
        ).bind(newSessionId, now, busId)
      ])
    ]);

    this.broadcast("session_started", {
      busId,
      sessionId: newSessionId,
      routeId: routeToUse.id,
      routeName: routeToUse.name,
      timestamp: now
    });
    this.broadcast("route_activated", routeToUse);
    this.broadcast("buses_update", await this.getAvailableBusesSummary());

    return {
      id: newSessionId,
      busId,
      routeId: routeToUse.id,
      routeName: routeToUse.name,
      startTime: now,
      status: "running"
    };
  }

  async stopActiveTrackingSession(options = {}) {
    await this.ensureInitialized();
    const activeState = this.getActiveBusState();
    const busId = String(
      options.busId || options.id || (activeState && activeState.busId) || "BUS-01"
    ).toUpperCase();
    const busState = await this.getOrCreateBusState(busId);
    const now = Date.now();

    busState.session.status = "stopped";
    busState.session.stopTime = now;
    busState.mapMatchState = null;
    if (busState.latestLocation) {
      busState.latestLocation.status = "stopped";
      busState.latestLocation.sessionStatus = "stopped";
    }
    this.activeBusId = busId;

    await Promise.all([
      this.ctx.storage.put("activeBusId", busId),
      this.persistMapMatchStates(),
      this.env.DB.batch([
        this.env.DB.prepare(
          `UPDATE tracking_sessions SET status = 'stopped', stop_time = ?, updated_at = ?
           WHERE id = ?`
        ).bind(now, now, busState.session.id),
        this.env.DB.prepare(
          `UPDATE buses SET status = 'stopped', updated_at = ? WHERE id = ?`
        ).bind(now, busId)
      ])
    ]);

    this.broadcast("session_stopped", {
      busId,
      sessionId: busState.session.id,
      routeId: busState.session.routeId,
      routeName: busState.session.routeName,
      timestamp: now,
      historyCount: busState.session.history.length
    });
    this.broadcast("buses_update", await this.getAvailableBusesSummary());

    return {
      busId,
      id: busState.session.id,
      stopTime: now,
      completedPoints: busState.session.history.length
    };
  }

  async clearHistory(options = {}) {
    await this.ensureInitialized();
    const activeState = this.getActiveBusState();
    const busId = String(
      options.busId || (activeState && activeState.busId) || "BUS-01"
    ).toUpperCase();
    const busState = await this.getOrCreateBusState(busId);
    const now = Date.now();

    busState.session.history = [];

    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM location_history WHERE session_id = ?").bind(
        busState.session.id
      ),
      this.env.DB.prepare(
        "UPDATE tracking_sessions SET distance_traveled_km = 0, updated_at = ? WHERE id = ?"
      ).bind(now, busState.session.id)
    ]);

    this.broadcast("history_cleared", { sessionId: busState.session.id, busId });
    return { status: "success", message: "Route history cleared" };
  }

  // ----------------------------------------------------
  // Core GPS Location Processing
  // ----------------------------------------------------
  async processLocationUpdate(body = {}) {
    await this.ensureInitialized();
    const {
      lat,
      lng,
      accuracy,
      speed,
      heading,
      busId: rawBusId,
      source,
      timestamp,
      startSession,
      routeId
    } = body;

    const activeState = this.getActiveBusState();
    const busId = String(
      rawBusId ||
        (activeState && activeState.latestLocation && activeState.latestLocation.busId) ||
        "BUS-01"
    ).toUpperCase();
    const busState = await this.getOrCreateBusState(busId);

    // Strict coordinate validation
    if (
      typeof lat !== "number" ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      typeof lng !== "number" ||
      !Number.isFinite(lng) ||
      lng < -180 ||
      lng > 180 ||
      (lat === 0 && lng === 0) ||
      (accuracy !== undefined &&
        (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0))
    ) {
      return { error: "Invalid GPS coordinates", status: 400 };
    }

    // Determine assigned bus route
    const activeFallback = await this.routeStore.getActive();
    const effectiveRouteId =
      routeId ||
      busState.session.routeId ||
      (activeState && activeState.session.routeId) ||
      (activeFallback ? activeFallback.id : null);

    const route = effectiveRouteId
      ? await this.routeStore.getById(effectiveRouteId)
      : activeFallback;

    if (!route) {
      return { error: "No bus route selected. Please select a route.", status: 400 };
    }

    // Auto-start session if requested and none is currently active
    if (startSession && busState.session.status !== "running") {
      const startRes = await this.startNewTrackingSession({
        busId,
        routeId: route.id,
        lat,
        lng,
        accuracy
      });
      if (startRes.error) {
        return { error: startRes.error, status: startRes.status || 403, data: startRes };
      }
    }

    const now = Date.now();
    const mapMatch = mapMatcher.matchPointToRoute(lat, lng, route.geometry, {
      accuracy,
      speed,
      heading,
      timestamp: timestamp || now,
      toleranceMeters: this.getToleranceMeters(),
      prevMatch: busState.mapMatchState
    });

    // 1. CONDUCTOR IS OFF-ROUTE: Shield coordinates immediately
    if (!mapMatch.isWithinRoute) {
      busState.session.isOffRoute = true;
      busState.session.offRouteCount = (busState.session.offRouteCount || 0) + 1;
      this.activeBusId = busId;

      busState.latestLocation = {
        isOffRoute: true,
        status: "off_route",
        busId,
        routeId: route.id,
        routeName: route.name,
        distanceToRouteMeters: mapMatch.distanceMeters,
        effectiveToleranceMeters: mapMatch.effectiveTolerance,
        updatedAt: now,
        sessionId: busState.session.id
      };

      // Never persist off-route lat/lng to D1
      await Promise.all([
        this.ctx.storage.put("activeBusId", busId),
        this.env.DB.batch([
          this.env.DB.prepare(
            `UPDATE buses SET
              status = 'off_route', is_off_route = 1,
              last_lat = NULL, last_lng = NULL, last_raw_lat = NULL, last_raw_lng = NULL,
              last_distance_to_route_m = ?, last_effective_tolerance_m = ?,
              last_updated_at = ?, updated_at = ?
             WHERE id = ?`
          ).bind(mapMatch.distanceMeters, mapMatch.effectiveTolerance, now, now, busId),
          this.env.DB.prepare(
            `UPDATE tracking_sessions SET
              is_off_route = 1, off_route_count = ?, updated_at = ?
             WHERE id = ?`
          ).bind(busState.session.offRouteCount, now, busState.session.id)
        ])
      ]);

      this.broadcast("bus_off_route", {
        busId,
        routeId: route.id,
        routeName: route.name,
        status: "off_route",
        message: `Bus ${busId} is currently off route (Location unavailable)`,
        distanceToRouteMeters: mapMatch.distanceMeters,
        effectiveToleranceMeters: mapMatch.effectiveTolerance,
        timestamp: now
      });
      this.broadcast("buses_update", await this.getAvailableBusesSummary());

      return {
        status: 200,
        data: {
          status: "off_route",
          isOffRoute: true,
          message: "You are outside the selected bus route. Location publishing paused.",
          distanceToRouteMeters: mapMatch.distanceMeters,
          effectiveToleranceMeters: mapMatch.effectiveTolerance,
          routeName: route.name,
          routeId: route.id,
          sessionId: busState.session.id,
          busId
        }
      };
    }

    // 2. CONDUCTOR IS ON-ROUTE: Resume publishing to passengers
    busState.session.isOffRoute = false;
    this.activeBusId = busId;

    busState.mapMatchState = {
      segmentIndex: mapMatch.segmentIndex,
      matchedLat: mapMatch.matchedLat,
      matchedLng: mapMatch.matchedLng,
      matchedHeading: mapMatch.matchedHeading,
      timestamp: now
    };

    const computedHeading = mapMatch.matchedHeading;
    let computedSpeed =
      typeof speed === "number" && !isNaN(speed) && speed >= 0 ? Math.round(speed) : null;

    const prevLoc = busState.latestLocation;
    if (prevLoc && !prevLoc.isOffRoute && prevLoc.lat) {
      const distKm = getDistanceKm(
        prevLoc.lat,
        prevLoc.lng,
        mapMatch.matchedLat,
        mapMatch.matchedLng
      );
      const timeSec = Math.max((now - prevLoc.updatedAt) / 1000, 0.5);

      if (computedSpeed === null && distKm > 0.002) {
        computedSpeed = Math.round(distKm / (timeSec / 3600));
        if (computedSpeed > 140) computedSpeed = 140;
      }
    }
    if (computedSpeed === null) computedSpeed = 0;

    const locationPayload = {
      lat: mapMatch.matchedLat,
      lng: mapMatch.matchedLng,
      rawLat: Number(lat.toFixed(6)),
      rawLng: Number(lng.toFixed(6)),
      accuracy: accuracy !== undefined ? Math.round(accuracy) : null,
      speed: computedSpeed,
      heading: computedHeading,
      busId,
      source: source || "conductor_mobile",
      updatedAt: now,
      clientTimestamp: timestamp || now,
      sessionId: busState.session.id,
      sessionStatus: busState.session.status,
      routeId: route.id,
      routeName: route.name,
      isOffRoute: false,
      distanceToRouteMeters: mapMatch.distanceMeters,
      effectiveToleranceMeters: mapMatch.effectiveTolerance,
      segmentIndex: mapMatch.segmentIndex
    };

    busState.latestLocation = locationPayload;

    let insertedPoint = false;
    let trimmedHistory = false;

    if (busState.session.status === "running") {
      const history = busState.session.history;
      const lastPoint = history[history.length - 1];
      let isDuplicate = false;

      if (lastPoint) {
        const distM = getDistanceKm(lastPoint.lat, lastPoint.lng, lat, lng) * 1000;
        if (distM < 0.5 && now - lastPoint.timestamp < 1000) {
          isDuplicate = true;
        }
      }

      if (!isDuplicate) {
        history.push({
          lat: locationPayload.lat,
          lng: locationPayload.lng,
          speed: computedSpeed,
          heading: computedHeading,
          timestamp: now
        });
        insertedPoint = true;

        if (history.length > MAX_SESSION_HISTORY) {
          history.shift();
          trimmedHistory = true;
        }
      }
    }

    const distanceKm = getSessionDistanceKm(busState.session.history);

    // Broadcast immediately before awaiting secondary D1 writes for minimum latency
    this.broadcast("location_update", {
      ...locationPayload,
      distanceTraveledKm: distanceKm,
      sessionDistanceKm: distanceKm,
      sessionStatus: busState.session.status
    });

    const busStatusDb = busState.session.status === "running" ? "live" : "stopped";
    const dbOps = [
      this.env.DB.prepare(
        `UPDATE buses SET
          status = ?, is_off_route = 0,
          last_lat = ?, last_lng = ?, last_raw_lat = ?, last_raw_lng = ?,
          last_accuracy = ?, last_speed = ?, last_heading = ?,
          last_distance_to_route_m = ?, last_effective_tolerance_m = ?,
          last_segment_index = ?, last_source = ?, last_client_timestamp = ?,
          last_updated_at = ?, updated_at = ?
         WHERE id = ?`
      ).bind(
        busStatusDb,
        locationPayload.lat,
        locationPayload.lng,
        locationPayload.rawLat,
        locationPayload.rawLng,
        locationPayload.accuracy,
        locationPayload.speed,
        locationPayload.heading,
        locationPayload.distanceToRouteMeters,
        locationPayload.effectiveToleranceMeters,
        locationPayload.segmentIndex,
        locationPayload.source,
        locationPayload.clientTimestamp,
        now,
        now,
        busId
      )
    ];

    if (busState.session.status === "running") {
      dbOps.push(
        this.env.DB.prepare(
          `UPDATE tracking_sessions SET
            is_off_route = 0, distance_traveled_km = ?, updated_at = ?
           WHERE id = ?`
        ).bind(distanceKm, now, busState.session.id)
      );
    }

    if (insertedPoint) {
      dbOps.push(
        this.env.DB.prepare(
          `INSERT INTO location_history (session_id, bus_id, lat, lng, speed, heading, timestamp)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          busState.session.id,
          busId,
          locationPayload.lat,
          locationPayload.lng,
          computedSpeed,
          computedHeading,
          now
        )
      );
      if (trimmedHistory) {
        dbOps.push(
          this.env.DB.prepare(
            `DELETE FROM location_history
             WHERE id IN (
               SELECT id FROM location_history
               WHERE session_id = ?
               ORDER BY timestamp ASC, id ASC
               LIMIT 1
             )`
          ).bind(busState.session.id)
        );
      }
    }

    await Promise.all([
      this.ctx.storage.put("activeBusId", busId),
      this.persistMapMatchStates(),
      this.env.DB.batch(dbOps)
    ]);

    this.broadcast("buses_update", await this.getAvailableBusesSummary());

    return {
      status: 200,
      data: {
        status: "success",
        isOffRoute: false,
        message: "Location updated",
        serverTime: now,
        lat: locationPayload.lat,
        lng: locationPayload.lng,
        speed: computedSpeed,
        distanceTraveledKm: distanceKm,
        distanceToRouteMeters: mapMatch.distanceMeters,
        effectiveToleranceMeters: mapMatch.effectiveTolerance,
        sessionStatus: busState.session.status,
        sessionId: busState.session.id,
        routeId: route.id,
        routeName: route.name,
        busId
      }
    };
  }

  // ----------------------------------------------------
  // Query Methods for REST Endpoints
  // ----------------------------------------------------
  async getLocation(reqBusId = null) {
    await this.ensureInitialized();
    const activeState = this.getActiveBusState();
    const targetBusId = reqBusId
      ? String(reqBusId).toUpperCase()
      : activeState && activeState.latestLocation
      ? activeState.busId
      : "BUS-01";
    const busState = await this.getOrCreateBusState(targetBusId);
    const targetLoc = busState.latestLocation;
    const targetSession = busState.session;

    if (!targetLoc) {
      return {
        busId: busState.busId,
        hasLocation: false,
        isOffRoute: false,
        sessionStatus: targetSession.status,
        sessionId: targetSession.id,
        history: []
      };
    }

    // Never expose off-route coordinates to passengers!
    if (targetLoc.isOffRoute) {
      return {
        busId: busState.busId,
        hasLocation: false,
        isOffRoute: true,
        status: "off_route",
        message: `Bus ${busState.busId} is currently off route (Location unavailable)`,
        routeId: targetLoc.routeId,
        routeName: targetLoc.routeName,
        sessionId: targetSession.id,
        sessionStatus: targetSession.status,
        history: []
      };
    }

    const now = Date.now();
    const ageSeconds = Math.round((now - targetLoc.updatedAt) / 1000);

    let connectionStatus = "online";
    if (targetSession.status === "stopped") {
      connectionStatus = "stopped";
    } else if (ageSeconds > 90) {
      connectionStatus = "offline";
    } else if (ageSeconds > 25) {
      connectionStatus = "stale";
    }

    return {
      ...targetLoc,
      hasLocation: true,
      isOffRoute: false,
      serverTime: now,
      ageSeconds,
      status: connectionStatus,
      isStale: connectionStatus === "stale",
      isOffline: connectionStatus === "offline",
      distanceTraveledKm: getSessionDistanceKm(targetSession.history),
      sessionId: targetSession.id,
      sessionStatus: targetSession.status,
      history: targetSession.history
    };
  }

  async getStatus() {
    await this.ensureInitialized();
    const activeState = this.getActiveBusState();
    const latestLoc = activeState ? activeState.latestLocation : null;
    const activeSession = activeState ? activeState.session : null;

    return {
      status: "ok",
      hasActiveBus: Boolean(latestLoc),
      sessionStatus: activeSession ? activeSession.status : "stopped",
      sessionId: activeSession ? activeSession.id : null,
      historyPoints: activeSession ? activeSession.history.length : 0,
      lastUpdateAgeSeconds: latestLoc ? Math.round((Date.now() - latestLoc.updatedAt) / 1000) : null,
      connectedClients: this.ctx.getWebSockets().length
    };
  }
}
