import { getEnv } from "../src/config/env";
import { disconnectDatabase, prisma } from "../src/db/prisma";
import { seedDatabase } from "../src/db/seeder";
import { logger } from "../src/lib/logger";

async function main(): Promise<void> {
  const env = getEnv();
  logger.info("Starting idempotent dataset seed", { datasetDir: env.resolvedDatasetDir });

  const summary = await seedDatabase(prisma, env.resolvedDatasetDir);

  const [cityCount, cuisineCount, allergenCount, restaurantCount, dishCount, dishAllergenCount] =
    await Promise.all([
      prisma.city.count(),
      prisma.cuisine.count(),
      prisma.allergen.count(),
      prisma.restaurant.count(),
      prisma.dish.count(),
      prisma.dishAllergen.count(),
    ]);

  logger.info("Dataset seed completed successfully", {
    seeded: summary,
    dbTotals: {
      cities: cityCount,
      cuisines: cuisineCount,
      allergens: allergenCount,
      restaurants: restaurantCount,
      dishes: dishCount,
      dishAllergens: dishAllergenCount,
    },
  });
}

main()
  .catch((err) => {
    logger.error("Dataset seed failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDatabase();
  });
