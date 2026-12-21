import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const VEG_TYPES = ["veg", "egg", "nonveg"] as const;

export const rawRestaurantSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  city: z.string().trim().min(1),
  cuisine: z.string().trim().min(1),
  // Keep description verbatim as untrusted dataset data (never strip/modify prompt injections silently).
  description: z.string().default(""),
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  rating: z.number().finite().min(0).max(5),
  open_hours: z.string().trim().min(1),
  is_open: z.boolean(),
  price_band: z.number().int().min(1).max(4),
});

export const rawDishSchema = z.object({
  id: z.string().trim().min(1),
  restaurant_id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  veg_type: z.enum(VEG_TYPES),
  jain_friendly: z.boolean(),
  // Actual dataset contains 0..5 (README mentions 1..5).
  spice_level: z.number().int().min(0).max(5),
  // Missing or null allergen info is tracked explicitly via allergensKnown=false (fail-closed safety).
  allergens: z.array(z.string().trim().min(1)).nullable().optional(),
  price: z.number().int().positive(),
  prep_minutes: z.number().int().positive(),
  rating: z.number().finite().min(0).max(5),
});

export type ValidatedRestaurant = z.infer<typeof rawRestaurantSchema>;

export interface NormalizedDish {
  id: string;
  restaurantId: string;
  name: string;
  vegType: (typeof VEG_TYPES)[number];
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  allergensKnown: boolean;
  price: number;
  prepMinutes: number;
  rating: number;
}

export interface DatasetIssue {
  entity: "restaurant" | "dish";
  index: number;
  id?: string;
  reason: string;
}

export interface LoadedDataset {
  restaurants: ValidatedRestaurant[];
  dishes: NormalizedDish[];
  cities: string[];
  cuisines: string[];
  allergens: string[];
  issues: DatasetIssue[];
}

export function normalizeAllergenCode(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "_");
}

export function formatAllergenLabel(code: string): string {
  return code
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function parseAndValidateDataset(
  rawRestaurants: unknown,
  rawDishes: unknown,
  options: { strict?: boolean } = {},
): LoadedDataset {
  const strict = options.strict ?? true;

  if (!Array.isArray(rawRestaurants)) {
    throw new Error("restaurants dataset must be a JSON array");
  }
  if (!Array.isArray(rawDishes)) {
    throw new Error("dishes dataset must be a JSON array");
  }

  const issues: DatasetIssue[] = [];
  const restaurants: ValidatedRestaurant[] = [];
  const restaurantIds = new Set<string>();
  const citiesSet = new Set<string>();
  const cuisinesSet = new Set<string>();

  rawRestaurants.forEach((item, index) => {
    const parsed = rawRestaurantSchema.safeParse(item);
    if (!parsed.success) {
      issues.push({
        entity: "restaurant",
        index,
        id: typeof (item as { id?: unknown })?.id === "string" ? (item as { id: string }).id : undefined,
        reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      return;
    }

    if (restaurantIds.has(parsed.data.id)) {
      issues.push({
        entity: "restaurant",
        index,
        id: parsed.data.id,
        reason: `Duplicate restaurant id "${parsed.data.id}"`,
      });
      return;
    }

    restaurantIds.add(parsed.data.id);
    citiesSet.add(parsed.data.city);
    cuisinesSet.add(parsed.data.cuisine);
    restaurants.push(parsed.data);
  });

  const dishes: NormalizedDish[] = [];
  const dishIds = new Set<string>();
  const allergensSet = new Set<string>();

  rawDishes.forEach((item, index) => {
    const parsed = rawDishSchema.safeParse(item);
    if (!parsed.success) {
      issues.push({
        entity: "dish",
        index,
        id: typeof (item as { id?: unknown })?.id === "string" ? (item as { id: string }).id : undefined,
        reason: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      return;
    }

    if (dishIds.has(parsed.data.id)) {
      issues.push({
        entity: "dish",
        index,
        id: parsed.data.id,
        reason: `Duplicate dish id "${parsed.data.id}"`,
      });
      return;
    }

    if (!restaurantIds.has(parsed.data.restaurant_id)) {
      issues.push({
        entity: "dish",
        index,
        id: parsed.data.id,
        reason: `Orphan dish referencing missing restaurant_id "${parsed.data.restaurant_id}"`,
      });
      return;
    }

    const allergensKnown = Array.isArray(parsed.data.allergens);
    const normalizedAllergens = allergensKnown
      ? Array.from(new Set(parsed.data.allergens!.map(normalizeAllergenCode).filter(Boolean)))
      : [];

    for (const code of normalizedAllergens) {
      allergensSet.add(code);
    }

    dishIds.add(parsed.data.id);
    dishes.push({
      id: parsed.data.id,
      restaurantId: parsed.data.restaurant_id,
      name: parsed.data.name,
      vegType: parsed.data.veg_type,
      jainFriendly: parsed.data.jain_friendly,
      spiceLevel: parsed.data.spice_level,
      allergens: normalizedAllergens,
      allergensKnown,
      price: parsed.data.price,
      prepMinutes: parsed.data.prep_minutes,
      rating: parsed.data.rating,
    });
  });

  if (strict && issues.length > 0) {
    const sample = issues
      .slice(0, 5)
      .map((i) => `[${i.entity} #${i.index}${i.id ? ` ${i.id}` : ""}] ${i.reason}`)
      .join(" | ");
    throw new Error(`Dataset validation failed with ${issues.length} issue(s): ${sample}`);
  }

  return {
    restaurants,
    dishes,
    cities: Array.from(citiesSet).sort(),
    cuisines: Array.from(cuisinesSet).sort(),
    allergens: Array.from(allergensSet).sort(),
    issues,
  };
}

export function loadDatasetFromDir(datasetDir: string, options: { strict?: boolean } = {}): LoadedDataset {
  const restaurantsPath = path.join(datasetDir, "restaurants.json");
  const dishesPath = path.join(datasetDir, "dishes.json");

  if (!fs.existsSync(restaurantsPath)) {
    throw new Error(`Missing dataset file: ${restaurantsPath}`);
  }
  if (!fs.existsSync(dishesPath)) {
    throw new Error(`Missing dataset file: ${dishesPath}`);
  }

  const rawRestaurants: unknown = JSON.parse(fs.readFileSync(restaurantsPath, "utf8"));
  const rawDishes: unknown = JSON.parse(fs.readFileSync(dishesPath, "utf8"));

  return parseAndValidateDataset(rawRestaurants, rawDishes, options);
}
