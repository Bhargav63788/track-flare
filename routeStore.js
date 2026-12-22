/**
 * Cloudflare D1 Route, Bus Stop, and User Repository
 *
 * Replaces local filesystem storage (`data/routes.json`) with Cloudflare D1 (SQLite)
 * and replaces Node's `https.get` with the standard Web `fetch` API for OSRM routing.
 */

// Haversine distance in km
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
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

function fallbackStraightLine(waypoints) {
  let totalKm = 0;
  const geometry = waypoints.map((pt) => [
    typeof pt.lat === "number" ? pt.lat : pt[0],
    typeof pt.lng === "number" ? pt.lng : pt[1]
  ]);

  for (let i = 0; i < geometry.length - 1; i++) {
    totalKm += haversineDistanceKm(
      geometry[i][0],
      geometry[i][1],
      geometry[i + 1][0],
      geometry[i + 1][1]
    );
  }

  // Estimate transit speed at ~30 km/h
  const durationMin = Math.max(1, Math.round((totalKm / 30) * 60));

  return {
    geometry,
    distanceKm: Math.round(totalKm * 100) / 100,
    durationMin,
    isRoadSnapped: false
  };
}

/**
 * Calculates road-following route geometry using OSRM driving router.
 * If OSRM is unreachable or times out, falls back to geodesic straight-line segments.
 */
export async function fetchRoadRouteGeometry(waypoints) {
  if (!waypoints || waypoints.length < 2) {
    return {
      geometry: waypoints || [],
      distanceKm: 0,
      durationMin: 0,
      isRoadSnapped: false
    };
  }

  const coordString = waypoints
    .map((pt) => {
      const lat = typeof pt.lat === "number" ? pt.lat : pt[0];
      const lng = typeof pt.lng === "number" ? pt.lng : pt[1];
      return `${lng},${lat}`;
    })
    .join(";");

  const url = `https://router.project-osrm.org/route/v1/driving/${coordString}?overview=full&geometries=geojson`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 4000);

  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "BusTrackerRoutePlanner/2.0" },
      signal: controller.signal
    });
    if (!res.ok) {
      return fallbackStraightLine(waypoints);
    }
    const json = await res.json();
    if (json && json.code === "Ok" && json.routes && json.routes[0]) {
      const r = json.routes[0];
      // Convert GeoJSON [lon, lat] -> Leaflet [lat, lng]
      const leafCoords = r.geometry.coordinates.map((c) => [c[1], c[0]]);
      return {
        geometry: leafCoords,
        distanceKm: Math.round((r.distance / 1000) * 100) / 100,
        durationMin: Math.max(1, Math.round(r.duration / 60)),
        isRoadSnapped: true
      };
    }
  } catch {
    // Fall through to straight-line geodesic fallback
  } finally {
    clearTimeout(timeoutId);
  }

  return fallbackStraightLine(waypoints);
}

function safeParseJson(value, fallback) {
  try {
    return JSON.parse(value || JSON.stringify(fallback));
  } catch {
    return fallback;
  }
}

function mapRowToRoute(row, stops = []) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description || "",
    startName: row.start_name || "Start",
    destinationName: row.destination_name || "End",
    distanceKm: typeof row.distance_km === "number" ? row.distance_km : Number(row.distance_km || 0),
    durationMin: typeof row.duration_min === "number" ? row.duration_min : Number(row.duration_min || 0),
    waypoints: safeParseJson(row.waypoints_json, []),
    geometry: safeParseJson(row.geometry_json, []),
    stops: stops.map((s) => ({
      id: s.id,
      name: s.name,
      lat: Number(s.lat),
      lng: Number(s.lng),
      sequence: Number(s.sequence)
    })),
    isActive: Boolean(row.is_active),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}

function normalizeStops(rawStops = []) {
  return rawStops.map((s, idx) => ({
    id: s.id || `stop_${idx + 1}`,
    name: s.name || `Bus Stop ${idx + 1}`,
    lat: typeof s.lat === "number" ? s.lat : s[0],
    lng: typeof s.lng === "number" ? s.lng : s[1],
    sequence: s.sequence || idx + 1
  }));
}

