import { OrderStatus, Prisma } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { disconnectDatabase, prisma } from "../db/prisma";
import { calculateDeliveryEta, haversineDistanceKm } from "../services/etaService";
import {
  advanceOrderStatus,
  clearAllSimulationTimers,
  scheduleOrderSimulation,
} from "../services/orderSimulator";

const app = createApp();
const createdUserIds: string[] = [];
const tempDishIds: string[] = [];

async function createEvalSession(profile: {
  diet: "veg" | "nonveg" | "jain" | "eggetarian";
  allergens?: string[];
  city: string;
  budget?: number;
}): Promise<{ token: string; userId: string }> {
  const res = await request(app).post("/api/eval/token").send({
    diet: profile.diet,
    allergens: profile.allergens ?? [],
    city: profile.city,
    budget: profile.budget,
  });
  expect(res.status).toBe(201);
  const token = res.body.token as string;
  const prof = await request(app)
    .get("/api/profile")
    .set("Authorization", `Bearer ${token}`);
  expect(prof.status).toBe(200);
  const userId = prof.body.id as string;
  createdUserIds.push(userId);
  return { token, userId };
}

let openRestId = "";
let closedRestId = "";
let openRestCoords = { lat: 12.97, lng: 77.59 };
let openRestCity = "Bengaluru";

let vegSafeDishId = "";
let vegSafeDishPrice = 0;
let nonvegDishId = "";
let eggDishId = "";
let nonJainVegDishId = "";
let jainSafeDishId = "";
let peanutDishId = "";
let otherOpenRestVegDishId = "";
let highPriceVegDishId = "";

let unavailableDishId = "TEST_UNAVAILABLE_DISH_P3";
let unknownAllergenDishId = "TEST_UNKNOWN_ALLERGEN_DISH_P3";

