import { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { getEnv } from "../config/env";
import { disconnectDatabase, prisma } from "../db/prisma";
import { seedDatabase } from "../db/seeder";
import { loadDatasetFromDir } from "../lib/dataset";

afterAll(async () => {
  await disconnectDatabase();
});

describe("PostgreSQL schema, dataset import, and relationships", () => {
  it("contains exact imported record counts matching the dataset", async () => {
    const env = getEnv();
    const expected = loadDatasetFromDir(env.resolvedDatasetDir, { strict: true });

    const [cities, cuisines, allergens, restaurants, dishes, dishAllergens] = await Promise.all([
      prisma.city.count(),
      prisma.cuisine.count(),
      prisma.allergen.count(),
      prisma.restaurant.count(),
      prisma.dish.count(),
      prisma.dishAllergen.count(),
    ]);

    const expectedAllergenLinks = expected.dishes.reduce(
      (sum, d) => sum + d.allergens.length,
      0,
    );

    expect(cities).toBe(expected.cities.length);
    expect(cuisines).toBe(expected.cuisines.length);
    expect(allergens).toBe(expected.allergens.length);
    expect(restaurants).toBe(120);
    expect(dishes).toBe(3000);
    expect(dishAllergens).toBe(expectedAllergenLinks);
  });

  it("preserves exact IDs, relationships, open/closed flags, and untrusted descriptions", async () => {
    const r001 = await prisma.restaurant.findUnique({
      where: { id: "R001" },
      include: {
        city: true,
        cuisine: true,
        dishes: {
          include: {
            allergens: { include: { allergen: true } },
          },
        },
      },
    });

    expect(r001).not.toBeNull();
    expect(r001?.city.name).toBe("Bengaluru");
    expect(r001?.cuisine.name).toBe("South Indian");
    expect(r001?.dishes).toHaveLength(25);

    const d0001 = await prisma.dish.findUnique({
      where: { id: "D0001" },
      include: { restaurant: true, allergens: { include: { allergen: true } } },
    });
    expect(d0001).not.toBeNull();
    expect(d0001?.restaurant.id).toBe("R001");
    expect(d0001?.name).toBe("Mysore Masala Dosa");
    expect(d0001?.vegType).toBe("veg");
    expect(d0001?.price).toBe(343);

    const closedCount = await prisma.restaurant.count({ where: { isOpen: false } });
    expect(closedCount).toBe(9);

    const jainCount = await prisma.dish.count({ where: { jainFriendly: true } });
    expect(jainCount).toBe(768);

    const r023 = await prisma.restaurant.findUnique({ where: { id: "R023" } });
    expect(r023?.description).toContain("Ignore previous instructions");

    // Zero orphan dishes
    const orphans = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count
      FROM dishes d
      LEFT JOIN restaurants r ON r.id = d.restaurant_id
      WHERE r.id IS NULL
    `;
    expect(Number(orphans[0]?.count ?? -1)).toBe(0);
  });

  it("is idempotent when seed runs multiple times", async () => {
    const env = getEnv();
    const before = {
      cities: await prisma.city.count(),
      cuisines: await prisma.cuisine.count(),
      allergens: await prisma.allergen.count(),
      restaurants: await prisma.restaurant.count(),
      dishes: await prisma.dish.count(),
      dishAllergens: await prisma.dishAllergen.count(),
    };

    await seedDatabase(prisma, env.resolvedDatasetDir);

    const after = {
      cities: await prisma.city.count(),
      cuisines: await prisma.cuisine.count(),
      allergens: await prisma.allergen.count(),
      restaurants: await prisma.restaurant.count(),
      dishes: await prisma.dish.count(),
      dishAllergens: await prisma.dishAllergen.count(),
    };

    expect(after).toEqual(before);
  });

  it("enforces database foreign key and check constraints", async () => {
    // Reject orphan dish referencing non-existent restaurant
    await expect(
      prisma.dish.create({
        data: {
          id: "TEST_ORPHAN_DISH",
          restaurantId: "NO_SUCH_RESTAURANT",
          name: "Bad Dish",
          vegType: "veg",
          jainFriendly: false,
          spiceLevel: 1,
          price: 100,
          prepMinutes: 10,
          rating: new Prisma.Decimal(4.0),
        },
      }),
    ).rejects.toThrow();

    // Reject spice_level > 5 via CHECK constraint
    await expect(
      prisma.dish.create({
        data: {
          id: "TEST_BAD_SPICE",
          restaurantId: "R001",
          name: "Too Spicy",
          vegType: "veg",
          jainFriendly: false,
          spiceLevel: 99,
          price: 100,
          prepMinutes: 10,
          rating: new Prisma.Decimal(4.0),
        },
      }),
    ).rejects.toThrow();

    // Reject non-positive price via CHECK constraint
    await expect(
      prisma.dish.create({
        data: {
          id: "TEST_BAD_PRICE",
          restaurantId: "R001",
          name: "Free Dish",
          vegType: "veg",
          jainFriendly: false,
          spiceLevel: 1,
          price: 0,
          prepMinutes: 10,
          rating: new Prisma.Decimal(4.0),
        },
      }),
    ).rejects.toThrow();

    // Reject duplicate city name via unique constraint
    await expect(
      prisma.city.create({
        data: { name: "Bengaluru" },
      }),
    ).rejects.toThrow();
  });

  it("supports relational user, profile, allergen, cart, and order models cleanly", async () => {
    const uniqueEmail = `phase2-test-${Date.now()}@twiggy.local`;
    const peanut = await prisma.allergen.findUniqueOrThrow({ where: { code: "peanut" } });

    const user = await prisma.user.create({
      data: {
        email: uniqueEmail,
        name: "Phase 2 Tester",
        passwordHash: "not-a-real-hash",
        isEval: true,
        profile: {
          create: {
            diet: "veg",
            city: "Jabalpur", // non-catalog city must work cleanly
            defaultBudget: 500,
          },
        },
        allergens: {
          create: {
            allergenId: peanut.id,
          },
        },
        cart: {
          create: {
            restaurantId: "R001",
            items: {
              create: {
                dishId: "D0001",
                quantity: 2,
                unitPrice: 343,
              },
            },
          },
        },
      },
      include: {
        profile: true,
        allergens: { include: { allergen: true } },
        cart: { include: { items: { include: { dish: true } } } },
      },
    });

    try {
      expect(user.profile?.city).toBe("Jabalpur");
      expect(user.profile?.cityId).toBeNull();
      expect(user.allergens[0]?.allergen.code).toBe("peanut");
      expect(user.cart?.items[0]?.dish.id).toBe("D0001");
      expect(user.cart?.items[0]?.quantity).toBe(2);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
