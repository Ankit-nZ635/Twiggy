import { getEnv } from "../config/env";
import { prisma } from "../db/prisma";

export type EtaBasis = "exact_coordinates" | "city_centroid_estimate" | "insufficient_location";

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface DeliveryLocationInput {
  lat?: number | null;
  lng?: number | null;
  city?: string | null;
}

export interface EtaCalculationResult {
  prepMinutes: number;
  travelMinutes: number | null;
  etaMinutes: number | null;
  distanceKm: number | null;
  deliverySpeedKmh: number;
  basis: EtaBasis;
  disclaimer: string;
}

const EARTH_RADIUS_KM = 6371;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/**
 * Great-circle distance between two WGS-84 coordinates using the Haversine formula.
 * Straight-line distance rounded to 2 decimal places for display; does not model live traffic.
 */
export function haversineDistanceKm(a: Coordinates, b: Coordinates): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const sinHalfLat = Math.sin(dLat / 2);
  const sinHalfLng = Math.sin(dLng / 2);
  const h =
    sinHalfLat * sinHalfLat +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * sinHalfLng * sinHalfLng;
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
  return EARTH_RADIUS_KM * c;
}

export function roundDistanceKm(distanceKm: number): number {
  return Math.round(distanceKm * 100) / 100;
}

/**
 * Computes average (lat, lng) centroids per catalog city from the actual seeded restaurants.
 * No coordinates are hardcoded or fabricated.
 */
export async function getCityCentroidsMap(): Promise<Map<string, Coordinates>> {
  const rows = await prisma.restaurant.findMany({
    select: {
      lat: true,
      lng: true,
      city: { select: { name: true } },
    },
  });

  const acc = new Map<string, { sumLat: number; sumLng: number; count: number }>();
  for (const row of rows) {
    const key = row.city.name.trim().toLowerCase();
    const cur = acc.get(key) ?? { sumLat: 0, sumLng: 0, count: 0 };
    cur.sumLat += Number(row.lat);
    cur.sumLng += Number(row.lng);
    cur.count += 1;
    acc.set(key, cur);
  }

  const centroids = new Map<string, Coordinates>();
  for (const [key, value] of acc.entries()) {
    centroids.set(key, {
      lat: value.sumLat / value.count,
      lng: value.sumLng / value.count,
    });
  }
  return centroids;
}

function isValidCoordPair(lat?: number | null, lng?: number | null): boolean {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Delivery ETA = Preparation Time + Distance-Based Travel Time.
 * Assumptions:
 * - Straight-line Haversine distance (no live traffic or road-network routing).
 * - Average delivery speed comes from DELIVERY_SPEED_KMH (default 25 km/h).
 * - Travel time is rounded up to whole minutes: ceil((distanceKm / speedKmh) * 60).
 * - When exact coordinates are missing but delivery city matches the restaurant's city,
 *   the city's real seeded restaurant centroid is used and clearly labeled.
 * - When location information is insufficient, ETA fields are returned as null rather than fabricated.
 */
export function calculateDeliveryEta(input: {
  prepMinutes: number;
  restaurantCoords: Coordinates;
  restaurantCity: string;
  deliveryLocation?: DeliveryLocationInput | null;
  cityCentroids?: Map<string, Coordinates>;
  speedKmh?: number;
}): EtaCalculationResult {
  const speedKmh = input.speedKmh ?? getEnv().DELIVERY_SPEED_KMH;
  const prepMinutes = Math.max(0, Math.round(input.prepMinutes));
  const loc = input.deliveryLocation;

  if (loc && isValidCoordPair(loc.lat, loc.lng)) {
    const rawDist = haversineDistanceKm(input.restaurantCoords, {
      lat: loc.lat!,
      lng: loc.lng!,
    });
    const travelMinutes = rawDist === 0 ? 0 : Math.max(1, Math.ceil((rawDist / speedKmh) * 60));
    return {
      prepMinutes,
      travelMinutes,
      etaMinutes: prepMinutes + travelMinutes,
      distanceKm: roundDistanceKm(rawDist),
      deliverySpeedKmh: speedKmh,
      basis: "exact_coordinates",
      disclaimer: `Estimated using Haversine straight-line distance at ${speedKmh} km/h average speed (simulated, no live traffic).`,
    };
  }

  const normalizedDeliveryCity = loc?.city?.trim().toLowerCase() ?? "";
  const normalizedRestCity = input.restaurantCity.trim().toLowerCase();
  const centroid =
    normalizedDeliveryCity && normalizedDeliveryCity === normalizedRestCity
      ? input.cityCentroids?.get(normalizedRestCity)
      : undefined;

  if (centroid) {
    const rawDist = haversineDistanceKm(input.restaurantCoords, centroid);
    const travelMinutes = rawDist === 0 ? 0 : Math.max(1, Math.ceil((rawDist / speedKmh) * 60));
    return {
      prepMinutes,
      travelMinutes,
      etaMinutes: prepMinutes + travelMinutes,
      distanceKm: roundDistanceKm(rawDist),
      deliverySpeedKmh: speedKmh,
      basis: "city_centroid_estimate",
      disclaimer: `Estimated from ${input.restaurantCity} center centroid at ${speedKmh} km/h because exact delivery coordinates were not provided (no live traffic).`,
    };
  }

  return {
    prepMinutes,
    travelMinutes: null,
    etaMinutes: null,
    distanceKm: null,
    deliverySpeedKmh: speedKmh,
    basis: "insufficient_location",
    disclaimer:
      "Delivery ETA could not be estimated because exact coordinates or a matching city were not provided.",
  };
}