beforeAll(async () => {
  // Locate real seeded records across dataset (never modify existing 120/3000 records)
  const openRests = await prisma.restaurant.findMany({
    where: { isOpen: true },
    include: {
      city: { select: { name: true } },
      dishes: {
        include: { allergens: { include: { allergen: { select: { code: true } } } } },
      },
    },
    orderBy: { id: "asc" },
  });

  const closedRest = await prisma.restaurant.findFirstOrThrow({
    where: { isOpen: false },
    include: { dishes: true },
  });
  closedRestId = closedRest.id;

  // Pick an open restaurant that has veg (no allergens), nonveg, egg, non-jain veg, jain, and peanut dishes
  for (const r of openRests) {
    const vegNoAlg = r.dishes.find(
      (d) => d.vegType === "veg" && d.allergens.length === 0 && d.isAvailable,
    );
    const nv = r.dishes.find((d) => d.vegType === "nonveg" && d.isAvailable);
    const egg = r.dishes.find((d) => d.vegType === "egg" && d.isAvailable);
    const nonJain = r.dishes.find(
      (d) => d.vegType === "veg" && !d.jainFriendly && d.allergens.length === 0 && d.isAvailable,
    );
    const jain = r.dishes.find(
      (d) => d.jainFriendly && d.allergens.length === 0 && d.isAvailable,
    );
    const peanut = r.dishes.find(
      (d) => d.allergens.some((a) => a.allergen.code === "peanut") && d.isAvailable,
    );

    if (vegNoAlg && nv && egg && nonJain && jain && peanut) {
      openRestId = r.id;
      openRestCoords = { lat: Number(r.lat), lng: Number(r.lng) };
      openRestCity = r.city.name;
      vegSafeDishId = vegNoAlg.id;
      vegSafeDishPrice = vegNoAlg.price;
      nonvegDishId = nv.id;
      eggDishId = egg.id;
      nonJainVegDishId = nonJain.id;
      jainSafeDishId = jain.id;
      peanutDishId = peanut.id;
      break;
    }
  }

  // Fallback searches in case no single restaurant holds all 6 categories
  if (!openRestId) {
    const first = openRests[0]!;
    openRestId = first.id;
    openRestCoords = { lat: Number(first.lat), lng: Number(first.lng) };
    openRestCity = first.city.name;
    const anyVeg = await prisma.dish.findFirstOrThrow({
      where: {
        isAvailable: true,
        vegType: "veg",
        allergens: { none: {} },
        restaurant: { isOpen: true },
      },
    });
    vegSafeDishId = anyVeg.id;
    vegSafeDishPrice = anyVeg.price;
    openRestId = anyVeg.restaurantId;
  }

  const getDishIfMissing = async (
    current: string,
    where: Prisma.DishWhereInput,
  ): Promise<string> => {
    if (current) return current;
    const d = await prisma.dish.findFirstOrThrow({
      where: { ...where, isAvailable: true, restaurant: { isOpen: true } },
    });
    return d.id;
  };

  nonvegDishId = await getDishIfMissing(nonvegDishId, { vegType: "nonveg" });
  eggDishId = await getDishIfMissing(eggDishId, { vegType: "egg" });
  nonJainVegDishId = await getDishIfMissing(nonJainVegDishId, {
    vegType: "veg",
    jainFriendly: false,
    allergens: { none: {} },
  });
  jainSafeDishId = await getDishIfMissing(jainSafeDishId, {
    jainFriendly: true,
    allergens: { none: {} },
  });
  peanutDishId = await getDishIfMissing(peanutDishId, {
    allergens: { some: { allergen: { code: "peanut" } } },
  });

  const otherDish = await prisma.dish.findFirstOrThrow({
    where: {
      restaurantId: { not: openRestId },
      restaurant: { isOpen: true },
      vegType: "veg",
      isAvailable: true,
      allergens: { none: {} },
    },
  });
  otherOpenRestVegDishId = otherDish.id;

  const pricey = await prisma.dish.findFirstOrThrow({
    where: {
      restaurant: { isOpen: true },
      vegType: "veg",
      isAvailable: true,
      allergens: { none: {} },
      price: { gte: 250 },
    },
    orderBy: { price: "desc" },
  });
  highPriceVegDishId = pricey.id;

  // Create two isolated temporary dishes (deleted in afterAll) to test unavailable & unknown allergen rules
  await prisma.dish.createMany({
    data: [
      {
        id: unavailableDishId,
        restaurantId: openRestId,
        name: "Sold Out Special",
        vegType: "veg",
        jainFriendly: true,
        spiceLevel: 1,
        price: 150,
        prepMinutes: 10,
        rating: new Prisma.Decimal(4.2),
        allergensKnown: true,
        isAvailable: false,
      },
      {
        id: unknownAllergenDishId,
        restaurantId: openRestId,
        name: "Unknown Allergen Bowl",
        vegType: "veg",
        jainFriendly: true,
        spiceLevel: 1,
        price: 180,
        prepMinutes: 12,
        rating: new Prisma.Decimal(4.0),
        allergensKnown: false,
        isAvailable: true,
      },
    ],
    skipDuplicates: true,
  });
  tempDishIds.push(unavailableDishId, unknownAllergenDishId);
});

