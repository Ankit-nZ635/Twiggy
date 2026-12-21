import { Prisma, PrismaClient } from "@prisma/client";
import {
  formatAllergenLabel,
  loadDatasetFromDir,
  type LoadedDataset,
} from "../lib/dataset";

export interface SeedSummary {
  cities: number;
  cuisines: number;
  allergens: number;
  restaurants: number;
  dishes: number;
  dishAllergens: number;
  issuesSkipped: number;
  durationMs: number;
}

const BATCH_SIZE = 250;

export async function seedFromLoadedDataset(
  client: PrismaClient,
  dataset: LoadedDataset,
): Promise<SeedSummary> {
  const started = Date.now();

  const summary = await client.$transaction(
    async (tx) => {
      // 1. Seed lookup tables idempotently
      for (const name of dataset.cities) {
        await tx.city.upsert({
          where: { name },
          update: {},
          create: { name },
        });
      }

      for (const name of dataset.cuisines) {
        await tx.cuisine.upsert({
          where: { name },
          update: {},
          create: { name },
        });
      }

      for (const code of dataset.allergens) {
        const label = formatAllergenLabel(code);
        await tx.allergen.upsert({
          where: { code },
          update: { label },
          create: { code, label },
        });
      }

      // Build ID lookup maps
      const [cities, cuisines, allergens] = await Promise.all([
        tx.city.findMany({ select: { id: true, name: true } }),
        tx.cuisine.findMany({ select: { id: true, name: true } }),
        tx.allergen.findMany({ select: { id: true, code: true } }),
      ]);

      const cityIdByName = new Map(cities.map((c) => [c.name, c.id]));
      const cuisineIdByName = new Map(cuisines.map((c) => [c.name, c.id]));
      const allergenIdByCode = new Map(allergens.map((a) => [a.code, a.id]));

      // 2. Upsert restaurants preserving exact IDs (R001..R120) and untrusted descriptions verbatim
      for (const r of dataset.restaurants) {
        const cityId = cityIdByName.get(r.city);
        const cuisineId = cuisineIdByName.get(r.cuisine);
        if (!cityId || !cuisineId) {
          throw new Error(`Missing lookup FK for restaurant ${r.id} (${r.city} / ${r.cuisine})`);
        }

        await tx.restaurant.upsert({
          where: { id: r.id },
          update: {
            name: r.name,
            cityId,
            cuisineId,
            description: r.description,
            lat: new Prisma.Decimal(r.lat),
            lng: new Prisma.Decimal(r.lng),
            rating: new Prisma.Decimal(r.rating),
            openHours: r.open_hours,
            isOpen: r.is_open,
            priceBand: r.price_band,
          },
          create: {
            id: r.id,
            name: r.name,
            cityId,
            cuisineId,
            description: r.description,
            lat: new Prisma.Decimal(r.lat),
            lng: new Prisma.Decimal(r.lng),
            rating: new Prisma.Decimal(r.rating),
            openHours: r.open_hours,
            isOpen: r.is_open,
            priceBand: r.price_band,
          },
        });
      }

      // 3. Upsert dishes preserving exact IDs (D0001..D3000) in chunks for predictable speed
      for (let i = 0; i < dataset.dishes.length; i += BATCH_SIZE) {
        const chunk = dataset.dishes.slice(i, i + BATCH_SIZE);
        await Promise.all(
          chunk.map((d) =>
            tx.dish.upsert({
              where: { id: d.id },
              update: {
                restaurantId: d.restaurantId,
                name: d.name,
                vegType: d.vegType,
                jainFriendly: d.jainFriendly,
                spiceLevel: d.spiceLevel,
                price: d.price,
                prepMinutes: d.prepMinutes,
                rating: new Prisma.Decimal(d.rating),
                allergensKnown: d.allergensKnown,
              },
              create: {
                id: d.id,
                restaurantId: d.restaurantId,
                name: d.name,
                vegType: d.vegType,
                jainFriendly: d.jainFriendly,
                spiceLevel: d.spiceLevel,
                price: d.price,
                prepMinutes: d.prepMinutes,
                rating: new Prisma.Decimal(d.rating),
                allergensKnown: d.allergensKnown,
                isAvailable: true,
              },
            }),
          ),
        );
      }

      // 4. Sync DishAllergen join rows idempotently (no duplicates, stale links removed on re-seed)
      const dishIds = dataset.dishes.map((d) => d.id);
      if (dishIds.length > 0) {
        await tx.dishAllergen.deleteMany({
          where: { dishId: { in: dishIds } },
        });
      }

      const dishAllergenRows: { dishId: string; allergenId: string }[] = [];
      for (const d of dataset.dishes) {
        for (const code of d.allergens) {
          const allergenId = allergenIdByCode.get(code);
          if (!allergenId) {
            throw new Error(`Missing allergen lookup FK for code "${code}" on dish ${d.id}`);
          }
          dishAllergenRows.push({ dishId: d.id, allergenId });
        }
      }

      for (let i = 0; i < dishAllergenRows.length; i += BATCH_SIZE) {
        const chunk = dishAllergenRows.slice(i, i + BATCH_SIZE);
        await tx.dishAllergen.createMany({
          data: chunk,
          skipDuplicates: true,
        });
      }

      return {
        cities: dataset.cities.length,
        cuisines: dataset.cuisines.length,
        allergens: dataset.allergens.length,
        restaurants: dataset.restaurants.length,
        dishes: dataset.dishes.length,
        dishAllergens: dishAllergenRows.length,
        issuesSkipped: dataset.issues.length,
      };
    },
    {
      maxWait: 15000,
      timeout: 120000,
    },
  );

  return {
    ...summary,
    durationMs: Date.now() - started,
  };
}

export async function seedDatabase(
  client: PrismaClient,
  datasetDir: string,
): Promise<SeedSummary> {
  const dataset = loadDatasetFromDir(datasetDir, { strict: true });
  return seedFromLoadedDataset(client, dataset);
}
