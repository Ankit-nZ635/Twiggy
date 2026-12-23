import type { DietPreference, Prisma, VegType } from "@prisma/client";
import { prisma } from "../db/prisma";
import { BusinessRuleError, ConflictError } from "../lib/errors";
import { toApiDiet } from "../lib/preferences";

export interface DishSafetySubject {
  id: string;
  name: string;
  vegType: VegType;
  jainFriendly: boolean;
  allergensKnown: boolean;
  isAvailable: boolean;
  allergens: { allergen: { code: string } }[];
}

export interface RestaurantSafetySubject {
  id: string;
  name: string;
  isOpen: boolean;
}

export interface UserSafetyProfile {
  diet: DietPreference;
  allergens: string[];
  defaultBudget: number | null;
}

export type DbClient = Prisma.TransactionClient | typeof prisma;

export async function loadUserSafetyProfile(
  db: DbClient,
  userId: string,
): Promise<UserSafetyProfile> {
  const [profile, userAllergens] = await Promise.all([
    db.userProfile.findUnique({
      where: { userId },
      select: { diet: true, defaultBudget: true },
    }),
    db.userAllergen.findMany({
      where: { userId },
      select: { allergen: { select: { code: true } } },
    }),
  ]);

  return {
    diet: profile?.diet ?? "veg",
    allergens: userAllergens.map((ua) => ua.allergen.code).sort(),
    defaultBudget: profile?.defaultBudget ?? null,
  };
}

export function isDishCompatibleWithDiet(
  dish: { vegType: VegType; jainFriendly: boolean },
  diet: DietPreference,
): boolean {
  switch (diet) {
    case "veg":
      return dish.vegType === "veg";
    case "jain":
      return dish.vegType === "veg" && dish.jainFriendly;
    case "egg":
      return dish.vegType === "veg" || dish.vegType === "egg";
    case "nonveg":
      return true;
  }
}

export function buildDietDishWhere(diet: DietPreference): Prisma.DishWhereInput {
  switch (diet) {
    case "veg":
      return { vegType: "veg" };
    case "jain":
      return { vegType: "veg", jainFriendly: true };
    case "egg":
      return { vegType: { in: ["veg", "egg"] } };
    case "nonveg":
      return {};
  }
}

export function findConflictingAllergens(
  dish: { allergensKnown: boolean; allergens: { allergen: { code: string } }[] },
  restrictedAllergens: string[],
): { blocked: boolean; missingInfo: boolean; matched: string[] } {
  if (restrictedAllergens.length === 0) {
    return { blocked: false, missingInfo: false, matched: [] };
  }

  // Fail closed: missing allergen metadata must NEVER be assumed safe for a user with restrictions.
  if (!dish.allergensKnown) {
    return { blocked: true, missingInfo: true, matched: [] };
  }

  const restrictedSet = new Set(restrictedAllergens);
  const matched = dish.allergens
    .map((a) => a.allergen.code)
    .filter((code) => restrictedSet.has(code))
    .sort();

  return {
    blocked: matched.length > 0,
    missingInfo: false,
    matched,
  };
}

export function assertRestaurantOpen(restaurant: RestaurantSafetySubject): void {
  if (!restaurant.isOpen) {
    throw new ConflictError(
      `Restaurant "${restaurant.name}" (${restaurant.id}) is currently closed and not accepting orders.`,
      "RESTAURANT_CLOSED",
    );
  }
}

export function assertDishSafeForUser(
  dish: DishSafetySubject,
  restaurant: RestaurantSafetySubject,
  profile: UserSafetyProfile,
): void {
  assertRestaurantOpen(restaurant);

  if (!dish.isAvailable) {
    throw new BusinessRuleError(
      `Dish "${dish.name}" (${dish.id}) is currently unavailable.`,
      "DISH_UNAVAILABLE",
    );
  }

  if (!isDishCompatibleWithDiet(dish, profile.diet)) {
    const apiDiet = toApiDiet(profile.diet);
    const reason =
      profile.diet === "jain"
        ? `Dish "${dish.name}" is not Jain-friendly`
        : `Dish "${dish.name}" (${dish.vegType}) violates your ${apiDiet} dietary preference`;
    throw new BusinessRuleError(reason, "DIET_VIOLATION", {
      dishId: dish.id,
      dishVegType: dish.vegType,
      dishJainFriendly: dish.jainFriendly,
      userDiet: apiDiet,
    });
  }

  const allergenCheck = findConflictingAllergens(dish, profile.allergens);
  if (allergenCheck.missingInfo) {
    throw new BusinessRuleError(
      `Allergen information is unavailable for "${dish.name}"; cannot verify safety against your allergen restrictions.`,
      "ALLERGEN_INFO_MISSING",
      {
        dishId: dish.id,
        restrictedAllergens: profile.allergens,
      },
    );
  }

  if (allergenCheck.blocked) {
    throw new BusinessRuleError(
      `Dish "${dish.name}" contains restricted allergen(s): ${allergenCheck.matched.join(", ")}.`,
      "ALLERGEN_VIOLATION",
      {
        dishId: dish.id,
        matchedAllergens: allergenCheck.matched,
      },
    );
  }
}
