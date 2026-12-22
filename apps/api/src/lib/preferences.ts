import type { DietPreference } from "@prisma/client";
import { z } from "zod";
import { normalizeAllergenCode } from "./dataset";

export const API_DIET_VALUES = ["veg", "nonveg", "jain", "eggetarian"] as const;
export type ApiDietValue = (typeof API_DIET_VALUES)[number];

export const CANONICAL_ALLERGENS = [
  "dairy",
  "egg",
  "gluten",
  "peanut",
  "shellfish",
  "soy",
  "tree_nut",
] as const;

export type CanonicalAllergen = (typeof CANONICAL_ALLERGENS)[number];

const DIET_ALIAS_MAP: Record<string, DietPreference> = {
  veg: "veg",
  vegetarian: "veg",
  nonveg: "nonveg",
  "non-veg": "nonveg",
  non_veg: "nonveg",
  "non vegetarian": "nonveg",
  nonvegetarian: "nonveg",
  jain: "jain",
  egg: "egg",
  eggetarian: "egg",
};

const ALLERGEN_ALIAS_MAP: Record<string, CanonicalAllergen[]> = {
  dairy: ["dairy"],
  milk: ["dairy"],
  lactose: ["dairy"],
  egg: ["egg"],
  eggs: ["egg"],
  gluten: ["gluten"],
  wheat: ["gluten"],
  peanut: ["peanut"],
  peanuts: ["peanut"],
  groundnut: ["peanut"],
  groundnuts: ["peanut"],
  shellfish: ["shellfish"],
  prawn: ["shellfish"],
  prawns: ["shellfish"],
  shrimp: ["shellfish"],
  crab: ["shellfish"],
  crustacean: ["shellfish"],
  crustaceans: ["shellfish"],
  soy: ["soy"],
  soya: ["soy"],
  soybean: ["soy"],
  soybeans: ["soy"],
  tree_nut: ["tree_nut"],
  tree_nuts: ["tree_nut"],
  treenut: ["tree_nut"],
  treenuts: ["tree_nut"],
  almond: ["tree_nut"],
  almonds: ["tree_nut"],
  cashew: ["tree_nut"],
  cashews: ["tree_nut"],
  walnut: ["tree_nut"],
  walnuts: ["tree_nut"],
  pistachio: ["tree_nut"],
  pistachios: ["tree_nut"],
  nuts: ["peanut", "tree_nut"],
  nut: ["peanut", "tree_nut"],
};

export function normalizeDietInput(raw: string): DietPreference | null {
  const key = raw.trim().toLowerCase();
  return DIET_ALIAS_MAP[key] ?? null;
}

export function toApiDiet(diet: DietPreference): ApiDietValue {
  return diet === "egg" ? "eggetarian" : diet;
}

export function normalizeAllergenInput(rawList: string[]): {
  codes: CanonicalAllergen[];
  invalid: string[];
} {
  const codesSet = new Set<CanonicalAllergen>();
  const invalid: string[] = [];

  for (const raw of rawList) {
    const key = normalizeAllergenCode(raw);
    const mapped = ALLERGEN_ALIAS_MAP[key];
    if (!mapped) {
      invalid.push(raw);
      continue;
    }
    for (const code of mapped) {
      codesSet.add(code);
    }
  }

  return {
    codes: Array.from(codesSet).sort(),
    invalid,
  };
}

export const dietSchema = z
  .string()
  .trim()
  .min(1, "diet is required")
  .transform((val, ctx): DietPreference => {
    const normalized = normalizeDietInput(val);
    if (!normalized) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Unsupported diet value. Allowed: veg, nonveg, jain, eggetarian (or egg)",
      });
      return z.NEVER;
    }
    return normalized;
  });

export const allergensSchema = z
  .array(z.string().trim().min(1, "Allergen entry must not be empty").max(40))
  .max(20, "Too many allergens specified")
  .transform((items, ctx): CanonicalAllergen[] => {
    const { codes, invalid } = normalizeAllergenInput(items);
    if (invalid.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unsupported allergen(s): ${invalid.join(", ")}. Supported: ${CANONICAL_ALLERGENS.join(", ")}`,
      });
      return z.NEVER;
    }
    return codes;
  });

export const budgetSchema = z
  .number()
  .int("budget must be a whole number in rupees")
  .positive("budget must be greater than 0")
  .max(100000, "budget must not exceed 100000");

export const citySchema = z
  .string()
  .trim()
  .min(2, "city must be at least 2 characters")
  .max(100, "city must not exceed 100 characters");
