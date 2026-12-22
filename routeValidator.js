/**
 * Route Validation & Distance Calculation Engine
 *
 * Provides strict geodesic, orthogonal, and route-aware map matching calculations.
 * Ensures the bus only broadcasts GPS data when operating within
 * the permitted corridor of the selected route, and snaps the displayed marker
 * to the exact road geometry of the route.
 */

import mapMatcher from "./mapMatcher.js";

export const DEFAULT_ROUTE_TOLERANCE_METERS = mapMatcher.DEFAULT_ROUTE_TOLERANCE_METERS;
export const haversineMeters = mapMatcher.haversineMeters;
export const calculateBearing = mapMatcher.calculateBearing;
export const distancePointToSegmentMeters = mapMatcher.distancePointToSegmentMeters;
export const matchPointToRoute = mapMatcher.matchPointToRoute;
export const validatePointOnRoute = mapMatcher.validatePointOnRoute;

export function getDistanceToRoute(lat, lng, geometry, options = {}) {
  const match = mapMatcher.matchPointToRoute(lat, lng, geometry, options);
  return {
    minDistanceMeters: match.distanceMeters,
    nearestPoint: match.nearestPoint,
    segmentIndex: match.segmentIndex
  };
}

export default {
  DEFAULT_ROUTE_TOLERANCE_METERS,
  haversineMeters,
  calculateBearing,
  distancePointToSegmentMeters,
  getDistanceToRoute,
  matchPointToRoute,
  validatePointOnRoute
};
