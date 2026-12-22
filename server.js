/**
 * Cloudflare Worker Entry Point (Express.js + Durable Objects + D1 + Static Assets)
 *
 * - Express.js handles all REST API routes via Cloudflare's `httpServerHandler` bridge.
 * - BusTrackerHub Durable Object handles persistent WebSockets & shared live tracking state.
 * - Cloudflare D1 persists routes, bus_stops, buses, tracking_sessions, location_history, and users.
 * - Cloudflare Workers Static Assets serves track.html, conductor.html, route-editor.html, bus.png, realtime.js.
 */

import http from "node:http";
import express from "express";
import cors from "cors";
import { httpServerHandler } from "cloudflare:node";
import { env } from "cloudflare:workers";
import { createRouteStore } from "./routeStore.js";
import { BusTrackerHub } from "./trackerHub.js";

// Re-export Durable Object class required by Wrangler binding
export { BusTrackerHub };

const TRACKER_HUB_NAME = "global-bus-tracker";

function getTrackerHub(bindings = env) {
  const id = bindings.TRACKER_HUB.idFromName(TRACKER_HUB_NAME);
  return bindings.TRACKER_HUB.get(id);
}

function getRouteStore(bindings = env) {
  return createRouteStore(bindings.DB);
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// ----------------------------------------------------
// Express.js API Application
// ----------------------------------------------------
const app = express();

app.use(cors());
app.use(express.json({ limit: "2mb" }));

// POST /start-session: Conductor begins a new tracking session
app.post(
  "/start-session",
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const result = await hub.startNewTrackingSession(req.body || {});
    if (result.error) {
      return res.status(result.status || 400).json(result);
    }
    res.json({
      status: "success",
      message: "Tracking session started on route",
      sessionId: result.id,
      routeId: result.routeId,
      routeName: result.routeName,
      startTime: result.startTime
    });
  })
);

// POST /stop-session: Conductor stops tracking, keeping completed route
app.post(
  "/stop-session",
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const session = await hub.stopActiveTrackingSession(req.body || {});
    res.json({
      status: "success",
      message: "Tracking session stopped",
      busId: session.busId,
      sessionId: session.id,
      stopTime: session.stopTime,
      completedPoints: session.completedPoints
    });
  })
);

// GET /api/buses: Return list of all available buses with their routes and live status
app.get(
  "/api/buses",
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const buses = await hub.getAvailableBusesSummary();
    res.json(buses);
  })
);

// POST /clear-history: Reset route history
app.post(
  "/clear-history",
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const result = await hub.clearHistory(req.body || {});
    res.json(result);
  })
);

// ----------------------------------------------------
// Visual Route Planning & Road Drawing API (D1-backed)
// ----------------------------------------------------

// Calculate road-following route from waypoints via OSRM
app.post(
  "/api/routes/calculate",
  asyncHandler(async (req, res) => {
    const { waypoints } = req.body || {};
    if (!waypoints || !Array.isArray(waypoints) || waypoints.length < 2) {
      return res
        .status(400)
        .json({ error: "At least 2 waypoints are required to calculate a road route." });
    }
    const routeStore = getRouteStore();
    const result = await routeStore.calculateRoadRoute(waypoints);
    res.json(result);
  })
);

// List all saved routes
app.get(
  "/api/routes",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const routes = await routeStore.getAll();
    res.json(routes);
  })
);

// Get currently active route (must stay registered before /api/routes/:id)
app.get(
  "/api/routes/active",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const active = await routeStore.getActive();
    res.json(active);
  })
);

// Get specific route by ID
app.get(
  "/api/routes/:id",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const route = await routeStore.getById(req.params.id);
    if (!route) return res.status(404).json({ error: "Route not found" });
    res.json(route);
  })
);

// Create and save a new route
app.post(
  "/api/routes",
  asyncHandler(async (req, res) => {
    const routeData = req.body || {};
    if (!routeData.waypoints || routeData.waypoints.length < 2) {
      return res
        .status(400)
        .json({ error: "A valid route requires at least 2 points (Start and Destination)." });
    }
    const routeStore = getRouteStore();
    const saved = await routeStore.create(routeData);
    await getTrackerHub().broadcastEvent("route_created", saved);
    res.status(201).json(saved);
  })
);

// Update an existing route
app.put(
  "/api/routes/:id",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const updated = await routeStore.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: "Route not found" });
    await getTrackerHub().broadcastEvent("route_updated", updated);
    res.json(updated);
  })
);

