import type { DietPreference } from "@prisma/client";
import { prisma } from "../db/prisma";
import { NotFoundError } from "../lib/errors";
import { toApiDiet, type ApiDietValue, type CanonicalAllergen } from "../lib/preferences";

export interface ProfileResponse {
  id: string;
  name: string;
  email: string;
  isEval: boolean;
  diet: ApiDietValue;
  city: string | null;
  budget: number | null;
  allergens: string[];
  address: string | null;
  addresses: {
    id: string;
    label: string;
    line1: string;
    city: string;
    pincode: string | null;
    lat: number | null;
    lng: number | null;
    isDefault: boolean;
  }[];
  updatedAt: string;
}

export interface UpdateProfileInput {
  name?: string;
  address?: string | null;
  city?: string;
  diet?: DietPreference;
  allergens?: CanonicalAllergen[];
  budget?: number | null;
}

async function resolveCatalogCityId(cityName: string): Promise<string | null> {
  const trimmed = cityName.trim();
  if (!trimmed) return null;
  const match = await prisma.city.findFirst({
    where: { name: { equals: trimmed, mode: "insensitive" } },
    select: { id: true },
  });
  return match?.id ?? null;
}

async function loadFormattedProfile(userId: string): Promise<ProfileResponse> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      isEval: true,
      updatedAt: true,
      profile: {
        select: {
          diet: true,
          city: true,
          defaultBudget: true,
          updatedAt: true,
        },
      },
      allergens: {
        select: {
          allergen: {
            select: { code: true },
          },
        },
      },
      addresses: {
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
        select: {
          id: true,
          label: true,
          line1: true,
          city: true,
          pincode: true,
          lat: true,
          lng: true,
          isDefault: true,
        },
      },
    },
  });

  if (!user) {
    throw new NotFoundError("User profile not found");
  }

  const defaultAddr = user.addresses.find((a) => a.isDefault) ?? user.addresses[0] ?? null;
  const allergens = user.allergens.map((ua) => ua.allergen.code).sort();
  const city = user.profile?.city ? user.profile.city : null;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    isEval: user.isEval,
    diet: toApiDiet(user.profile?.diet ?? "veg"),
    city,
    budget: user.profile?.defaultBudget ?? null,
    allergens,
    address: defaultAddr?.line1 ?? null,
    addresses: user.addresses.map((a) => ({
      id: a.id,
      label: a.label,
      line1: a.line1,
      city: a.city,
      pincode: a.pincode,
      lat: a.lat !== null ? Number(a.lat) : null,
      lng: a.lng !== null ? Number(a.lng) : null,
      isDefault: a.isDefault,
    })),
    updatedAt: (user.profile?.updatedAt ?? user.updatedAt).toISOString(),
  };
}

export async function getProfile(userId: string): Promise<ProfileResponse> {
  return loadFormattedProfile(userId);
}

export async function updateProfile(
  userId: string,
  input: UpdateProfileInput,
): Promise<ProfileResponse> {
  const cityId = input.city !== undefined ? await resolveCatalogCityId(input.city) : undefined;

  await prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        profile: { select: { city: true } },
        addresses: {
          where: { isDefault: true },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!existing) {
      throw new NotFoundError("User not found");
    }

    // 1. Update allowlisted User name only
    if (input.name !== undefined) {
      await tx.user.update({
        where: { id: userId },
        data: { name: input.name },
      });
    }

    // 2. Upsert allowlisted UserProfile fields
    const profileUpdate: {
      diet?: DietPreference;
      city?: string;
      cityId?: string | null;
      defaultBudget?: number | null;
    } = {};

    if (input.diet !== undefined) profileUpdate.diet = input.diet;
    if (input.city !== undefined) {
      profileUpdate.city = input.city;
      profileUpdate.cityId = cityId ?? null;
    }
    if (input.budget !== undefined) profileUpdate.defaultBudget = input.budget;

    await tx.userProfile.upsert({
      where: { userId },
      update: profileUpdate,
      create: {
        userId,
        diet: input.diet ?? "veg",
        city: input.city ?? "",
        cityId: cityId ?? null,
        defaultBudget: input.budget ?? null,
      },
    });

    // 3. Replace UserAllergen join rows atomically when provided
    if (input.allergens !== undefined) {
      await tx.userAllergen.deleteMany({ where: { userId } });

      if (input.allergens.length > 0) {
        const allergenRows = await tx.allergen.findMany({
          where: { code: { in: input.allergens } },
          select: { id: true, code: true },
        });
        const idByCode = new Map(allergenRows.map((a) => [a.code, a.id]));
        const missing = input.allergens.filter((code) => !idByCode.has(code));
        if (missing.length > 0) {
          throw new Error(`Missing canonical allergen(s) in database: ${missing.join(", ")}`);
        }

        await tx.userAllergen.createMany({
          data: input.allergens.map((code) => ({
            userId,
            allergenId: idByCode.get(code)!,
          })),
          skipDuplicates: true,
        });
      }
    }

    // 4. Sync default Address when `address` is provided
    const effectiveCity = input.city ?? existing.profile?.city ?? "";
    const defaultAddress = existing.addresses[0];

    if (input.address === null) {
      if (defaultAddress) {
        await tx.address.delete({ where: { id: defaultAddress.id } });
      }
    } else if (input.address !== undefined) {
      if (defaultAddress) {
        await tx.address.update({
          where: { id: defaultAddress.id },
          data: {
            line1: input.address,
            city: effectiveCity,
          },
        });
      } else {
        await tx.address.create({
          data: {
            userId,
            label: "Default",
            line1: input.address,
            city: effectiveCity,
            isDefault: true,
          },
        });
      }
    } else if (input.city !== undefined && defaultAddress) {
      await tx.address.update({
        where: { id: defaultAddress.id },
        data: { city: effectiveCity },
      });
    }
  });

  return loadFormattedProfile(userId);
}
