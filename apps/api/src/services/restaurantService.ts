import type { DietPreference, Prisma } from "@prisma/client";
import { prisma } from "../db/prisma";
import { NotFoundError } from "../lib/errors";
import {
  calculateDeliveryEta,
  getCityCentroidsMap,
  type DeliveryLocationInput,
  type EtaCalculationResult,
} from "./etaService";
import { buildDietDishWhere, findConflictingAllergens } from "./guardrailService";

export type RestaurantSortOption =
  | "rating_desc"
  | "rating_asc"
  | "eta_asc"
  | "price_asc"
  | "price_desc"
  | "name_asc";

export interface RestaurantSearchInput {
  search?: string;
  cuisine?: string;
  diet?: DietPreference;
  minPrice?: number;
  maxPrice?: number;
  minRating?: number;
  maxEta?: number;
  city?: string;
  available?: boolean;
  sort?: RestaurantSortOption;
  page?: number;
  limit?: number;
  deliveryLocation?: DeliveryLocationInput;
}

export interface FormattedDish {
  id: string;
  restaurantId: string;
  name: string;
  description: string | null;
  ingredients: string[] | null;
  price: number;
  vegType: string;
  dietClassification: string;
  jainFriendly: boolean;
  allergens: string[];
  allergensKnown: boolean;
  allergenSafetyNote: string;
  spiceLevel: number;
  prepMinutes: number;
  rating: number;
  isAvailable: boolean;
}

export interface FormattedRestaurantSummary {
  id: string;
  name: string;
  description: string;
  untrustedDescription: true;
  city: string;
  cuisine: string;
  location: { lat: number; lng: number };
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
  matchingDishCount: number;
  minDishPrice: number | null;
  maxDishPrice: number | null;
  minPrepMinutes: number | null;
  eta: EtaCalculationResult | null;
}

export type MenuSortOption =
  | "rating_desc"
  | "price_asc"
  | "price_desc"
  | "prep_asc"
  | "spice_asc"
  | "spice_desc"
  | "name_asc";

export interface MenuFilterInput {
  diet?: DietPreference;
  minPrice?: number;
  maxPrice?: number;
  spiceLevel?: number;
  allergens?: string[];
  available?: boolean;
  search?: string;
  sort?: MenuSortOption;
}

function buildDishOrderBy(sort: MenuSortOption = "rating_desc"): Prisma.DishOrderByWithRelationInput[] {
  switch (sort) {
    case "price_asc":
      return [{ price: "asc" }, { id: "asc" }];
    case "price_desc":
      return [{ price: "desc" }, { id: "asc" }];
    case "prep_asc":
      return [{ prepMinutes: "asc" }, { price: "asc" }];
    case "spice_asc":
      return [{ spiceLevel: "asc" }, { name: "asc" }];
    case "spice_desc":
      return [{ spiceLevel: "desc" }, { name: "asc" }];
    case "name_asc":
      return [{ name: "asc" }, { id: "asc" }];
    case "rating_desc":
    default:
      return [{ rating: "desc" }, { price: "asc" }];
  }
}

export function formatDish(dish: {
  id: string;
  restaurantId: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  price: number;
  prepMinutes: number;
  rating: Prisma.Decimal;
  allergensKnown: boolean;
  isAvailable: boolean;
  allergens: { allergen: { code: string } }[];
}): FormattedDish {
  const allergens = dish.allergens.map((a) => a.allergen.code).sort();
  return {
    id: dish.id,
    restaurantId: dish.restaurantId,
    name: dish.name,
    // Dataset v1 does not include dish descriptions or ingredient lists; return null rather than inventing data.
    description: null,
    ingredients: null,
    price: dish.price,
    vegType: dish.vegType,
    dietClassification: dish.jainFriendly ? "jain" : dish.vegType,
    jainFriendly: dish.jainFriendly,
    allergens,
    allergensKnown: dish.allergensKnown,
    allergenSafetyNote: dish.allergensKnown
      ? allergens.length > 0
        ? `Declared allergens: ${allergens.join(", ")}`
        : "No declared allergens in dataset"
      : "Allergen information unavailable — cannot be assumed allergen-free",
    spiceLevel: dish.spiceLevel,
    prepMinutes: dish.prepMinutes,
    rating: Number(dish.rating),
    isAvailable: dish.isAvailable,
  };
}

