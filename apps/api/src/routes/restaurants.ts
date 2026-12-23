import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { normalizeAllergenInput, normalizeDietInput } from "../lib/preferences";
import {
  getRestaurantById,
  getRestaurantMenu,
  searchRestaurants,
  type MenuSortOption,
  type RestaurantSortOption,
} from "../services/restaurantService";

export const restaurantsRouter = Router();

const booleanQuerySchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const optionalDietQuerySchema = z
  .string()
  .trim()
  .min(1)
  .transform((val, ctx) => {
    const normalized = normalizeDietInput(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Unsupported diet value. Allowed: veg, nonveg, jain, eggetarian (or egg)",
      });
      return z.NEVER;
    }
    return normalized;
  })
  .optional();

const restaurantSortValues = [
  "rating_desc",
  "rating_asc",
  "eta_asc",
  "price_asc",
  "price_desc",
  "name_asc",
] as const satisfies readonly RestaurantSortOption[];

const menuSortValues = [
  "rating_desc",
  "price_asc",
  "price_desc",
  "prep_asc",
  "spice_asc",
  "spice_desc",
  "name_asc",
] as const satisfies readonly MenuSortOption[];

const listRestaurantsSchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    cuisine: z.string().trim().min(1).max(80).optional(),
    diet: optionalDietQuerySchema,
    minPrice: z.coerce.number().int().min(0).max(100000).optional(),
    maxPrice: z.coerce.number().int().positive().max(100000).optional(),
    minRating: z.coerce.number().finite().min(0).max(5).optional(),
    maxEta: z.coerce.number().int().positive().max(240).optional(),
    city: z.string().trim().min(1).max(100).optional(),
    available: booleanQuerySchema.optional(),
    lat: z.coerce.number().finite().min(-90).max(90).optional(),
    lng: z.coerce.number().finite().min(-180).max(180).optional(),
    sort: z.enum(restaurantSortValues).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine(
    (q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice,
    { message: "minPrice must be less than or equal to maxPrice", path: ["minPrice"] },
  )
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), {
    message: "Both lat and lng must be provided together",
    path: ["lat"],
  });

const restaurantDetailQuerySchema = z
  .object({
    city: z.string().trim().min(1).max(100).optional(),
    lat: z.coerce.number().finite().min(-90).max(90).optional(),
    lng: z.coerce.number().finite().min(-180).max(180).optional(),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), {
    message: "Both lat and lng must be provided together",
    path: ["lat"],
  });

const menuQuerySchema = z
  .object({
    diet: optionalDietQuerySchema,
    minPrice: z.coerce.number().int().min(0).max(100000).optional(),
    maxPrice: z.coerce.number().int().positive().max(100000).optional(),
    spiceLevel: z.coerce.number().int().min(0).max(5).optional(),
    allergens: z
      .string()
      .trim()
      .transform((val, ctx) => {
        if (!val) return [];
        const parts = val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const { codes, invalid } = normalizeAllergenInput(parts);
        if (invalid.length > 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Unsupported allergen(s): ${invalid.join(", ")}`,
          });
          return z.NEVER;
        }
        return codes;
      })
      .optional(),
    available: booleanQuerySchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    sort: z.enum(menuSortValues).optional(),
  })
  .refine(
    (q) => q.minPrice === undefined || q.maxPrice === undefined || q.minPrice <= q.maxPrice,
    { message: "minPrice must be less than or equal to maxPrice", path: ["minPrice"] },
  );

restaurantsRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const query = listRestaurantsSchema.parse(req.query);
  const result = await searchRestaurants({
    search: query.search,
    cuisine: query.cuisine,
    diet: query.diet,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    minRating: query.minRating,
    maxEta: query.maxEta,
    city: query.city,
    available: query.available,
    sort: query.sort,
    page: query.page,
    limit: query.limit,
    deliveryLocation: {
      city: query.city,
      lat: query.lat,
      lng: query.lng,
    },
  });
  res.status(200).json(result);
});

restaurantsRouter.get("/:restaurantId", async (req: Request, res: Response): Promise<void> => {
  const restaurantId = String(req.params.restaurantId ?? "").trim();
  const query = restaurantDetailQuerySchema.parse(req.query);
  const restaurant = await getRestaurantById(restaurantId, {
    city: query.city,
    lat: query.lat,
    lng: query.lng,
  });
  res.status(200).json(restaurant);
});

restaurantsRouter.get("/:restaurantId/menu", async (req: Request, res: Response): Promise<void> => {
  const restaurantId = String(req.params.restaurantId ?? "").trim();
  const query = menuQuerySchema.parse(req.query);
  const menu = await getRestaurantMenu(restaurantId, {
    diet: query.diet,
    minPrice: query.minPrice,
    maxPrice: query.maxPrice,
    spiceLevel: query.spiceLevel,
    allergens: query.allergens,
    available: query.available,
    search: query.search,
    sort: query.sort,
  });
  res.status(200).json(menu);
});
