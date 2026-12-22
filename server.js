/**
 * Cloudflare Worker Entry Point (Express.js + Durable Objects + D1 + Static Assets + Auth/RBAC)
 *
 * - Express.js handles all REST API & Auth routes via Cloudflare's `httpServerHandler` bridge.
 * - BusTrackerHub Durable Object handles authenticated WebSockets & shared live tracking state.
 * - Cloudflare D1 persists routes, bus_stops, buses, tracking_sessions, location_history,
 *   users, conductors, sessions, otp_verifications, password_reset_tokens, and auth_rate_limits.
 * - Cloudflare Workers Static Assets serves auth pages, track.html, conductor.html,
 *   route-editor.html, admin-conductors.html, bus.png, and realtime.js.
 */

import http from "node:http";
import express from "express";
import cors from "cors";
import { httpServerHandler } from "cloudflare:node";
import { env } from "cloudflare:workers";
import { createRouteStore } from "./routeStore.js";
import { BusTrackerHub } from "./trackerHub.js";
import {
  buildClearSessionCookie,
  checkCsrfOrigin,
  createAuthService,
  getClientIp,
  getSessionFromCookieHeader,
  isHttpsRequest,
  revokeSessionByCookie
} from "./authService.js";
import { timingSafeEqual } from "./authCrypto.js";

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

function getAuthService(bindings = env) {
  return createAuthService(bindings);
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function getReqMeta(req) {
  return {
    ip: getClientIp(req.headers),
    userAgent: req.headers["user-agent"] || null,
    secure: isHttpsRequest(req.originalUrl || req.url, req.headers)
  };
}

function hasValidGpsApiKey(req, body = {}) {
  const gpsApiKey = env.GPS_API_KEY || "";
  if (!gpsApiKey) return false;
  const headerKey = String(req.headers["x-api-key"] || "");
  const authHeader = String(req.headers["authorization"] || "");
  const bearerKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  const bodyKey = String(body.apiKey || "");

  return (
    (headerKey && timingSafeEqual(headerKey, gpsApiKey)) ||
    (bearerKey && timingSafeEqual(bearerKey, gpsApiKey)) ||
    (bodyKey && timingSafeEqual(bodyKey, gpsApiKey))
  );
}

// ----------------------------------------------------
// Express.js API Application
// ----------------------------------------------------
const app = express();

app.use(
  cors({
    origin: true,
    credentials: true
  })
);
app.use(express.json({ limit: "2mb" }));

// Security response headers on all API routes
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});

// CSRF protection for browser-originated state-changing requests
app.use((req, res, next) => {
  const reqUrl = `http://${req.headers.host || "localhost"}${req.originalUrl || req.url}`;
  if (!checkCsrfOrigin(req.method, req.headers, reqUrl)) {
    return res.status(403).json({ error: "CSRF validation failed: cross-site request blocked." });
  }
  next();
});

// ----------------------------------------------------
// Authentication & RBAC Middleware
// ----------------------------------------------------
async function loadAuth(req) {
  if (req._authLoaded) return req.auth;
  req._authLoaded = true;
  req.auth = await getSessionFromCookieHeader(env, req.headers.cookie || "");
  return req.auth;
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const auth = await loadAuth(req);
  if (!auth) {
    return res.status(401).json({ error: "Authentication required." });
  }
  req.user = auth.user;
  req.sessionId = auth.sessionId;
  next();
});

function requireRoles(...allowedRoles) {
  return asyncHandler(async (req, res, next) => {
    const auth = await loadAuth(req);
    if (!auth) {
      return res.status(401).json({ error: "Authentication required." });
    }
    if (!allowedRoles.includes(auth.user.role)) {
      return res.status(403).json({ error: "Forbidden: Insufficient permissions." });
    }
    req.user = auth.user;
    req.sessionId = auth.sessionId;
    next();
  });
}

// ----------------------------------------------------
// Authentication Endpoints (`/api/auth/*`)
// ----------------------------------------------------

// Provider configuration status (returns booleans & missing key names only — never secret values)
app.get("/api/auth/providers-status", (req, res) => {
  res.json(getAuthService().getConfigStatus());
});

// One-time admin bootstrap (disabled unless ADMIN_BOOTSTRAP_SECRET is configured AND no admin exists)
app.post(
  "/api/auth/bootstrap-admin",
  asyncHandler(async (req, res) => {
    const result = await getAuthService().bootstrapAdmin(req.body || {});
    res.status(result.status).json(result.body);
  })
);

