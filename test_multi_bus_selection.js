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
      if (handlers) {
        for (const fn of handlers) fn(msg.data);
      }
    } catch {
      // ignore non-JSON
    }
  });

  return {
    ws,
    ready: new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WebSocket connection timed out")), 5000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
    }),
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
    },
    off(event, fn) {
      if (listeners.has(event)) listeners.get(event).delete(fn);
    },
    emit(event, data) {
      ws.send(JSON.stringify({ event, data }));
    },
    close() {
      ws.close();
    }
  };
}

async function runTests() {
  console.log("=========================================================");
  console.log("🧪 TESTING MULTI-BUS SELECTION & INDEPENDENT TRACKING");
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

  const passengerSocket = createWsClient();
  await passengerSocket.ready;
  console.log("Passenger WebSocket connected.\n");

  try {
    // TEST 1
    console.log("--- TEST 1: GET /api/buses returns available buses list ---");
    const busesRes = await request("GET", "/api/buses");
    assert(busesRes.status === 200, "GET /api/buses returns 200 OK");
    assert(Array.isArray(busesRes.data), "Response is an array of buses");
    assert(busesRes.data.length >= 3, `Found at least 3 buses (found: ${busesRes.data.length})`);

    const busIds = busesRes.data.map((b) => b.busId);
    assert(busIds.includes("BUS-01"), "Lists BUS-01");
    assert(busIds.includes("BUS-02"), "Lists BUS-02");
    assert(busIds.includes("BUS-03"), "Lists BUS-03");

    const routesRes = await request("GET", "/api/routes");
    assert(routesRes.status === 200, "GET /api/routes returns 200 OK");
    const route1 = routesRes.data.find((r) => r.id === "route_1793686398582") || routesRes.data[0];
    const route2 = routesRes.data.find((r) => r.id === "route_1793685867911") || routesRes.data[1];

    const r1Point = route1.geometry[0];
    const r2Point = route2.geometry[0];

    // TEST 2
    console.log("\n--- TEST 2: Start tracking session for BUS-01 on Route 1 ---");
    const startBus1 = await request("POST", "/start-session", {
      busId: "BUS-01",
      routeId: route1.id,
      lat: r1Point[0],
      lng: r1Point[1],
      accuracy: 10
    });
    assert(startBus1.status === 200, "BUS-01 start tracking succeeded");
    assert(startBus1.data.routeId === route1.id, "Assigned route is Route 1");

    // TEST 3
    console.log("\n--- TEST 3: Start tracking session for BUS-02 on Route 2 ---");
    const startBus2 = await request("POST", "/start-session", {
      busId: "BUS-02",
      routeId: route2.id,
      lat: r2Point[0],
      lng: r2Point[1],
      accuracy: 10
    });
    assert(startBus2.status === 200, "BUS-02 start tracking succeeded");
    assert(startBus2.data.routeId === route2.id, "Assigned route is Route 2");

    // TEST 4
    console.log("\n--- TEST 4: Post on-route telemetry for BUS-01 ---");
    const updateBus1 = await request("POST", "/update-location", {
      busId: "BUS-01",
      lat: route1.geometry[5][0],
      lng: route1.geometry[5][1],
      accuracy: 8,
      speed: 35,
      heading: 90
    });
    assert(updateBus1.status === 200, "BUS-01 update location accepted");
    assert(updateBus1.data.isOffRoute === false, "BUS-01 is marked ON-ROUTE");
    assert(updateBus1.data.busId === "BUS-01", "Payload identifies BUS-01");

    // TEST 5
    console.log("\n--- TEST 5: Post off-route telemetry for BUS-02 ---");
    const updateBus2 = await request("POST", "/update-location", {
      busId: "BUS-02",
      lat: r2Point[0],
      lng: r2Point[1] - 0.2,
      accuracy: 10,
      speed: 20,
      heading: 0
    });
    assert(updateBus2.status === 200, "BUS-02 update handled gracefully");
    assert(updateBus2.data.isOffRoute === true, "BUS-02 correctly flagged OFF-ROUTE");
    assert(updateBus2.data.status === "off_route", "BUS-02 status is off_route");

    // TEST 6
    console.log("\n--- TEST 6: Query /get-location?busId=... for individual buses ---");
    const getBus1 = await request("GET", "/get-location?busId=BUS-01");
    assert(getBus1.status === 200, "GET /get-location?busId=BUS-01 returns 200");
    assert(getBus1.data.busId === "BUS-01", "Returns BUS-01 data");
    assert(getBus1.data.hasLocation === true, "BUS-01 has active location");
    assert(getBus1.data.isOffRoute === false, "BUS-01 is not off route");
    assert(typeof getBus1.data.lat === "number", "BUS-01 latitude is available to passenger");

    const getBus2 = await request("GET", "/get-location?busId=BUS-02");
    assert(getBus2.status === 200, "GET /get-location?busId=BUS-02 returns 200");
    assert(getBus2.data.busId === "BUS-02", "Returns BUS-02 data");
    assert(getBus2.data.isOffRoute === true, "BUS-02 flagged off-route");
    assert(getBus2.data.hasLocation === false, "BUS-02 off-route location is HIDDEN from passenger");
    assert(getBus2.data.lat === undefined, "BUS-02 coordinates NOT exposed to passenger");

    const getBus3 = await request("GET", "/get-location?busId=BUS-03");
    assert(getBus3.status === 200, "GET /get-location?busId=BUS-03 returns 200");
    assert(getBus3.data.busId === "BUS-03", "Returns BUS-03 data");
    assert(getBus3.data.sessionStatus === "stopped", "BUS-03 session is idle/stopped");

    // TEST 7
    console.log("\n--- TEST 7: Passenger WebSocket query_bus for BUS-01 ---");
    const busStatePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for bus_state")), 5000);
      const handler = (state) => {
        if (state && state.busId === "BUS-01") {
          clearTimeout(timer);
          passengerSocket.off("bus_state", handler);
          resolve(state);
        }
      };
      passengerSocket.on("bus_state", handler);
    });
    passengerSocket.emit("query_bus", "BUS-01");
    const stateBus1 = await busStatePromise;
    assert(stateBus1.busId === "BUS-01", "Received bus_state for BUS-01 via WebSocket");
    assert(stateBus1.busLocation !== null, "BUS-01 has valid location in WebSocket state");

    // TEST 8
    console.log("\n--- TEST 8: Verify GET /api/buses statuses reflect multi-bus state ---");
    const updatedBuses = await request("GET", "/api/buses");
    const b1 = updatedBuses.data.find((b) => b.busId === "BUS-01");
    const b2 = updatedBuses.data.find((b) => b.busId === "BUS-02");
    const b3 = updatedBuses.data.find((b) => b.busId === "BUS-03");

    assert(b1 && b1.status === "live", "BUS-01 status is 'live'");
    assert(b2 && b2.status === "off_route", "BUS-02 status is 'off_route'");
    assert(b3 && (b3.status === "idle" || b3.status === "stopped"), "BUS-03 status is 'idle' or 'stopped'");

    // TEST 9
    console.log("\n--- TEST 9: Stop tracking session for BUS-01 and BUS-02 ---");
    const stopBus1 = await request("POST", "/stop-session", { busId: "BUS-01" });
    assert(stopBus1.status === 200, "BUS-01 session stopped successfully");
    assert(stopBus1.data.busId === "BUS-01", "Stop response identifies BUS-01");

    const stopBus2 = await request("POST", "/stop-session", { busId: "BUS-02" });
    assert(stopBus2.status === 200, "BUS-02 session stopped successfully");
    assert(stopBus2.data.busId === "BUS-02", "Stop response identifies BUS-02");

    passengerSocket.close();

    console.log("\n=========================================================");
    console.log(`RESULTS: Passed: ${passed}, Failed: ${failed}`);
    console.log("=========================================================\n");

    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error("Test execution error:", err);
    passengerSocket.close();
    process.exit(1);
  }
}

runTests();