// Delete a route
app.delete(
  "/api/routes/:id",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const deleted = await routeStore.delete(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Route not found" });
    await getTrackerHub().broadcastEvent("route_deleted", { id: req.params.id });
    res.json({ status: "success", message: "Route deleted successfully" });
  })
);

// Activate a route for live tracking
app.post(
  "/api/routes/:id/activate",
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const activated = await routeStore.setActive(req.params.id);
    if (!activated) return res.status(404).json({ error: "Route not found" });
    await getTrackerHub().broadcastEvent("route_activated", activated);
    res.json({ status: "success", route: activated });
  })
);

// ----------------------------------------------------
// Live GPS Telemetry & Status Endpoints
// ----------------------------------------------------

// POST /update-location: Receives live GPS from conductor phone/laptop browser
app.post(
  "/update-location",
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const gpsApiKey = env.GPS_API_KEY || "";

    if (gpsApiKey) {
      const headerKey = req.headers["x-api-key"] || "";
      const authHeader = req.headers["authorization"] || "";
      const bearerKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const bodyKey = body.apiKey || "";

      if (headerKey !== gpsApiKey && bearerKey !== gpsApiKey && bodyKey !== gpsApiKey) {
        return res.status(401).json({ error: "Unauthorized: Invalid GPS API key" });
      }
    }

    const hub = getTrackerHub();
    const result = await hub.processLocationUpdate(body);
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }

    res.json(result.data);
  })
);

// GET /get-location: Polling fallback and initial state query
app.get(
  "/get-location",
  asyncHandler(async (req, res) => {
    const reqBusId = req.query.busId ? String(req.query.busId).toUpperCase() : null;
    const hub = getTrackerHub();
    const data = await hub.getLocation(reqBusId);
    res.json(data);
  })
);

// GET /api/status: Health check
app.get(
  "/api/status",
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const status = await hub.getStatus();
    res.json(status);
  })
);

// JSON error handler
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }
  console.error("Worker Express Error:", err);
  res.status(500).json({ error: "Internal server error" });
});

// ----------------------------------------------------
// Cloudflare Workers Virtual HTTP Bridge (No TCP socket)
// ----------------------------------------------------
const INTERNAL_PORT = 8080;
const server = http.createServer(app);
server.listen(INTERNAL_PORT);
const expressHandler = httpServerHandler({ port: INTERNAL_PORT });

// Page alias mappings served from Cloudflare Workers Static Assets (`./public`)
const STATIC_ALIASES = new Map([
  ["/", "/track.html"],
  ["/routes", "/route-editor.html"],
  ["/routes.html", "/route-editor.html"]
]);

function isApiPath(pathname) {
  return (
    pathname.startsWith("/api/") ||
    pathname === "/start-session" ||
    pathname === "/stop-session" ||
    pathname === "/update-location" ||
    pathname === "/get-location" ||
    pathname === "/clear-history"
  );
}

export default {
  async fetch(request, workerEnv, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. WebSocket upgrade requests -> BusTrackerHub Durable Object
    if (
      pathname === "/ws" ||
      (pathname.startsWith("/socket.io") &&
        (request.headers.get("Upgrade") || "").toLowerCase() === "websocket")
    ) {
      const hub = getTrackerHub(workerEnv);
      return hub.fetch(request);
    }

    // 2. REST API requests -> Express.js via httpServerHandler
    if (isApiPath(pathname)) {
      return expressHandler.fetch(request, workerEnv, ctx);
    }

    // 3. Static asset aliases -> Cloudflare Workers Static Assets binding
    if (STATIC_ALIASES.has(pathname) && workerEnv.ASSETS) {
      const targetUrl = new URL(request.url);
      targetUrl.pathname = STATIC_ALIASES.get(pathname);
      const assetReq = new Request(targetUrl.toString(), {
        method: request.method,
        headers: request.headers
      });
      const res = await workerEnv.ASSETS.fetch(assetReq);
      // Avoid 307 redirects stripping route alias behavior if Workers returns redirect
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("Location");
        if (loc) {
          return workerEnv.ASSETS.fetch(new Request(new URL(loc, targetUrl).toString(), request));
        }
      }
      return res;
    }

    // 4. All other static files (track.html, conductor.html, route-editor.html, bus.png, realtime.js)
    if (workerEnv.ASSETS) {
      return workerEnv.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};