// Passenger registration (validates, checks duplicates, sends real Email + SMS OTPs)
app.post(
  "/api/auth/register",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().startPassengerRegistration(req.body || {}, meta.ip);
    res.status(result.status).json(result.body);
  })
);

// Resend Email or SMS OTP during registration
app.post(
  "/api/auth/register/resend",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().resendRegistrationOtp(req.body || {}, meta.ip);
    res.status(result.status).json(result.body);
  })
);

// Verify Email OTP
app.post(
  "/api/auth/register/verify-email",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().verifyRegistrationChannel("email", req.body || {}, meta);
    if (result.cookie) res.setHeader("Set-Cookie", result.cookie);
    res.status(result.status).json(result.body);
  })
);

// Verify Phone (SMS) OTP
app.post(
  "/api/auth/register/verify-phone",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().verifyRegistrationChannel("sms", req.body || {}, meta);
    if (result.cookie) res.setHeader("Set-Cookie", result.cookie);
    res.status(result.status).json(result.body);
  })
);

// Passenger login
app.post(
  "/api/auth/login",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().loginPassenger(req.body || {}, meta);
    if (result.cookie) res.setHeader("Set-Cookie", result.cookie);
    res.status(result.status).json(result.body);
  })
);

// Conductor / Authority login (separate endpoint, strict role & verification checks)
app.post(
  "/api/auth/conductor/login",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().loginConductorOrAdmin(req.body || {}, meta);
    if (result.cookie) res.setHeader("Set-Cookie", result.cookie);
    res.status(result.status).json(result.body);
  })
);

// Logout (revokes D1 session & clears HTTP-only cookie)
app.post(
  "/api/auth/logout",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    await revokeSessionByCookie(env, req.headers.cookie || "");
    res.setHeader("Set-Cookie", buildClearSessionCookie(meta.secure));
    res.json({ status: "success", message: "Logged out successfully." });
  })
);

// Current authenticated session info
app.get(
  "/api/auth/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ authenticated: true, user: req.user });
  })
);

// Conductor/Authority session validation
app.get(
  "/api/auth/conductor/session",
  requireRoles("conductor", "admin"),
  asyncHandler(async (req, res) => {
    res.json({ authenticated: true, user: req.user });
  })
);

// Forgot password: request real OTP
app.post(
  "/api/auth/forgot-password",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().requestPasswordReset(req.body || {}, meta.ip);
    res.status(result.status).json(result.body);
  })
);

// Verify password reset OTP -> returns single-use reset token
app.post(
  "/api/auth/forgot-password/verify",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().verifyPasswordResetOtp(req.body || {}, meta.ip);
    res.status(result.status).json(result.body);
  })
);

// Complete password reset (hashes password, invalidates token, revokes all sessions)
app.post(
  "/api/auth/reset-password",
  asyncHandler(async (req, res) => {
    const meta = getReqMeta(req);
    const result = await getAuthService().resetPassword(req.body || {}, meta.ip);
    res.status(result.status).json(result.body);
  })
);

// ----------------------------------------------------
// Admin Conductor Management Endpoints (`/api/admin/*`)
// ----------------------------------------------------
app.get(
  "/api/admin/conductors",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const conductors = await getAuthService().listConductors();
    res.json(conductors);
  })
);

app.post(
  "/api/admin/conductors",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const result = await getAuthService().createConductorAccount(req.body || {}, req.user);
    res.status(result.status).json(result.body);
  })
);

app.post(
  "/api/admin/conductors/:id/send-verification",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const result = await getAuthService().sendConductorVerificationOtps(req.params.id);
    res.status(result.status).json(result.body);
  })
);

app.post(
  "/api/admin/conductors/:id/verify-otp",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const result = await getAuthService().verifyConductorOtp(req.params.id, req.body || {});
    res.status(result.status).json(result.body);
  })
);

app.patch(
  "/api/admin/conductors/:id/status",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const isActive = Boolean((req.body || {}).isActive);
    const result = await getAuthService().setConductorActiveStatus(req.params.id, isActive);
    res.status(result.status).json(result.body);
  })
);

// ----------------------------------------------------
// Existing Bus Tracker APIs (Protected by RBAC, exact formats preserved)
// ----------------------------------------------------

