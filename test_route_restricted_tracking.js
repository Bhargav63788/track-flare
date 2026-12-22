const BASE_URL = (process.env.TEST_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const WS_URL = BASE_URL.replace(/^http/i, "ws") + "/ws";

async function request(method, path, body = null) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const raw = await res.text();
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  return { status: res.status, data, raw };
}

function createWsClient() {
  const listeners = new Map();
  const ws = new WebSocket(WS_URL);
  ws.addEventListener("message", (evt) => {
    try {
      const msg = JSON.parse(evt.data);
      const handlers = listeners.get(msg.event);
      if (handlers) for (const fn of handlers) fn(msg.data);
    } catch {
      // ignore
    }
  });
  return {
    ws,
    ready: new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("WebSocket connect timeout")), 5000);
      ws.addEventListener("open", () => {
        clearTimeout(t);
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    }),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    close() {
      ws.close();
    }
  };
}

async function runTests() {
  console.log("=========================================================");
  console.log("🧪 TESTING ROUTE-RESTRICTED REAL-TIME BUS TRACKING");
  console.log(`🎯 Target: ${BASE_URL}`);
  console.log("=========================================================\n");

  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${message}`);
      failed++;
    }
  }

  const socketEvents = {
    locationUpdates: [],
    offRouteEvents: [],
    sessionStarts: [],
    sessionStops: [],
    routeActivations: []
  };

  let passengerSocket = null;
  try {
    passengerSocket = createWsClient();
    passengerSocket.on("location_update", (data) => socketEvents.locationUpdates.push(data));
    passengerSocket.on("bus_off_route", (data) => socketEvents.offRouteEvents.push(data));
    passengerSocket.on("session_started", (data) => socketEvents.sessionStarts.push(data));
    passengerSocket.on("session_stopped", (data) => socketEvents.sessionStops.push(data));
    passengerSocket.on("route_activated", (data) => socketEvents.routeActivations.push(data));

    await passengerSocket.ready;
    console.log("ℹ️ Passenger WebSocket client connected successfully\n");

    // Step 1
    console.log("--- 1. Route Discovery & Selection ---");
    const routesRes = await request("GET", "/api/routes");
    assert(routesRes.status === 200, "GET /api/routes returns 200 OK");
    assert(Array.isArray(routesRes.data) && routesRes.data.length >= 2, `Found ${routesRes.data.length} saved routes in D1`);

    const route1 = routesRes.data.find(
      (r) => r.name.toLowerCase().includes("kundapura") && r.name.toLowerCase().includes("udupi")
    );
    const route2 = routesRes.data.find((r) => r.name.toLowerCase().includes("siddapura"));
    assert(!!route1, `Route 1 identified: "${route1 ? route1.name : "none"}" (${route1 ? route1.geometry.length : 0} points)`);
    assert(!!route2, `Route 2 identified: "${route2 ? route2.name : "none"}" (${route2 ? route2.geometry.length : 0} points)`);

    // Step 2
    console.log("\n--- 2. Start Tracking OUTSIDE Selected Route (Must be Blocked) ---");
    const blockedRes = await request("POST", "/start-session", {
      busId: "BUS-01",
      routeId: route1.id,
      lat: 12.9716,
      lng: 77.5946,
      accuracy: 15
    });
    assert(blockedRes.status === 403, `Start rejected with HTTP 403 Forbidden (got ${blockedRes.status})`);
    assert(
      blockedRes.data.error === "You are outside the selected bus route. Move to the route to start tracking.",
      "Exact required error message returned"
    );
    assert(blockedRes.data.distanceMeters > 100000, `Reported off-route distance: ${(blockedRes.data.distanceMeters / 1000).toFixed(1)} km`);

    const statusAfterBlock = await request("GET", "/api/status");
    assert(statusAfterBlock.data.sessionStatus === "stopped", "Tracking session remains stopped");

    // Step 3
    console.log("\n--- 3. Start Tracking INSIDE Selected Route ---");
    const route1Start = route1.geometry[0];
    const startRes = await request("POST", "/start-session", {
      busId: "BUS-01",
      routeId: route1.id,
      lat: route1Start[0],
      lng: route1Start[1],
      accuracy: 10
    });
    assert(startRes.status === 200, "Start accepted with HTTP 200 OK");
    assert(startRes.data.status === "success", "Session started successfully");
    assert(startRes.data.routeId === route1.id, `Session tied to route ${route1.name}`);

    await new Promise((r) => setTimeout(r, 250));
    assert(socketEvents.sessionStarts.length > 0, "Passenger received session_started WebSocket event");

    // Step 4
    console.log("\n--- 4. Conductor Moves Along Route (ON ROUTE) ---");
    socketEvents.locationUpdates.length = 0;

    const onRoutePt1 = route1.geometry[10];
    const update1 = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: onRoutePt1[0],
      lng: onRoutePt1[1],
      accuracy: 10,
      speed: 35,
      routeId: route1.id
    });
    assert(update1.status === 200, "Update 1 accepted");
    assert(update1.data.isOffRoute === false, "Location confirmed ON ROUTE (isOffRoute: false)");
    assert(update1.data.distanceToRouteMeters <= 5, `Distance to route: ${update1.data.distanceToRouteMeters}m`);

    const nearRoutePt2 = [onRoutePt1[0] + 0.00035, onRoutePt1[1]];
    const update2 = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: nearRoutePt2[0],
      lng: nearRoutePt2[1],
      accuracy: 12,
      speed: 38,
      routeId: route1.id
    });
    assert(update2.data.isOffRoute === false, `Near point (dist: ${update2.data.distanceToRouteMeters}m) allowed within 100m corridor`);

    await new Promise((r) => setTimeout(r, 250));
    assert(socketEvents.locationUpdates.length >= 2, "Passenger received live location_update events");
    assert(socketEvents.locationUpdates[0].lat === onRoutePt1[0], "Passenger received accurate coordinates");

    const pollOnRoute = await request("GET", "/get-location?busId=BUS-01");
    assert(pollOnRoute.data.hasLocation === true, "GET /get-location hasLocation is true");
    assert(pollOnRoute.data.isOffRoute === false, "GET /get-location isOffRoute is false");
    assert(typeof pollOnRoute.data.lat === "number", "GET /get-location returns valid lat/lng when on-route");

    // Step 5
    console.log("\n--- 5. Conductor Leaves Route (OFF ROUTE - Location Shielding) ---");
    socketEvents.locationUpdates.length = 0;
    socketEvents.offRouteEvents.length = 0;

    const offUpdate = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: onRoutePt1[0],
      lng: onRoutePt1[1] - 0.005,
      accuracy: 10,
      speed: 25,
      routeId: route1.id
    });
    assert(offUpdate.status === 200, "Off-route update handled by backend");
    assert(offUpdate.data.isOffRoute === true, "Backend flags isOffRoute: true");
    assert(offUpdate.data.status === "off_route", "Status set to off_route");
    assert(offUpdate.data.distanceToRouteMeters > 100, `Distance to route: ${offUpdate.data.distanceToRouteMeters}m exceeds 100m tolerance`);

    await new Promise((r) => setTimeout(r, 250));
    assert(socketEvents.locationUpdates.length === 0, "CRITICAL: NO location_update was broadcast to passengers");
    assert(socketEvents.offRouteEvents.length > 0, "Passenger received bus_off_route notification event");
    const offEvent = socketEvents.offRouteEvents[0];
    assert(offEvent.lat === undefined && offEvent.lng === undefined, "CRITICAL: bus_off_route event contains NO latitude or longitude");

    const pollOffRoute = await request("GET", "/get-location?busId=BUS-01");
    assert(pollOffRoute.data.hasLocation === false, "GET /get-location hasLocation is FALSE while off-route");
    assert(pollOffRoute.data.isOffRoute === true, "GET /get-location isOffRoute is TRUE");
    assert(pollOffRoute.data.lat === undefined && pollOffRoute.data.lng === undefined, "CRITICAL: GET /get-location contains NO coordinates while off-route");

    // Step 6
    console.log("\n--- 6. Conductor Returns to Route (Publishing Resumes) ---");
    socketEvents.locationUpdates.length = 0;

    const returnedPt = route1.geometry[150];
    const resumeUpdate = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: returnedPt[0],
      lng: returnedPt[1],
      accuracy: 10,
      speed: 40,
      routeId: route1.id
    });
    assert(resumeUpdate.data.isOffRoute === false, "Recovered to route: isOffRoute is false");
    await new Promise((r) => setTimeout(r, 250));
    assert(socketEvents.locationUpdates.length > 0, "Location publishing to passengers automatically RESUMED");
    assert(socketEvents.locationUpdates[0].lat === returnedPt[0], "Passenger received new valid on-route GPS coordinates");

    // Step 7
    console.log("\n--- 7. Second Route Test (Route Isolation: Siddapura - Kundapura) ---");
    const route2Start = route2.geometry[0];
    const r2StartRes = await request("POST", "/start-session", {
      busId: "BUS-01",
      routeId: route2.id,
      lat: route2Start[0],
      lng: route2Start[1],
      accuracy: 10
    });
    assert(r2StartRes.status === 200, "Route 2 tracking started successfully");
    assert(r2StartRes.data.routeId === route2.id, `Session tied to Route 2: ${route2.name}`);

    const r2Pt = route2.geometry[20];
    const r2Update = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: r2Pt[0],
      lng: r2Pt[1],
      accuracy: 10,
      routeId: route2.id
    });
    assert(r2Update.data.isOffRoute === false, `Location on Route 2 valid (${r2Update.data.distanceToRouteMeters}m from route)`);

    const udupiPt = route1.geometry[route1.geometry.length - 1];
    const r2OffUpdate = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: udupiPt[0],
      lng: udupiPt[1],
      accuracy: 10,
      routeId: route2.id
    });
    assert(r2OffUpdate.data.isOffRoute === true, "Udupi point correctly flagged as OFF ROUTE for Route 2 (Siddapura-Kundapura)");
    assert(r2OffUpdate.data.distanceToRouteMeters > 5000, `Distance to Route 2: ${(r2OffUpdate.data.distanceToRouteMeters / 1000).toFixed(1)} km`);

    // Step 8
    console.log("\n--- 8. Stop Tracking ---");
    const stopRes = await request("POST", "/stop-session", { busId: "BUS-01" });
    assert(stopRes.status === 200, "POST /stop-session returns 200 OK");
    await new Promise((r) => setTimeout(r, 250));
    assert(socketEvents.sessionStops.length > 0, "Passenger received session_stopped event");

    const finalStatus = await request("GET", "/api/status");
    assert(finalStatus.data.sessionStatus === "stopped", "Session status is stopped");

    console.log("\n=========================================================");
    console.log(`🏁 TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
    console.log("=========================================================");

    passengerSocket.close();
    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error("Test execution error:", err);
    if (passengerSocket) passengerSocket.close();
    process.exit(1);
  }
}

runTests();