export async function searchRestaurants(input: RestaurantSearchInput): Promise<{
  restaurants: FormattedRestaurantSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  meta: { etaLocationBasis: string };
}> {
  const page = input.page ?? 1;
  const limit = input.limit ?? 20;
  const sort = input.sort ?? "rating_desc";

  const dishFilter: Prisma.DishWhereInput = {
    isAvailable: true,
    ...(input.diet ? buildDietDishWhere(input.diet) : {}),
    ...(input.minPrice !== undefined || input.maxPrice !== undefined
      ? {
          price: {
            ...(input.minPrice !== undefined ? { gte: input.minPrice } : {}),
            ...(input.maxPrice !== undefined ? { lte: input.maxPrice } : {}),
          },
        }
      : {}),
  };

  const hasDishFilter =
    input.diet !== undefined || input.minPrice !== undefined || input.maxPrice !== undefined;

  const where: Prisma.RestaurantWhereInput = {
    ...(input.available !== undefined ? { isOpen: input.available } : {}),
    ...(input.minRating !== undefined ? { rating: { gte: input.minRating } } : {}),
    ...(input.city
      ? {
          city: {
            name: { equals: input.city.trim(), mode: "insensitive" },
          },
        }
      : {}),
    ...(input.cuisine
      ? {
          cuisine: {
            name: { contains: input.cuisine.trim(), mode: "insensitive" },
          },
        }
      : {}),
    ...(input.search
      ? {
          OR: [
            { name: { contains: input.search.trim(), mode: "insensitive" } },
            { description: { contains: input.search.trim(), mode: "insensitive" } },
            { cuisine: { name: { contains: input.search.trim(), mode: "insensitive" } } },
          ],
        }
      : {}),
    ...(hasDishFilter ? { dishes: { some: dishFilter } } : {}),
  };

  const [rows, cityCentroids] = await Promise.all([
    prisma.restaurant.findMany({
      where,
      include: {
        city: { select: { name: true } },
        cuisine: { select: { name: true } },
        dishes: {
          where: dishFilter,
          select: { price: true, prepMinutes: true },
        },
      },
    }),
    getCityCentroidsMap(),
  ]);

  let summaries: FormattedRestaurantSummary[] = rows.map((r) => {
    const prices = r.dishes.map((d) => d.price);
    const preps = r.dishes.map((d) => d.prepMinutes);
    const minDishPrice = prices.length > 0 ? Math.min(...prices) : null;
    const maxDishPrice = prices.length > 0 ? Math.max(...prices) : null;
    const minPrepMinutes = preps.length > 0 ? Math.min(...preps) : null;

    const eta =
      minPrepMinutes !== null
        ? calculateDeliveryEta({
            prepMinutes: minPrepMinutes,
            restaurantCoords: { lat: Number(r.lat), lng: Number(r.lng) },
            restaurantCity: r.city.name,
            deliveryLocation: input.deliveryLocation,
            cityCentroids,
          })
        : null;

    return {
      id: r.id,
      name: r.name,
      // Marked explicitly as untrusted dataset text (may contain prompt injections).
      description: r.description,
      untrustedDescription: true,
      city: r.city.name,
      cuisine: r.cuisine.name,
      location: { lat: Number(r.lat), lng: Number(r.lng) },
      rating: Number(r.rating),
      openHours: r.openHours,
      isOpen: r.isOpen,
      priceBand: r.priceBand,
      matchingDishCount: r.dishes.length,
      minDishPrice,
      maxDishPrice,
      minPrepMinutes,
      eta,
    };
  });

  if (input.maxEta !== undefined) {
    summaries = summaries.filter(
      (s) => s.eta !== null && s.eta.etaMinutes !== null && s.eta.etaMinutes <= input.maxEta!,
    );
  }

  summaries.sort((a, b) => {
    switch (sort) {
      case "rating_asc":
        return a.rating - b.rating || a.name.localeCompare(b.name);
      case "eta_asc": {
        const ea = a.eta?.etaMinutes ?? Number.POSITIVE_INFINITY;
        const eb = b.eta?.etaMinutes ?? Number.POSITIVE_INFINITY;
        return ea - eb || b.rating - a.rating;
      }
      case "price_asc": {
        const pa = a.minDishPrice ?? Number.POSITIVE_INFINITY;
        const pb = b.minDishPrice ?? Number.POSITIVE_INFINITY;
        return pa - pb || b.rating - a.rating;
      }
      case "price_desc": {
        const pa = a.maxDishPrice ?? -1;
        const pb = b.maxDishPrice ?? -1;
        return pb - pa || b.rating - a.rating;
      }
      case "name_asc":
        return a.name.localeCompare(b.name);
      case "rating_desc":
      default:
        return b.rating - a.rating || a.name.localeCompare(b.name);
    }
  });

  const total = summaries.length;
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  const start = (page - 1) * limit;
  const paged = summaries.slice(start, start + limit);

  const etaBasis =
    paged[0]?.eta?.basis ??
    (input.deliveryLocation?.lat !== undefined && input.deliveryLocation?.lng !== undefined
      ? "exact_coordinates"
      : input.deliveryLocation?.city
        ? "city_centroid_or_unmatched"
        : "insufficient_location");

  return {
    restaurants: paged,
    pagination: { page, limit, total, totalPages },
    meta: { etaLocationBasis: etaBasis },
  };
}