// POST /start-session: Conductor or Admin begins a new tracking session
app.post(
  "/start-session",
  requireRoles("conductor", "admin"),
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

// POST /stop-session: Conductor or Admin stops tracking
app.post(
  "/stop-session",
  requireRoles("conductor", "admin"),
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

// GET /api/buses: Any authenticated user
app.get(
  "/api/buses",
  requireAuth,
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const buses = await hub.getAvailableBusesSummary();
    res.json(buses);
  })
);

// POST /clear-history: Conductor or Admin only
app.post(
  "/clear-history",
  requireRoles("conductor", "admin"),
  asyncHandler(async (req, res) => {
    const hub = getTrackerHub();
    const result = await hub.clearHistory(req.body || {});
    res.json(result);
  })
);

// ----------------------------------------------------
// Visual Route Planning & Road Drawing API (D1-backed)
// ----------------------------------------------------

// Admin-only road route calculation
app.post(
  "/api/routes/calculate",
  requireRoles("admin"),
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

// Read-only routes: Any authenticated user (passenger, conductor, admin)
app.get(
  "/api/routes",
  requireAuth,
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const routes = await routeStore.getAll();
    res.json(routes);
  })
);

// Get currently active route (must stay registered before /api/routes/:id)
app.get(
  "/api/routes/active",
  requireAuth,
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const active = await routeStore.getActive();
    res.json(active);
  })
);

// Get specific route by ID
app.get(
  "/api/routes/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const route = await routeStore.getById(req.params.id);
    if (!route) return res.status(404).json({ error: "Route not found" });
    res.json(route);
  })
);

// Route mutations: Admin only
app.post(
  "/api/routes",
  requireRoles("admin"),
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

app.put(
  "/api/routes/:id",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const updated = await routeStore.update(req.params.id, req.body || {});
    if (!updated) return res.status(404).json({ error: "Route not found" });
    await getTrackerHub().broadcastEvent("route_updated", updated);
    res.json(updated);
  })
);

app.delete(
  "/api/routes/:id",
  requireRoles("admin"),
  asyncHandler(async (req, res) => {
    const routeStore = getRouteStore();
    const deleted = await routeStore.delete(req.params.id);
    if (!deleted) return res.status(404).json({ error: "Route not found" });
    await getTrackerHub().broadcastEvent("route_deleted", { id: req.params.id });
    res.json({ status: "success", message: "Route deleted successfully" });
  })
);