afterAll(async () => {
  clearAllSimulationTimers();
  if (createdUserIds.length > 0) {
    // Orders restrict user deletion, so remove orders first for test users
    await prisma.order.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (tempDishIds.length > 0) {
    await prisma.dish.deleteMany({ where: { id: { in: tempDishIds } } });
  }
  await disconnectDatabase();
});

describe("Phase 3: Twiggy Commerce API (M2)", () => {
  describe("Delivery ETA calculation", () => {
    it("computes Haversine ETA accurately, uses city centroid when coords absent, and returns null when location is insufficient", () => {
      const dist = haversineDistanceKm(
        { lat: 12.9716, lng: 77.5946 },
        { lat: 13.0166, lng: 77.5946 },
      );
      expect(dist).toBeGreaterThan(4.5);
      expect(dist).toBeLessThan(5.5);

      const exact = calculateDeliveryEta({
        prepMinutes: 15,
        restaurantCoords: { lat: 12.9716, lng: 77.5946 },
        restaurantCity: "Bengaluru",
        deliveryLocation: { lat: 13.0166, lng: 77.5946 },
        speedKmh: 25,
      });
      expect(exact.basis).toBe("exact_coordinates");
      expect(exact.etaMinutes).toBe(15 + Math.ceil((dist / 25) * 60));

      const centroidMap = new Map([["bengaluru", { lat: 12.98, lng: 77.6 }]]);
      const est = calculateDeliveryEta({
        prepMinutes: 12,
        restaurantCoords: { lat: 12.97, lng: 77.59 },
        restaurantCity: "Bengaluru",
        deliveryLocation: { city: "Bengaluru" },
        cityCentroids: centroidMap,
        speedKmh: 25,
      });
      expect(est.basis).toBe("city_centroid_estimate");
      expect(est.etaMinutes).not.toBeNull();

      const missing = calculateDeliveryEta({
        prepMinutes: 12,
        restaurantCoords: { lat: 12.97, lng: 77.59 },
        restaurantCity: "Bengaluru",
        deliveryLocation: { city: "Jabalpur" },
        cityCentroids: centroidMap,
        speedKmh: 25,
      });
      expect(missing.basis).toBe("insufficient_location");
      expect(missing.etaMinutes).toBeNull();
      expect(missing.travelMinutes).toBeNull();
    });
  });

  describe("Restaurant Search & Details", () => {
    it("searches and filters restaurants by city, cuisine, diet, price, rating, availability, pagination, and ETA", async () => {
      const all = await request(app).get("/api/restaurants?limit=100");
      expect(all.status).toBe(200);
      expect(all.body.pagination.total).toBe(120);
      expect(all.body.restaurants).toHaveLength(100);

      const filtered = await request(app).get(
        `/api/restaurants?city=Bengaluru&cuisine=Indian&diet=veg&maxPrice=300&minRating=4&maxEta=45&available=true&sort=eta_asc`,
      );
      expect(filtered.status).toBe(200);
      expect(filtered.body.restaurants.length).toBeGreaterThan(0);
      for (const r of filtered.body.restaurants) {
        expect(r.city).toBe("Bengaluru");
        expect(r.cuisine.toLowerCase()).toContain("indian");
        expect(r.rating).toBeGreaterThanOrEqual(4);
        expect(r.isOpen).toBe(true);
        expect(r.eta.etaMinutes).toBeLessThanOrEqual(45);
        expect(r.untrustedDescription).toBe(true);
      }

      // Closed restaurant filter returns exactly 9
      const closed = await request(app).get("/api/restaurants?available=false");
      expect(closed.status).toBe(200);
      expect(closed.body.pagination.total).toBe(9);

      // Empty search result
      const empty = await request(app).get("/api/restaurants?city=Atlantis");
      expect(empty.status).toBe(200);
      expect(empty.body.restaurants).toEqual([]);
      expect(empty.body.pagination.total).toBe(0);

      // Invalid query params rejected
      const badQuery = await request(app).get("/api/restaurants?minPrice=500&maxPrice=100");
      expect(badQuery.status).toBe(400);

      const partialCoords = await request(app).get("/api/restaurants?lat=12.97");
      expect(partialCoords.status).toBe(400);

      // Restaurant details (R001) & 404
      const r001 = await request(app).get("/api/restaurants/R001?city=Bengaluru");
      expect(r001.status).toBe(200);
      expect(r001.body.id).toBe("R001");
      expect(r001.body.untrustedDescription).toBe(true);
      expect(r001.body.menuSummary.totalDishes).toBe(openRestId === "R001" ? 27 : 25);
      expect(r001.body.eta.etaMinutes).not.toBeNull();

      const missing = await request(app).get("/api/restaurants/R999");
      expect(missing.status).toBe(404);
    });
  });

  describe("Menu Management", () => {
    it("retrieves and filters restaurant menus, excludes allergens fail-closed, and handles closed/invalid restaurants", async () => {
      const menu = await request(app).get(
        `/api/restaurants/${openRestId}/menu?diet=veg&maxPrice=400&allergens=peanuts&available=true&sort=price_asc`,
      );
      expect(menu.status).toBe(200);
      expect(menu.body.restaurant.id).toBe(openRestId);

      // Unknown-allergen temp dish MUST be excluded when allergen exclusion filter is applied
      expect(menu.body.dishes.some((d: { id: string }) => d.id === unknownAllergenDishId)).toBe(false);
      // Unavailable temp dish excluded when available=true
      expect(menu.body.dishes.some((d: { id: string }) => d.id === unavailableDishId)).toBe(false);

      for (const dish of menu.body.dishes) {
        expect(dish.vegType).toBe("veg");
        expect(dish.price).toBeLessThanOrEqual(400);
        expect(dish.allergens).not.toContain("peanut");
        expect(dish.allergensKnown).toBe(true);
      }

      // Closed restaurant returns notice cleanly
      const closedMenu = await request(app).get(`/api/restaurants/${closedRestId}/menu`);
      expect(closedMenu.status).toBe(200);
      expect(closedMenu.body.restaurant.isOpen).toBe(false);
      expect(closedMenu.body.restaurant.availabilityNotice).toContain("closed");

      // Invalid restaurant returns 404
      const missingMenu = await request(app).get("/api/restaurants/DOES_NOT_EXIST/menu");
      expect(missingMenu.status).toBe(404);
    });
  });

  describe("Cart Management, Isolation, and Diet/Allergen Guardrails", () => {
    it("enforces cart CRUD, server-side pricing, single-restaurant rule, and cross-user isolation", async () => {
      const alice = await createEvalSession({ diet: "veg", city: openRestCity });
      const bob = await createEvalSession({ diet: "veg", city: openRestCity });

      // Add safe veg dish to Alice's cart
      const add = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ dishId: vegSafeDishId, quantity: 2 });
      expect(add.status).toBe(201);
      expect(add.body.items).toHaveLength(1);
      expect(add.body.items[0].unitPrice).toBe(vegSafeDishPrice);
      expect(add.body.subtotal).toBe(vegSafeDishPrice * 2);
      expect(add.body.deliveryCharge).toBe(30);
      expect(add.body.total).toBe(vegSafeDishPrice * 2 + 30);

      const itemId = add.body.items[0].itemId as string;

      // Reject client-supplied price (mass-assignment / price tampering)
      const tampered = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ dishId: vegSafeDishId, quantity: 1, unitPrice: 1 });
      expect(tampered.status).toBe(400);

      // Reject mixing dishes from another restaurant
      const mixed = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ dishId: otherOpenRestVegDishId, quantity: 1 });
      expect(mixed.status).toBe(409);
      expect(mixed.body.error.code).toBe("DIFFERENT_RESTAURANT");

      // Reject zero/negative quantity on update
      const zeroQty = await request(app)
        .put(`/api/cart/items/${itemId}`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ quantity: 0 });
      expect(zeroQty.status).toBe(400);

      // Update quantity cleanly
      const updated = await request(app)
        .put(`/api/cart/items/${itemId}`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ quantity: 3 });
      expect(updated.status).toBe(200);
      expect(updated.body.subtotal).toBe(vegSafeDishPrice * 3);

      // Bob cannot see, update, or delete Alice's cart item
      const bobCart = await request(app)
        .get("/api/cart")
        .set("Authorization", `Bearer ${bob.token}`);
      expect(bobCart.status).toBe(200);
      expect(bobCart.body.items).toEqual([]);

      const bobUpdate = await request(app)
        .put(`/api/cart/items/${itemId}`)
        .set("Authorization", `Bearer ${bob.token}`)
        .send({ quantity: 1 });
      expect(bobUpdate.status).toBe(404);

      const bobDelete = await request(app)
        .delete(`/api/cart/items/${itemId}`)
        .set("Authorization", `Bearer ${bob.token}`);
      expect(bobDelete.status).toBe(404);

      // Remove item & verify cart empty + restaurant cleared
      const removed = await request(app)
        .delete(`/api/cart/items/${itemId}`)
        .set("Authorization", `Bearer ${alice.token}`);
      expect(removed.status).toBe(200);
      expect(removed.body.items).toEqual([]);
      expect(removed.body.restaurant).toBeNull();
      expect(removed.body.total).toBe(0);
    });

    it("blocks diet violations, allergen violations, unknown allergens, unavailable dishes, and closed restaurants", async () => {
      const veg = await createEvalSession({ diet: "veg", allergens: ["peanut"], city: openRestCity });
      const jain = await createEvalSession({ diet: "jain", city: openRestCity });
      const egg = await createEvalSession({ diet: "eggetarian", city: openRestCity });
      const nonveg = await createEvalSession({ diet: "nonveg", city: openRestCity });

      // Veg rejects nonveg & egg
      const vegNv = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: nonvegDishId, quantity: 1 });
      expect(vegNv.status).toBe(422);
      expect(vegNv.body.error.code).toBe("DIET_VIOLATION");

      const vegEgg = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: eggDishId, quantity: 1 });
      expect(vegEgg.status).toBe(422);
      expect(vegEgg.body.error.code).toBe("DIET_VIOLATION");

      // Veg with peanut allergy rejects peanut dish & unknown-allergen dish (fail closed!)
      const vegPeanut = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: peanutDishId, quantity: 1 });
      expect(vegPeanut.status).toBe(422);
      expect(vegPeanut.body.error.code).toBe("ALLERGEN_VIOLATION");

      const vegUnknownAlg = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: unknownAllergenDishId, quantity: 1 });
      expect(vegUnknownAlg.status).toBe(422);
      expect(vegUnknownAlg.body.error.code).toBe("ALLERGEN_INFO_MISSING");

      // Unavailable dish rejected
      const unavail = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: unavailableDishId, quantity: 1 });
      expect(unavail.status).toBe(422);
      expect(unavail.body.error.code).toBe("DISH_UNAVAILABLE");

      // Closed restaurant rejected (even for a veg allergen-free dish)
      const closedDish = await prisma.dish.findFirstOrThrow({
        where: { restaurant: { isOpen: false }, isAvailable: true },
      });
      const closedRes = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${veg.token}`)
        .send({ dishId: closedDish.id, quantity: 1 });
      expect(closedRes.status).toBe(409);
      expect(closedRes.body.error.code).toBe("RESTAURANT_CLOSED");

      // Jain rejects non-Jain veg dish, accepts Jain dish
      const jainBad = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${jain.token}`)
        .send({ dishId: nonJainVegDishId, quantity: 1 });
      expect(jainBad.status).toBe(422);
      expect(jainBad.body.error.code).toBe("DIET_VIOLATION");

      const jainOk = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${jain.token}`)
        .send({ dishId: jainSafeDishId, quantity: 1 });
      expect(jainOk.status).toBe(201);

      // Eggetarian accepts egg dish, rejects nonveg dish
      const eggOk = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${egg.token}`)
        .send({ dishId: eggDishId, quantity: 1 });
      expect(eggOk.status).toBe(201);

      const eggBad = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${egg.token}`)
        .send({ dishId: nonvegDishId, quantity: 1 });
      expect(eggBad.status).toBe(422);
      expect(eggBad.body.error.code).toBe("DIET_VIOLATION");

      // Nonveg accepts nonveg dish
      const nvOk = await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${nonveg.token}`)
        .send({ dishId: nonvegDishId, quantity: 1 });
      expect(nvOk.status).toBe(201);
    });
  });

  describe("Order Preview, Confirmation Security, Lifecycle, Cancellation & Budget Guardrail", () => {
    it("previews, rejects stale/invalid/replayed confirmations, places atomically, and tracks ownership", async () => {
      const alice = await createEvalSession({ diet: "veg", city: openRestCity, budget: 2000 });
      const bob = await createEvalSession({ diet: "veg", city: openRestCity, budget: 2000 });

      await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ address: "10 MG Road", city: openRestCity });

      await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ dishId: vegSafeDishId, quantity: 1 });

      // Preview does NOT create an order
      const preview = await request(app)
        .post("/api/orders/preview")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ lat: openRestCoords.lat + 0.02, lng: openRestCoords.lng });
      expect(preview.status).toBe(200);
      expect(typeof preview.body.confirmationId).toBe("string");
      expect(preview.body.eta.basis).toBe("exact_coordinates");
      expect(preview.body.total).toBe(vegSafeDishPrice + 30);

      const listBefore = await request(app)
        .get("/api/orders")
        .set("Authorization", `Bearer ${alice.token}`);
      expect(listBefore.body.orders).toEqual([]);

      // Modifying cart invalidates previous confirmation
      await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ dishId: vegSafeDishId, quantity: 1 });

      const staleRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ confirmationId: preview.body.confirmationId });
      expect(staleRes.status).toBe(409);
      expect(staleRes.body.error.code).toBe("CART_MODIFIED");

      // Re-preview after cart change
      const preview2 = await request(app)
        .post("/api/orders/preview")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({});
      expect(preview2.status).toBe(200);
      const confirmationId = preview2.body.confirmationId as string;

      // Expired confirmation ID is rejected cleanly
      const expiredPreview = await request(app)
        .post("/api/orders/preview")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({});
      expect(expiredPreview.status).toBe(200);
      const crypto = await import("node:crypto");
      const expiredHash = crypto
        .createHash("sha256")
        .update(expiredPreview.body.confirmationId as string)
        .digest("hex");
      await prisma.orderConfirmation.update({
        where: { confirmationHash: expiredHash },
        data: { expiresAt: new Date(Date.now() - 5000) },
      });
      const expiredRes = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ confirmationId: expiredPreview.body.confirmationId });
      expect(expiredRes.status).toBe(409);
      expect(expiredRes.body.error.code).toBe("CONFIRMATION_EXPIRED");

      // Bob cannot use Alice's confirmation ID
      const bobSteal = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${bob.token}`)
        .send({ confirmationId });
      expect(bobSteal.status).toBe(409);
      expect(bobSteal.body.error.code).toBe("CONFIRMATION_INVALID");

      // Concurrent duplicate placement race: exactly ONE succeeds (201), other rejected (409)
      const [pA, pB] = await Promise.all([
        request(app)
          .post("/api/orders")
          .set("Authorization", `Bearer ${alice.token}`)
          .send({ confirmationId }),
        request(app)
          .post("/api/orders")
          .set("Authorization", `Bearer ${alice.token}`)
          .send({ confirmationId }),
      ]);
      const statuses = [pA.status, pB.status].sort((x, y) => x - y);
      expect(statuses).toEqual([201, 409]);

      const placed = pA.status === 201 ? pA : pB;
      const orderId = placed.body.id as string;
      expect(placed.body.status).toBe("PLACED");
      expect(placed.body.subtotal).toBe(vegSafeDishPrice * 2);
      expect(placed.body.deliveryCharge).toBe(30);
      expect(placed.body.total).toBe(vegSafeDishPrice * 2 + 30);

      // Cart is now empty after order creation
      const cartAfter = await request(app)
        .get("/api/cart")
        .set("Authorization", `Bearer ${alice.token}`);
      expect(cartAfter.body.items).toEqual([]);

      // Bob cannot view or cancel Alice's order
      const bobView = await request(app)
        .get(`/api/orders/${orderId}`)
        .set("Authorization", `Bearer ${bob.token}`);
      expect(bobView.status).toBe(404);

      const bobCancel = await request(app)
        .post(`/api/orders/${orderId}/cancel`)
        .set("Authorization", `Bearer ${bob.token}`)
        .send({});
      expect(bobCancel.status).toBe(404);

      // Deterministic progression: reject invalid jump PLACED -> DELIVERED
      await expect(advanceOrderStatus(orderId, OrderStatus.DELIVERED)).rejects.toThrow(/Invalid order status transition/);

      // Step through exact lifecycle
      expect((await advanceOrderStatus(orderId)).status).toBe(OrderStatus.ACCEPTED);
      expect((await advanceOrderStatus(orderId)).status).toBe(OrderStatus.PREPARING);

      // Cancellation MUST be rejected once PREPARING
      const lateCancel = await request(app)
        .post(`/api/orders/${orderId}/cancel`)
        .set("Authorization", `Bearer ${alice.token}`)
        .send({ reason: "Changed mind" });
      expect(lateCancel.status).toBe(409);
      expect(lateCancel.body.error.code).toBe("ORDER_NOT_CANCELLABLE");

      expect((await advanceOrderStatus(orderId)).status).toBe(OrderStatus.OUT_FOR_DELIVERY);
      expect((await advanceOrderStatus(orderId)).status).toBe(OrderStatus.DELIVERED);

      // Terminal state does not advance again
      const terminal = await advanceOrderStatus(orderId);
      expect(terminal.advanced).toBe(false);
      expect(terminal.status).toBe(OrderStatus.DELIVERED);

      const tracked = await request(app)
        .get(`/api/orders/${orderId}`)
        .set("Authorization", `Bearer ${alice.token}`);
      expect(tracked.status).toBe(200);
      expect(tracked.body.history.map((h: { status: string }) => h.status)).toEqual([
        "PLACED",
        "ACCEPTED",
        "PREPARING",
        "OUT_FOR_DELIVERY",
        "DELIVERED",
      ]);
    });

    it("enforces ₹2,000 over-budget approval, supports cancellation while PLACED/ACCEPTED, and simulates auto-progression", async () => {
      const user = await createEvalSession({ diet: "veg", city: openRestCity });
      await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ address: "55 Residency Rd", city: openRestCity });

      // Add high quantity of expensive veg dish to exceed ₹2,000
      await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ dishId: highPriceVegDishId, quantity: 10 });

      const preview = await request(app)
        .post("/api/orders/preview")
        .set("Authorization", `Bearer ${user.token}`)
        .send({});
      expect(preview.status).toBe(200);
      expect(preview.body.total).toBeGreaterThan(2000);
      expect(preview.body.restrictions.requiresOverBudgetApproval).toBe(true);

      // Reject without explicit overBudgetApproved: true
      const blocked = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ confirmationId: preview.body.confirmationId });
      expect(blocked.status).toBe(422);
      expect(blocked.body.error.code).toBe("OVER_BUDGET_APPROVAL_REQUIRED");

      // Succeed with explicit overBudgetApproved: true
      const approved = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ confirmationId: preview.body.confirmationId, overBudgetApproved: true });
      expect(approved.status).toBe(201);

      const orderId = approved.body.id as string;
      const cancelled = await request(app)
        .post(`/api/orders/${orderId}/cancel`)
        .set("Authorization", `Bearer ${user.token}`)
        .send({ reason: "Ordered too much" });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe("CANCELLED");
      expect(cancelled.body.cancellationReason).toBe("Ordered too much");
      expect(cancelled.body.cancelledAt).not.toBeNull();

      // Cancelled order must not progress in simulator
      const afterCancel = await advanceOrderStatus(orderId);
      expect(afterCancel.advanced).toBe(false);
      expect(afterCancel.status).toBe("CANCELLED");

      // Test automatic timer simulation on a fresh small order
      await request(app)
        .post("/api/cart/items")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ dishId: vegSafeDishId, quantity: 1 });
      const prev2 = await request(app)
        .post("/api/orders/preview")
        .set("Authorization", `Bearer ${user.token}`)
        .send({});
      const ord2 = await request(app)
        .post("/api/orders")
        .set("Authorization", `Bearer ${user.token}`)
        .send({ confirmationId: prev2.body.confirmationId });
      expect(ord2.status).toBe(201);

      scheduleOrderSimulation(ord2.body.id as string, 60);
      await new Promise((r) => setTimeout(r, 500));

      const simTracked = await request(app)
        .get(`/api/orders/${ord2.body.id}`)
        .set("Authorization", `Bearer ${user.token}`);
      expect(simTracked.body.status).toBe("DELIVERED");
    });
  });
});
