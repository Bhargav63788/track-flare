-- ============================================================
-- Cloudflare D1 Schema: Real-Time Bus Tracker
-- Migration 0001: Initial Relational Schema
-- ============================================================

PRAGMA foreign_keys = ON;

-- 1. Routes Table
CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  start_name TEXT NOT NULL DEFAULT 'Start',
  destination_name TEXT NOT NULL DEFAULT 'End',
  distance_km REAL NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 0,
  waypoints_json TEXT NOT NULL DEFAULT '[]',
  geometry_json TEXT NOT NULL DEFAULT '[]',
  is_active INTEGER NOT NULL DEFAULT 0 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routes_is_active ON routes (is_active);
CREATE INDEX IF NOT EXISTS idx_routes_updated_at ON routes (updated_at DESC);

-- 2. Bus Stops Table (Normalized per Route)
CREATE TABLE IF NOT EXISTS bus_stops (
  id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY (route_id, id),
  FOREIGN KEY (route_id) REFERENCES routes (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_bus_stops_route_seq ON bus_stops (route_id, sequence);

-- 3. Buses Table (Fleet Registry & Latest Sanitized/Live State)
CREATE TABLE IF NOT EXISTS buses (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_route_id TEXT,
  active_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'live', 'off_route', 'stopped')),
  is_off_route INTEGER NOT NULL DEFAULT 0 CHECK (is_off_route IN (0, 1)),
  last_lat REAL,
  last_lng REAL,
  last_raw_lat REAL,
  last_raw_lng REAL,
  last_accuracy REAL,
  last_speed REAL,
  last_heading REAL,
  last_distance_to_route_m REAL,
  last_effective_tolerance_m REAL,
  last_segment_index INTEGER,
  last_source TEXT,
  last_client_timestamp INTEGER,
  last_updated_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (default_route_id) REFERENCES routes (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_buses_default_route ON buses (default_route_id);
CREATE INDEX IF NOT EXISTS idx_buses_status ON buses (status);

-- 4. Tracking Sessions Table
CREATE TABLE IF NOT EXISTS tracking_sessions (
  id TEXT PRIMARY KEY,
  bus_id TEXT NOT NULL,
  route_id TEXT,
  route_name TEXT,
  status TEXT NOT NULL DEFAULT 'stopped' CHECK (status IN ('running', 'stopped')),
  is_off_route INTEGER NOT NULL DEFAULT 0 CHECK (is_off_route IN (0, 1)),
  off_route_count INTEGER NOT NULL DEFAULT 0,
  distance_traveled_km REAL NOT NULL DEFAULT 0,
  start_time INTEGER,
  stop_time INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (bus_id) REFERENCES buses (id) ON DELETE CASCADE,
  FOREIGN KEY (route_id) REFERENCES routes (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_tracking_sessions_bus_status ON tracking_sessions (bus_id, status);
CREATE INDEX IF NOT EXISTS idx_tracking_sessions_created_at ON tracking_sessions (created_at DESC);

-- 5. Location History Table (On-Route Validated Points Only)
-- Off-route coordinates are strictly NEVER persisted here.
CREATE TABLE IF NOT EXISTS location_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  bus_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  speed REAL,
  heading REAL,
  timestamp INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES tracking_sessions (id) ON DELETE CASCADE,
  FOREIGN KEY (bus_id) REFERENCES buses (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_location_history_session_ts ON location_history (session_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_location_history_bus_ts ON location_history (bus_id, timestamp);

-- 6. Users Table (Conductors / Admins / Passengers)
-- Preserves relational support for user accounts without altering existing open UX.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT,
  role TEXT NOT NULL DEFAULT 'conductor' CHECK (role IN ('admin', 'conductor', 'passenger')),
  assigned_bus_id TEXT,
  api_key_hash TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (assigned_bus_id) REFERENCES buses (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_assigned_bus ON users (assigned_bus_id);