export async function getRestaurantById(
  restaurantId: string,
  deliveryLocation?: DeliveryLocationInput,
) {
  const [restaurant, cityCentroids] = await Promise.all([
    prisma.restaurant.findUnique({
      where: { id: restaurantId },
      include: {
        city: { select: { name: true } },
        cuisine: { select: { name: true } },
        dishes: {
          include: { allergens: { include: { allergen: { select: { code: true } } } } },
          orderBy: [{ rating: "desc" }, { price: "asc" }],
        },
      },
    }),
    getCityCentroidsMap(),
  ]);

  if (!restaurant) {
    throw new NotFoundError(`Restaurant "${restaurantId}" not found`);
  }

  const availableDishes = restaurant.dishes.filter((d) => d.isAvailable);
  const minPrep =
    availableDishes.length > 0 ? Math.min(...availableDishes.map((d) => d.prepMinutes)) : null;

  const eta =
    minPrep !== null
      ? calculateDeliveryEta({
          prepMinutes: minPrep,
          restaurantCoords: { lat: Number(restaurant.lat), lng: Number(restaurant.lng) },
          restaurantCity: restaurant.city.name,
          deliveryLocation,
          cityCentroids,
        })
      : null;

  const prices = restaurant.dishes.map((d) => d.price);

  return {
    id: restaurant.id,
    name: restaurant.name,
    description: restaurant.description,
    untrustedDescription: true as const,
    city: restaurant.city.name,
    cuisine: restaurant.cuisine.name,
    location: {
      lat: Number(restaurant.lat),
      lng: Number(restaurant.lng),
    },
    rating: Number(restaurant.rating),
    openHours: restaurant.openHours,
    isOpen: restaurant.isOpen,
    priceBand: restaurant.priceBand,
    eta,
    menuSummary: {
      totalDishes: restaurant.dishes.length,
      availableDishes: availableDishes.length,
      vegDishes: restaurant.dishes.filter((d) => d.vegType === "veg").length,
      eggDishes: restaurant.dishes.filter((d) => d.vegType === "egg").length,
      nonvegDishes: restaurant.dishes.filter((d) => d.vegType === "nonveg").length,
      jainFriendlyDishes: restaurant.dishes.filter((d) => d.jainFriendly).length,
      minPrice: prices.length > 0 ? Math.min(...prices) : null,
      maxPrice: prices.length > 0 ? Math.max(...prices) : null,
    },
    menu: restaurant.dishes.map(formatDish),
  };
}

export async function getRestaurantMenu(restaurantId: string, filters: MenuFilterInput) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: restaurantId },
    select: {
      id: true,
      name: true,
      isOpen: true,
      openHours: true,
      city: { select: { name: true } },
      cuisine: { select: { name: true } },
    },
  });

  if (!restaurant) {
    throw new NotFoundError(`Restaurant "${restaurantId}" not found`);
  }

  const where: Prisma.DishWhereInput = {
    restaurantId,
    ...(filters.diet ? buildDietDishWhere(filters.diet) : {}),
    ...(filters.available !== undefined ? { isAvailable: filters.available } : {}),
    ...(filters.spiceLevel !== undefined ? { spiceLevel: filters.spiceLevel } : {}),
    ...(filters.minPrice !== undefined || filters.maxPrice !== undefined
      ? {
          price: {
            ...(filters.minPrice !== undefined ? { gte: filters.minPrice } : {}),
            ...(filters.maxPrice !== undefined ? { lte: filters.maxPrice } : {}),
          },
        }
      : {}),
    ...(filters.search
      ? { name: { contains: filters.search.trim(), mode: "insensitive" } }
      : {}),
  };

  let dishes = await prisma.dish.findMany({
    where,
    include: { allergens: { include: { allergen: { select: { code: true } } } } },
    orderBy: buildDishOrderBy(filters.sort),
  });

  // Fail-closed allergen exclusion: exclude dishes containing excluded allergens OR missing allergen info.
  if (filters.allergens && filters.allergens.length > 0) {
    dishes = dishes.filter((d) => {
      const check = findConflictingAllergens(d, filters.allergens!);
      return !check.blocked;
    });
  }

  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      city: restaurant.city.name,
      cuisine: restaurant.cuisine.name,
      openHours: restaurant.openHours,
      isOpen: restaurant.isOpen,
      availabilityNotice: restaurant.isOpen
        ? null
        : "This restaurant is currently closed and cannot accept new orders.",
    },
    filtersApplied: {
      diet: filters.diet ?? null,
      minPrice: filters.minPrice ?? null,
      maxPrice: filters.maxPrice ?? null,
      spiceLevel: filters.spiceLevel ?? null,
      excludedAllergens: filters.allergens ?? [],
      available: filters.available ?? null,
      search: filters.search ?? null,
      sort: filters.sort ?? "rating_desc",
    },
    total: dishes.length,
    dishes: dishes.map(formatDish),
  };
}