app.post(
  "/api/routes/:id/activate",
  requireRoles("admin"),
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

// POST /update-location: Conductor/Admin session OR valid GPS_API_KEY
app.post(
  "/update-location",
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const apiKeyValid = hasValidGpsApiKey(req, body);

    if (!apiKeyValid) {
      const auth = await loadAuth(req);
      if (!auth) {
        return res.status(401).json({ error: "Authentication required." });
      }
      if (auth.user.role !== "conductor" && auth.user.role !== "admin") {
        return res.status(403).json({ error: "Forbidden: Conductor or admin authorization required." });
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

// GET /get-location: Any authenticated user
app.get(
  "/get-location",
  requireAuth,
  asyncHandler(async (req, res) => {
    const reqBusId = req.query.busId ? String(req.query.busId).toUpperCase() : null;
    const hub = getTrackerHub();
    const data = await hub.getLocation(reqBusId);
    res.json(data);
  })
);

// GET /api/status: Minimal ok for unauthenticated uptime checks, full stats when authenticated
app.get(
  "/api/status",
  asyncHandler(async (req, res) => {
    const auth = await loadAuth(req);
    if (!auth) {
      return res.json({ status: "ok" });
    }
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

// Public auth page aliases
const PUBLIC_PAGE_ALIASES = new Map([
  ["/login", "/login.html"],
  ["/register", "/register.html"],
  ["/forgot-password", "/forgot-password.html"],
  ["/conductor-login", "/conductor-login.html"]
]);

// Protected page rules (mapped to actual asset path + required roles)
const PROTECTED_PAGES = new Map([
  ["/", { asset: "/track.html", roles: ["passenger", "conductor", "admin"], loginRedirect: "/login" }],
  ["/track.html", { asset: "/track.html", roles: ["passenger", "conductor", "admin"], loginRedirect: "/login" }],
  ["/conductor.html", { asset: "/conductor.html", roles: ["conductor", "admin"], loginRedirect: "/conductor-login" }],
  ["/route-editor.html", { asset: "/route-editor.html", roles: ["admin"], loginRedirect: "/conductor-login" }],
  ["/routes", { asset: "/route-editor.html", roles: ["admin"], loginRedirect: "/conductor-login" }],
  ["/routes.html", { asset: "/route-editor.html", roles: ["admin"], loginRedirect: "/conductor-login" }],
  ["/admin-conductors.html", { asset: "/admin-conductors.html", roles: ["admin"], loginRedirect: "/conductor-login" }]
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

async function fetchAssetPath(request, workerEnv, targetPath) {
  const targetUrl = new URL(request.url);
  targetUrl.pathname = targetPath;
  const assetReq = new Request(targetUrl.toString(), {
    method: request.method,
    headers: request.headers
  });
  const res = await workerEnv.ASSETS.fetch(assetReq);
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("Location");
    if (loc) {
      return workerEnv.ASSETS.fetch(new Request(new URL(loc, targetUrl).toString(), request));
    }
  }
  return res;
}

export default {
  async fetch(request, workerEnv, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // 1. Authenticated WebSocket upgrade -> BusTrackerHub Durable Object
    if (
      pathname === "/ws" ||
      (pathname.startsWith("/socket.io") &&
        (request.headers.get("Upgrade") || "").toLowerCase() === "websocket")
    ) {
      const auth = await getSessionFromCookieHeader(workerEnv, request.headers.get("cookie") || "");
      if (!auth) {
        return new Response(JSON.stringify({ error: "Authentication required" }), {
          status: 401,
          headers: { "Content-Type": "application/json" }
        });
      }

      // Strip any client-spoofed x-auth-* headers and attach Worker-verified identity
      const headers = new Headers(request.headers);
      headers.delete("x-auth-user-id");
      headers.delete("x-auth-role");
      headers.delete("x-auth-bus-id");
      headers.set("x-auth-user-id", auth.user.id);
      headers.set("x-auth-role", auth.user.role);
      if (auth.user.assignedBusId) {
        headers.set("x-auth-bus-id", auth.user.assignedBusId);
      }

      const authedReq = new Request(request.url, { method: request.method, headers });
      const hub = getTrackerHub(workerEnv);
      return hub.fetch(authedReq);
    }

    // 2. REST API requests -> Express.js via httpServerHandler
    if (isApiPath(pathname)) {
      return expressHandler.fetch(request, workerEnv, ctx);
    }

    // 3. Public auth page aliases
    if (PUBLIC_PAGE_ALIASES.has(pathname) && workerEnv.ASSETS) {
      return fetchAssetPath(request, workerEnv, PUBLIC_PAGE_ALIASES.get(pathname));
    }

    // 4. Protected HTML pages with server-side session & role enforcement
    if (PROTECTED_PAGES.has(pathname) && workerEnv.ASSETS) {
      const rule = PROTECTED_PAGES.get(pathname);
      const auth = await getSessionFromCookieHeader(workerEnv, request.headers.get("cookie") || "");
      if (!auth) {
        return Response.redirect(new URL(rule.loginRedirect, request.url).toString(), 302);
      }
      if (!rule.roles.includes(auth.user.role)) {
        return new Response(
          `<!DOCTYPE html><html><head><meta charset="utf-8"><title>403 Forbidden</title></head><body style="font-family:system-ui,sans-serif;background:#071120;color:#e6f4ff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;"><div style="text-align:center;max-width:420px;padding:32px;border:1px solid rgba(0,229,255,0.3);border-radius:16px;background:rgba(12,26,48,0.85);"><h1 style="color:#ff6b6b;margin:0 0 8px;">403 — Access Denied</h1><p style="color:#9eb9d4;font-size:14px;margin:0 0 20px;">You do not have permission to view this page.</p><a href="/track.html" style="display:inline-block;padding:10px 20px;border-radius:10px;background:linear-gradient(135deg,#00c6ff,#00e5a0);color:#04121f;font-weight:700;text-decoration:none;">Return to Live Map</a></div></body></html>`,
          { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }
      return fetchAssetPath(request, workerEnv, rule.asset);
    }

    // 5. Other public static assets (auth.css, auth.js, radar-bg.js, bus.png, realtime.js, *.html auth pages)
    if (workerEnv.ASSETS) {
      return workerEnv.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  }
};