export function createRouteStore(db) {
  return {
    async getAll() {
      const routesRes = await db
        .prepare("SELECT * FROM routes ORDER BY updated_at DESC")
        .all();
      const routeRows = routesRes.results || [];
      if (routeRows.length === 0) return [];

      const stopsRes = await db
        .prepare("SELECT * FROM bus_stops ORDER BY route_id ASC, sequence ASC")
        .all();
      const stopsByRoute = new Map();
      for (const s of stopsRes.results || []) {
        if (!stopsByRoute.has(s.route_id)) {
          stopsByRoute.set(s.route_id, []);
        }
        stopsByRoute.get(s.route_id).push(s);
      }

      return routeRows.map((row) => mapRowToRoute(row, stopsByRoute.get(row.id) || []));
    },

    async getById(id) {
      if (!id) return null;
      const row = await db.prepare("SELECT * FROM routes WHERE id = ?").bind(id).first();
      if (!row) return null;

      const stopsRes = await db
        .prepare("SELECT * FROM bus_stops WHERE route_id = ? ORDER BY sequence ASC")
        .bind(id)
        .all();

      return mapRowToRoute(row, stopsRes.results || []);
    },

    async getActive() {
      const row = await db
        .prepare("SELECT * FROM routes WHERE is_active = 1 ORDER BY updated_at DESC LIMIT 1")
        .first();
      if (!row) return null;

      const stopsRes = await db
        .prepare("SELECT * FROM bus_stops WHERE route_id = ? ORDER BY sequence ASC")
        .bind(row.id)
        .all();

      return mapRowToRoute(row, stopsRes.results || []);
    },

    async create(routeData) {
      const id = "route_" + Date.now();
      const now = Date.now();

      const waypoints = Array.isArray(routeData.waypoints) ? routeData.waypoints : [];
      let geometry = Array.isArray(routeData.geometry) ? routeData.geometry : [];
      let distanceKm = routeData.distanceKm;
      let durationMin = routeData.durationMin;

      // Recalculate road geometry if not provided
      if (geometry.length === 0 && waypoints.length >= 2) {
        const calc = await fetchRoadRouteGeometry(waypoints);
        geometry = calc.geometry;
        distanceKm = calc.distanceKm;
        durationMin = calc.durationMin;
      }

      const firstWp = waypoints[0];
      const lastWp = waypoints[waypoints.length - 1];
      const firstLat = firstWp ? (typeof firstWp.lat === "number" ? firstWp.lat : firstWp[0]) : null;
      const firstLng = firstWp ? (typeof firstWp.lng === "number" ? firstWp.lng : firstWp[1]) : null;
      const lastLat = lastWp ? (typeof lastWp.lat === "number" ? lastWp.lat : lastWp[0]) : null;
      const lastLng = lastWp ? (typeof lastWp.lng === "number" ? lastWp.lng : lastWp[1]) : null;

      const newRoute = {
        id,
        name: routeData.name || "Untitled Bus Route",
        description: routeData.description || "",
        startName:
          routeData.startName ||
          (firstLat !== null && firstLng !== null
            ? `Origin (${firstLat.toFixed(4)}, ${firstLng.toFixed(4)})`
            : "Start"),
        destinationName:
          routeData.destinationName ||
          (lastLat !== null && lastLng !== null
            ? `Destination (${lastLat.toFixed(4)}, ${lastLng.toFixed(4)})`
            : "End"),
        distanceKm: typeof distanceKm === "number" ? distanceKm : 0,
        durationMin: typeof durationMin === "number" ? Math.round(durationMin) : 0,
        waypoints,
        geometry,
        stops: normalizeStops(routeData.stops || []),
        isActive: Boolean(routeData.isActive),
        createdAt: now,
        updatedAt: now
      };

      const statements = [];
      if (newRoute.isActive) {
        statements.push(db.prepare("UPDATE routes SET is_active = 0"));
      }

      statements.push(
        db
          .prepare(
            `INSERT INTO routes (
              id, name, description, start_name, destination_name,
              distance_km, duration_min, waypoints_json, geometry_json,
              is_active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            newRoute.id,
            newRoute.name,
            newRoute.description,
            newRoute.startName,
            newRoute.destinationName,
            newRoute.distanceKm,
            newRoute.durationMin,
            JSON.stringify(newRoute.waypoints),
            JSON.stringify(newRoute.geometry),
            newRoute.isActive ? 1 : 0,
            newRoute.createdAt,
            newRoute.updatedAt
          )
      );

      for (const stop of newRoute.stops) {
        statements.push(
          db
            .prepare(
              `INSERT INTO bus_stops (id, route_id, name, lat, lng, sequence)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .bind(stop.id, newRoute.id, stop.name, stop.lat, stop.lng, stop.sequence)
        );
      }

      await db.batch(statements);
      return newRoute;
    },

    async update(id, routeData) {
      const existing = await this.getById(id);
      if (!existing) return null;

      const now = Date.now();
      const waypoints = routeData.waypoints !== undefined ? routeData.waypoints : existing.waypoints;
      let geometry = routeData.geometry !== undefined ? routeData.geometry : existing.geometry;
      let distanceKm = routeData.distanceKm !== undefined ? routeData.distanceKm : existing.distanceKm;
      let durationMin = routeData.durationMin !== undefined ? routeData.durationMin : existing.durationMin;

      if (routeData.recalculateRoad && waypoints && waypoints.length >= 2) {
        const calc = await fetchRoadRouteGeometry(waypoints);
        geometry = calc.geometry;
        distanceKm = calc.distanceKm;
        durationMin = calc.durationMin;
      }

      const stops =
        routeData.stops !== undefined ? normalizeStops(routeData.stops) : existing.stops;

      const updated = {
        ...existing,
        name: routeData.name !== undefined ? routeData.name : existing.name,
        description:
          routeData.description !== undefined ? routeData.description : existing.description,
        startName: routeData.startName !== undefined ? routeData.startName : existing.startName,
        destinationName:
          routeData.destinationName !== undefined
            ? routeData.destinationName
            : existing.destinationName,
        distanceKm: typeof distanceKm === "number" ? distanceKm : existing.distanceKm,
        durationMin:
          typeof durationMin === "number" ? Math.round(durationMin) : existing.durationMin,
        waypoints,
        geometry,
        stops,
        isActive: routeData.isActive !== undefined ? Boolean(routeData.isActive) : existing.isActive,
        updatedAt: now
      };

      const statements = [];
      if (updated.isActive) {
        statements.push(db.prepare("UPDATE routes SET is_active = 0 WHERE id != ?").bind(id));
      }

      statements.push(
        db
          .prepare(
            `UPDATE routes SET
              name = ?, description = ?, start_name = ?, destination_name = ?,
              distance_km = ?, duration_min = ?, waypoints_json = ?, geometry_json = ?,
              is_active = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            updated.name,
            updated.description,
            updated.startName,
            updated.destinationName,
            updated.distanceKm,
            updated.durationMin,
            JSON.stringify(updated.waypoints),
            JSON.stringify(updated.geometry),
            updated.isActive ? 1 : 0,
            updated.updatedAt,
            id
          )
      );

      if (routeData.stops !== undefined) {
        statements.push(db.prepare("DELETE FROM bus_stops WHERE route_id = ?").bind(id));
        for (const stop of updated.stops) {
          statements.push(
            db
              .prepare(
                `INSERT INTO bus_stops (id, route_id, name, lat, lng, sequence)
                 VALUES (?, ?, ?, ?, ?, ?)`
              )
              .bind(stop.id, id, stop.name, stop.lat, stop.lng, stop.sequence)
          );
        }
      }

      await db.batch(statements);
      return updated;
    },

    async delete(id) {
      const existing = await db.prepare("SELECT id FROM routes WHERE id = ?").bind(id).first();
      if (!existing) return false;
      // bus_stops cascade-delete via FK; clean explicitly as safety guard too
      await db.batch([
        db.prepare("DELETE FROM bus_stops WHERE route_id = ?").bind(id),
        db.prepare("DELETE FROM routes WHERE id = ?").bind(id)
      ]);
      return true;
    },

    async setActive(id) {
      const existing = await db.prepare("SELECT id FROM routes WHERE id = ?").bind(id).first();
      if (!existing) return null;

      await db.batch([
        db.prepare("UPDATE routes SET is_active = 0"),
        db.prepare("UPDATE routes SET is_active = 1, updated_at = ? WHERE id = ?").bind(Date.now(), id)
      ]);

      return this.getById(id);
    },

    calculateRoadRoute: fetchRoadRouteGeometry
  };
}

/**
 * Parameterized D1 query helpers for the `users` table.
 * Kept decoupled from open passenger/conductor routes so existing UX stays unchanged.
 */
export function createUserStore(db) {
  return {
    async getAll() {
      const res = await db
        .prepare(
          `SELECT id, username, display_name, role, assigned_bus_id, is_active, created_at, updated_at
           FROM users ORDER BY created_at DESC`
        )
        .all();
      return res.results || [];
    },

    async getById(id) {
      if (!id) return null;
      return db
        .prepare(
          `SELECT id, username, display_name, role, assigned_bus_id, is_active, created_at, updated_at
           FROM users WHERE id = ?`
        )
        .bind(id)
        .first();
    },

    async getByUsername(username) {
      if (!username) return null;
      return db.prepare("SELECT * FROM users WHERE username = ?").bind(username).first();
    },

    async create({ username, displayName = null, role = "conductor", assignedBusId = null, apiKeyHash = null }) {
      const id = "user_" + Date.now();
      const now = Date.now();
      await db
        .prepare(
          `INSERT INTO users (id, username, display_name, role, assigned_bus_id, api_key_hash, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .bind(id, username, displayName, role, assignedBusId, apiKeyHash, now, now)
        .run();
      return this.getById(id);
    },

    async update(id, fields = {}) {
      const existing = await this.getById(id);
      if (!existing) return null;
      const now = Date.now();
      await db
        .prepare(
          `UPDATE users SET
            display_name = ?, role = ?, assigned_bus_id = ?, is_active = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          fields.displayName !== undefined ? fields.displayName : existing.display_name,
          fields.role !== undefined ? fields.role : existing.role,
          fields.assignedBusId !== undefined ? fields.assignedBusId : existing.assigned_bus_id,
          fields.isActive !== undefined ? (fields.isActive ? 1 : 0) : existing.is_active,
          now,
          id
        )
        .run();
      return this.getById(id);
    },

    async delete(id) {
      const res = await db.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
      return Boolean(res.meta && res.meta.changes > 0);
    }
  };
}

export default {
  createRouteStore,
  createUserStore,
  fetchRoadRouteGeometry
};
