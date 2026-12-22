const BASE_URL = (process.env.TEST_URL || "http://127.0.0.1:8787").replace(/\/$/, "");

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

async function runTests() {
  console.log("==========================================");
  console.log("🧪 TESTING MAP-BASED ROUTE DRAWING SYSTEM");
  console.log(`🎯 Target: ${BASE_URL}`);
  console.log("==========================================\n");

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

  try {
    // 1. Test Static Route Serving
    console.log("--- 1. Testing Route Editor Page Serving ---");
    const editorPage = await request("GET", "/route-editor.html");
    assert(editorPage.status === 200, "GET /route-editor.html returns 200 OK");
    assert(editorPage.raw.includes("Visual Road Route Creator"), "route-editor.html contains title");
    assert(editorPage.raw.includes("btnToggleDraw"), "route-editor.html contains Start Drawing button");
    assert(editorPage.raw.includes("btnToggleStops"), "route-editor.html contains Add Bus Stops button");

    const editorAlias = await request("GET", "/routes");
    assert(editorAlias.status === 200, "GET /routes alias serves route editor");

    // 2. Test Road Calculation Endpoint (OSRM / Geodesic)
    console.log("\n--- 2. Testing Road Geometry Calculation Endpoint ---");
    const testWaypoints = [
      [12.9778, 77.5713],
      [12.9756, 77.6094]
    ];
    const calcRes = await request("POST", "/api/routes/calculate", {
      waypoints: testWaypoints
    });
    assert(calcRes.status === 200, "POST /api/routes/calculate returns 200 OK");
    assert(Array.isArray(calcRes.data.geometry), "Calculated route returns geometry array");
    assert(calcRes.data.geometry.length >= 2, `Geometry has points (count: ${calcRes.data.geometry.length})`);
    assert(calcRes.data.distanceKm > 0, `Distance calculated: ${calcRes.data.distanceKm} km`);
    assert(calcRes.data.durationMin > 0, `Duration estimated: ${calcRes.data.durationMin} min`);
    console.log(`ℹ️ Road route snapped: ${calcRes.data.isRoadSnapped ? "Yes (via OSRM)" : "Fallback (Geodesic)"}`);

    // 3. Test Route Creation & D1 Persistence
    console.log("\n--- 3. Testing Route Creation & D1 Database Persistence ---");
    const newRoutePayload = {
      name: "Test City Route 101",
      description: "Majestic to MG Road via Cubbon Park",
      distanceKm: calcRes.data.distanceKm,
      durationMin: calcRes.data.durationMin,
      waypoints: [
        { lat: 12.9778, lng: 77.5713 },
        { lat: 12.9756, lng: 77.6094 }
      ],
      geometry: calcRes.data.geometry,
      stops: [
        { id: "stop_1", name: "Majestic Terminal", lat: 12.9778, lng: 77.5713, sequence: 1 },
        { id: "stop_2", name: "Cubbon Park Metro", lat: 12.976, lng: 77.592, sequence: 2 },
        { id: "stop_3", name: "MG Road Station", lat: 12.9756, lng: 77.6094, sequence: 3 }
      ],
      isActive: true
    };

    const createRes = await request("POST", "/api/routes", newRoutePayload);
    assert(createRes.status === 201, "POST /api/routes returns 201 Created");
    assert(createRes.data.id && createRes.data.id.startsWith("route_"), `Route created with ID: ${createRes.data.id}`);
    assert(createRes.data.stops.length === 3, "All 3 designated bus stops saved");
    assert(createRes.data.isActive === true, "Route marked as active");
    const createdRouteId = createRes.data.id;

    // 4. Test Route Retrieval
    console.log("\n--- 4. Testing Route Listing & Retrieval ---");
    const listRes = await request("GET", "/api/routes");
    assert(listRes.status === 200, "GET /api/routes returns 200 OK");
    assert(Array.isArray(listRes.data), "GET /api/routes returns array");
    const foundInList = listRes.data.find((r) => r.id === createdRouteId);
    assert(!!foundInList, "Created route appears in routes list");

    const getRes = await request("GET", `/api/routes/${createdRouteId}`);
    assert(getRes.status === 200, "GET /api/routes/:id returns 200 OK");
    assert(getRes.data.name === "Test City Route 101", "Fetched route has correct name");
    assert(getRes.data.stops.length === 3, "Fetched route includes normalized bus_stops rows");

    // 5. Test Active Route Endpoint
    console.log("\n--- 5. Testing Active Route Endpoint ---");
    const activeRes = await request("GET", "/api/routes/active");
    assert(activeRes.status === 200, "GET /api/routes/active returns 200 OK");
    assert(activeRes.data.id === createdRouteId, "Active route matches newly activated route");

    // 6. Test Route Update
    console.log("\n--- 6. Testing Route Editing (PUT /api/routes/:id) ---");
    const updateRes = await request("PUT", `/api/routes/${createdRouteId}`, {
      name: "Test City Route 101 - Modified Express",
      description: "Updated description for express service"
    });
    assert(updateRes.status === 200, "PUT /api/routes/:id returns 200 OK");
    assert(updateRes.data.name === "Test City Route 101 - Modified Express", "Route name updated successfully");

    // 7. Test Route Deletion
    console.log("\n--- 7. Testing Route Deletion ---");
    const deleteRes = await request("DELETE", `/api/routes/${createdRouteId}`);
    assert(deleteRes.status === 200, "DELETE /api/routes/:id returns 200 OK");

    const verifyDeleted = await request("GET", `/api/routes/${createdRouteId}`);
    assert(verifyDeleted.status === 404, "Deleted route now returns 404 Not Found");

    // Restore original seeded active route
    await request("POST", "/api/routes/route_1793685867911/activate");

    console.log("\n==========================================");
    console.log(`🏁 TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
    console.log("==========================================");

    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error("Test execution error:", err);
    process.exit(1);
  }
}

runTests();
