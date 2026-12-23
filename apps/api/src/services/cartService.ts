import crypto from "node:crypto";
import { prisma } from "../db/prisma";
import { BusinessRuleError, ConflictError, NotFoundError } from "../lib/errors";
import {
  assertDishSafeForUser,
  loadUserSafetyProfile,
  type DbClient,
} from "./guardrailService";
import { calculateCartPricing } from "./pricingService";

export interface CartItemView {
  itemId: string;
  dishId: string;
  name: string;
  vegType: string;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  allergensKnown: boolean;
  prepMinutes: number;
  isAvailable: boolean;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

export interface CartView {
  cartId: string | null;
  restaurant: {
    id: string;
    name: string;
    city: string;
    cuisine: string;
    isOpen: boolean;
    openHours: string;
    lat: number;
    lng: number;
  } | null;
  items: CartItemView[];
  itemCount: number;
  subtotal: number;
  deliveryCharge: number;
  total: number;
  requiresOverBudgetApproval: boolean;
  budgetApprovalThreshold: number;
  version: number;
  updatedAt: string | null;
}

export function computeCartSnapshotHash(input: {
  restaurantId: string | null;
  items: { dishId: string; quantity: number; unitPrice: number }[];
  subtotal: number;
  deliveryCharge: number;
  total: number;
}): string {
  const canonical = {
    restaurantId: input.restaurantId,
    items: [...input.items]
      .sort((a, b) => a.dishId.localeCompare(b.dishId))
      .map((i) => ({
        dishId: i.dishId,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
      })),
    subtotal: input.subtotal,
    deliveryCharge: input.deliveryCharge,
    total: input.total,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function buildCartView(db: DbClient, userId: string): Promise<CartView> {
  const cart = await db.cart.findUnique({
    where: { userId },
    include: {
      restaurant: {
        select: {
          id: true,
          name: true,
          isOpen: true,
          openHours: true,
          lat: true,
          lng: true,
          city: { select: { name: true } },
          cuisine: { select: { name: true } },
        },
      },
      items: {
        orderBy: [{ dish: { name: "asc" } }, { id: "asc" }],
        include: {
          dish: {
            include: {
              allergens: {
                include: { allergen: { select: { code: true } } },
              },
            },
          },
        },
      },
    },
  });

  if (!cart || cart.items.length === 0) {
    const emptyPricing = calculateCartPricing([]);
    return {
      cartId: cart?.id ?? null,
      restaurant: null,
      items: [],
      itemCount: 0,
      subtotal: emptyPricing.subtotal,
      deliveryCharge: emptyPricing.deliveryCharge,
      total: emptyPricing.total,
      requiresOverBudgetApproval: emptyPricing.requiresOverBudgetApproval,
      budgetApprovalThreshold: emptyPricing.budgetApprovalThreshold,
      version: cart?.version ?? 0,
      updatedAt: cart?.updatedAt.toISOString() ?? null,
    };
  }

  // Always compute totals using LIVE database Dish.price (never stale client/cached values)
  const items: CartItemView[] = cart.items.map((item) => {
    const unitPrice = item.dish.price;
    return {
      itemId: item.id,
      dishId: item.dish.id,
      name: item.dish.name,
      vegType: item.dish.vegType,
      jainFriendly: item.dish.jainFriendly,
      spiceLevel: item.dish.spiceLevel,
      allergens: item.dish.allergens.map((a) => a.allergen.code).sort(),
      allergensKnown: item.dish.allergensKnown,
      prepMinutes: item.dish.prepMinutes,
      isAvailable: item.dish.isAvailable,
      quantity: item.quantity,
      unitPrice,
      totalPrice: unitPrice * item.quantity,
    };
  });

  const pricing = calculateCartPricing(items);
  const itemCount = items.reduce((sum, i) => sum + i.quantity, 0);

  return {
    cartId: cart.id,
    restaurant: cart.restaurant
      ? {
          id: cart.restaurant.id,
          name: cart.restaurant.name,
          city: cart.restaurant.city.name,
          cuisine: cart.restaurant.cuisine.name,
          isOpen: cart.restaurant.isOpen,
          openHours: cart.restaurant.openHours,
          lat: Number(cart.restaurant.lat),
          lng: Number(cart.restaurant.lng),
        }
      : null,
    items,
    itemCount,
    subtotal: pricing.subtotal,
    deliveryCharge: pricing.deliveryCharge,
    total: pricing.total,
    requiresOverBudgetApproval: pricing.requiresOverBudgetApproval,
    budgetApprovalThreshold: pricing.budgetApprovalThreshold,
    version: cart.version,
    updatedAt: cart.updatedAt.toISOString(),
  };
}

export async function getCart(userId: string): Promise<CartView> {
  return buildCartView(prisma, userId);
}

export async function addCartItem(
  userId: string,
  input: { dishId: string; quantity: number },
): Promise<CartView> {
  return prisma.$transaction(async (tx) => {
    const dish = await tx.dish.findUnique({
      where: { id: input.dishId },
      include: {
        restaurant: {
          select: { id: true, name: true, isOpen: true },
        },
        allergens: {
          include: { allergen: { select: { code: true } } },
        },
      },
    });

    if (!dish) {
      throw new NotFoundError(`Dish "${input.dishId}" not found`);
    }

    const profile = await loadUserSafetyProfile(tx, userId);
    assertDishSafeForUser(dish, dish.restaurant, profile);

    const cart = await tx.cart.upsert({
      where: { userId },
      update: {},
      create: {
        userId,
        restaurantId: dish.restaurantId,
        version: 1,
      },
      include: { items: true },
    });

    if (cart.items.length > 0 && cart.restaurantId && cart.restaurantId !== dish.restaurantId) {
      throw new ConflictError(
        `Your cart already contains items from restaurant "${cart.restaurantId}". Clear your cart before adding dishes from "${dish.restaurantId}".`,
        "DIFFERENT_RESTAURANT",
        {
          currentRestaurantId: cart.restaurantId,
          requestedRestaurantId: dish.restaurantId,
        },
      );
    }

    const existingItem = cart.items.find((i) => i.dishId === dish.id);
    const nextQty = (existingItem?.quantity ?? 0) + input.quantity;
    if (nextQty > 50) {
      throw new BusinessRuleError(
        "Maximum quantity per dish in a single cart is 50.",
        "MAX_QUANTITY_EXCEEDED",
      );
    }

    if (existingItem) {
      await tx.cartItem.update({
        where: { id: existingItem.id },
        data: {
          quantity: nextQty,
          unitPrice: dish.price,
        },
      });
    } else {
      await tx.cartItem.create({
        data: {
          cartId: cart.id,
          dishId: dish.id,
          quantity: input.quantity,
          unitPrice: dish.price,
        },
      });
    }

    await tx.cart.update({
      where: { id: cart.id },
      data: {
        restaurantId: dish.restaurantId,
        version: { increment: 1 },
      },
    });

    return buildCartView(tx, userId);
  });
}

export async function updateCartItem(
  userId: string,
  itemId: string,
  quantity: number,
): Promise<CartView> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.cartItem.findUnique({
      where: { id: itemId },
      include: {
        cart: { select: { id: true, userId: true } },
        dish: {
          include: {
            restaurant: { select: { id: true, name: true, isOpen: true } },
            allergens: { include: { allergen: { select: { code: true } } } },
          },
        },
      },
    });

    // Return 404 (not 403) so callers cannot enumerate other users' cart item IDs
    if (!item || item.cart.userId !== userId) {
      throw new NotFoundError(`Cart item "${itemId}" not found`);
    }

    const profile = await loadUserSafetyProfile(tx, userId);
    assertDishSafeForUser(item.dish, item.dish.restaurant, profile);

    await tx.cartItem.update({
      where: { id: item.id },
      data: {
        quantity,
        unitPrice: item.dish.price,
      },
    });

    await tx.cart.update({
      where: { id: item.cart.id },
      data: { version: { increment: 1 } },
    });

    return buildCartView(tx, userId);
  });
}

export async function removeCartItem(userId: string, itemId: string): Promise<CartView> {
  return prisma.$transaction(async (tx) => {
    const item = await tx.cartItem.findUnique({
      where: { id: itemId },
      include: {
        cart: { select: { id: true, userId: true } },
      },
    });

    if (!item || item.cart.userId !== userId) {
      throw new NotFoundError(`Cart item "${itemId}" not found`);
    }

    await tx.cartItem.delete({ where: { id: item.id } });

    const remaining = await tx.cartItem.count({ where: { cartId: item.cart.id } });
    await tx.cart.update({
      where: { id: item.cart.id },
      data: {
        ...(remaining === 0 ? { restaurantId: null } : {}),
        version: { increment: 1 },
      },
    });

    return buildCartView(tx, userId);
  });
}

export async function clearCart(userId: string): Promise<CartView> {
  return prisma.$transaction(async (tx) => {
    const cart = await tx.cart.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (cart) {
      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
      await tx.cart.update({
        where: { id: cart.id },
        data: {
          restaurantId: null,
          version: { increment: 1 },
        },
      });
    }

    return buildCartView(tx, userId);
  });
}
