import crypto from "node:crypto";
import { OrderStatus, Prisma } from "@prisma/client";
import { getEnv } from "../config/env";
import { prisma } from "../db/prisma";
import { BusinessRuleError, ConflictError, NotFoundError } from "../lib/errors";
import { toApiDiet } from "../lib/preferences";
import { buildCartView, computeCartSnapshotHash } from "./cartService";
import {
  calculateDeliveryEta,
  getCityCentroidsMap,
  type DeliveryLocationInput,
  type EtaCalculationResult,
} from "./etaService";
import {
  assertDishSafeForUser,
  assertRestaurantOpen,
  loadUserSafetyProfile,
} from "./guardrailService";
import {
  canCancelOrder,
  cancelScheduledSimulation,
  scheduleOrderSimulation,
} from "./orderSimulator";

export interface PreviewOrderInput {
  address?: string;
  addressId?: string;
  city?: string;
  lat?: number;
  lng?: number;
}

export interface PlaceOrderInput {
  confirmationId: string;
  overBudgetApproved?: boolean;
  address?: string;
  addressId?: string;
  city?: string;
  lat?: number;
  lng?: number;
}

interface ResolvedDeliveryInfo {
  addressId: string | null;
  addressSnapshot: string;
  location: DeliveryLocationInput;
}

interface ConfirmationSnapshotPayload {
  restaurantId: string;
  restaurantName: string;
  addressId: string | null;
  deliveryAddressSnapshot: string;
  deliveryLocation: DeliveryLocationInput;
  items: {
    dishId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
  }[];
  subtotal: number;
  deliveryCharge: number;
  total: number;
  eta: EtaCalculationResult;
}

function hashConfirmationId(rawId: string): string {
  return crypto.createHash("sha256").update(rawId).digest("hex");
}

function generateOrderNumber(): string {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `TWG-${stamp}-${rand}`;
}

async function resolveDeliveryInfo(
  tx: Prisma.TransactionClient,
  userId: string,
  input?: PreviewOrderInput,
): Promise<ResolvedDeliveryInfo> {
  if (input?.addressId) {
    const addr = await tx.address.findUnique({
      where: { id: input.addressId },
    });
    if (!addr || addr.userId !== userId) {
      throw new NotFoundError(`Address "${input.addressId}" not found`);
    }
    return {
      addressId: addr.id,
      addressSnapshot: `${addr.line1}${addr.city ? `, ${addr.city}` : ""}${addr.pincode ? ` - ${addr.pincode}` : ""}`,
      location: {
        lat: input.lat ?? (addr.lat !== null ? Number(addr.lat) : null),
        lng: input.lng ?? (addr.lng !== null ? Number(addr.lng) : null),
        city: input.city ?? addr.city,
      },
    };
  }

  const [defaultAddr, profile] = await Promise.all([
    tx.address.findFirst({
      where: { userId },
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    }),
    tx.userProfile.findUnique({
      where: { userId },
      select: { city: true },
    }),
  ]);

  const effectiveCity = input?.city?.trim() || defaultAddr?.city || profile?.city || "";
  const effectiveLine1 = input?.address?.trim() || defaultAddr?.line1 || "";
  const effectiveLat =
    input?.lat ?? (defaultAddr?.lat !== null && defaultAddr?.lat !== undefined ? Number(defaultAddr.lat) : null);
  const effectiveLng =
    input?.lng ?? (defaultAddr?.lng !== null && defaultAddr?.lng !== undefined ? Number(defaultAddr.lng) : null);

  if (!effectiveLine1 && !effectiveCity) {
    throw new BusinessRuleError(
      "Delivery address or city is required before previewing or placing an order.",
      "ADDRESS_REQUIRED",
    );
  }

  const snapshot = effectiveLine1
    ? `${effectiveLine1}${effectiveCity ? `, ${effectiveCity}` : ""}`
    : `${effectiveCity} (default city — no street address provided)`;

  return {
    addressId: input?.address ? null : (defaultAddr?.id ?? null),
    addressSnapshot: snapshot,
    location: {
      lat: effectiveLat,
      lng: effectiveLng,
      city: effectiveCity || null,
    },
  };
}

function formatOrderRecord(order: {
  id: string;
  orderNumber: string;
  restaurantId: string;
  deliveryAddressSnapshot: string;
  status: OrderStatus;
  subtotal: number;
  deliveryFee: number;
  totalAmount: number;
  etaMinutes: number | null;
  deliveryDistanceKm: Prisma.Decimal | null;
  etaBasis: string;
  cancelledAt: Date | null;
  cancellationReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  restaurant: {
    id: string;
    name: string;
    cuisine: { name: string };
    city: { name: string };
    openHours: string;
  };
  items: {
    id: string;
    dishId: string;
    dishNameSnapshot: string;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
  }[];
  statusEvents: {
    status: OrderStatus;
    note: string | null;
    createdAt: Date;
  }[];
}) {
  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    cancellable: canCancelOrder(order.status),
    restaurant: {
      id: order.restaurant.id,
      name: order.restaurant.name,
      cuisine: order.restaurant.cuisine.name,
      city: order.restaurant.city.name,
      openHours: order.restaurant.openHours,
    },
    items: order.items.map((item) => ({
      id: item.id,
      dishId: item.dishId,
      name: item.dishNameSnapshot,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      totalPrice: item.lineTotal,
    })),
    subtotal: order.subtotal,
    deliveryCharge: order.deliveryFee,
    total: order.totalAmount,
    deliveryAddress: order.deliveryAddressSnapshot,
    eta: {
      etaMinutes: order.etaMinutes,
      distanceKm: order.deliveryDistanceKm !== null ? Number(order.deliveryDistanceKm) : null,
      basis: order.etaBasis,
      simulated: true,
    },
    cancelledAt: order.cancelledAt ? order.cancelledAt.toISOString() : null,
    cancellationReason: order.cancellationReason,
    history: order.statusEvents.map((ev) => ({
      status: ev.status,
      note: ev.note,
      timestamp: ev.createdAt.toISOString(),
    })),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
  };
}

export async function previewOrder(userId: string, input?: PreviewOrderInput) {
  const env = getEnv();
  const cityCentroids = await getCityCentroidsMap();

  return prisma.$transaction(async (tx) => {
    const cart = await buildCartView(tx, userId);
    if (!cart.restaurant || cart.items.length === 0) {
      throw new BusinessRuleError("Your cart is empty. Add items before previewing an order.", "EMPTY_CART");
    }

    const profile = await loadUserSafetyProfile(tx, userId);

    // Revalidate restaurant + every dish against live database state and user profile
    const dbDishes = await tx.dish.findMany({
      where: { id: { in: cart.items.map((i) => i.dishId) } },
      include: {
        restaurant: { select: { id: true, name: true, isOpen: true } },
        allergens: { include: { allergen: { select: { code: true } } } },
      },
    });
    const dishMap = new Map(dbDishes.map((d) => [d.id, d]));

    assertRestaurantOpen({
      id: cart.restaurant.id,
      name: cart.restaurant.name,
      isOpen: cart.restaurant.isOpen,
    });

    for (const item of cart.items) {
      const dish = dishMap.get(item.dishId);
      if (!dish) {
        throw new NotFoundError(`Dish "${item.dishId}" no longer exists`);
      }
      assertDishSafeForUser(dish, dish.restaurant, profile);
    }

    const delivery = await resolveDeliveryInfo(tx, userId, input);
    const maxPrepMinutes = Math.max(...cart.items.map((i) => i.prepMinutes));
    const eta = calculateDeliveryEta({
      prepMinutes: maxPrepMinutes,
      restaurantCoords: { lat: cart.restaurant.lat, lng: cart.restaurant.lng },
      restaurantCity: cart.restaurant.city,
      deliveryLocation: delivery.location,
      cityCentroids,
    });

    const snapshotHash = computeCartSnapshotHash({
      restaurantId: cart.restaurant.id,
      items: cart.items.map((i) => ({
        dishId: i.dishId,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
      })),
      subtotal: cart.subtotal,
      deliveryCharge: cart.deliveryCharge,
      total: cart.total,
    });

    const confirmationId = crypto.randomBytes(24).toString("base64url");
    const confirmationHash = hashConfirmationId(confirmationId);
    const expiresAt = new Date(Date.now() + env.CONFIRMATION_TTL_SECONDS * 1000);

    const snapshotPayload: ConfirmationSnapshotPayload = {
      restaurantId: cart.restaurant.id,
      restaurantName: cart.restaurant.name,
      addressId: delivery.addressId,
      deliveryAddressSnapshot: delivery.addressSnapshot,
      deliveryLocation: delivery.location,
      items: cart.items.map((i) => ({
        dishId: i.dishId,
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        totalPrice: i.totalPrice,
      })),
      subtotal: cart.subtotal,
      deliveryCharge: cart.deliveryCharge,
      total: cart.total,
      eta,
    };

    await tx.orderConfirmation.create({
      data: {
        confirmationHash,
        userId,
        cartSnapshotHash: snapshotHash,
        cartSnapshotJson: snapshotPayload as unknown as Prisma.InputJsonValue,
        totalAmount: cart.total,
        overBudgetApproved: false,
        expiresAt,
      },
    });

    return {
      confirmationId,
      expiresAt: expiresAt.toISOString(),
      restaurant: {
        id: cart.restaurant.id,
        name: cart.restaurant.name,
        city: cart.restaurant.city,
        cuisine: cart.restaurant.cuisine,
        isOpen: cart.restaurant.isOpen,
        openHours: cart.restaurant.openHours,
      },
      deliveryAddress: delivery.addressSnapshot,
      items: snapshotPayload.items,
      subtotal: cart.subtotal,
      deliveryCharge: cart.deliveryCharge,
      total: cart.total,
      eta,
      restrictions: {
        diet: toApiDiet(profile.diet),
        allergens: profile.allergens,
        defaultBudget: profile.defaultBudget,
        exceedsProfileBudget:
          profile.defaultBudget !== null ? cart.total > profile.defaultBudget : false,
        requiresOverBudgetApproval: cart.requiresOverBudgetApproval,
        budgetApprovalThreshold: cart.budgetApprovalThreshold,
      },
    };
  });
}

export async function placeOrder(userId: string, input: PlaceOrderInput) {
  const cityCentroids = await getCityCentroidsMap();

  const order = await prisma.$transaction(async (tx) => {
    const confirmationHash = hashConfirmationId(input.confirmationId);
    const confirmation = await tx.orderConfirmation.findUnique({
      where: { confirmationHash },
    });

    if (!confirmation || confirmation.userId !== userId) {
      throw new ConflictError("Invalid confirmation ID.", "CONFIRMATION_INVALID");
    }
    if (confirmation.consumedAt !== null) {
      throw new ConflictError(
        "This confirmation ID has already been used. Please generate a new order preview.",
        "CONFIRMATION_ALREADY_USED",
      );
    }
    if (confirmation.expiresAt.getTime() <= Date.now()) {
      throw new ConflictError(
        "This confirmation ID has expired. Please generate a new order preview.",
        "CONFIRMATION_EXPIRED",
      );
    }

    // Load live cart & verify it still matches the exact previewed snapshot
    const cart = await buildCartView(tx, userId);
    if (!cart.restaurant || cart.items.length === 0) {
      throw new BusinessRuleError("Your cart is empty.", "EMPTY_CART");
    }

    const liveSnapshotHash = computeCartSnapshotHash({
      restaurantId: cart.restaurant.id,
      items: cart.items.map((i) => ({
        dishId: i.dishId,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
      })),
      subtotal: cart.subtotal,
      deliveryCharge: cart.deliveryCharge,
      total: cart.total,
    });

    if (liveSnapshotHash !== confirmation.cartSnapshotHash) {
      throw new ConflictError(
        "Your cart or dish prices changed after the preview was generated. Please preview the order again.",
        "CART_MODIFIED",
      );
    }

    // Budget guardrail (> ₹2,000 requires explicit additional approval)
    if (cart.requiresOverBudgetApproval && !input.overBudgetApproved) {
      throw new BusinessRuleError(
        `Order total ₹${cart.total} exceeds ₹${cart.budgetApprovalThreshold}. Explicit additional approval (overBudgetApproved: true) is required before placing this order.`,
        "OVER_BUDGET_APPROVAL_REQUIRED",
        {
          total: cart.total,
          threshold: cart.budgetApprovalThreshold,
        },
      );
    }

    // Revalidate restaurant + all dishes + user diet/allergens atomically
    const profile = await loadUserSafetyProfile(tx, userId);
    const dbDishes = await tx.dish.findMany({
      where: { id: { in: cart.items.map((i) => i.dishId) } },
      include: {
        restaurant: { select: { id: true, name: true, isOpen: true } },
        allergens: { include: { allergen: { select: { code: true } } } },
      },
    });
    const dishMap = new Map(dbDishes.map((d) => [d.id, d]));

    assertRestaurantOpen({
      id: cart.restaurant.id,
      name: cart.restaurant.name,
      isOpen: cart.restaurant.isOpen,
    });

    for (const item of cart.items) {
      const dish = dishMap.get(item.dishId);
      if (!dish) {
        throw new NotFoundError(`Dish "${item.dishId}" no longer exists`);
      }
      assertDishSafeForUser(dish, dish.restaurant, profile);
    }

    // Resolve delivery details (use snapshot location if caller didn't override)
    const snapshot = confirmation.cartSnapshotJson as unknown as ConfirmationSnapshotPayload;
    const delivery =
      input.address || input.addressId || input.city || input.lat !== undefined || input.lng !== undefined
        ? await resolveDeliveryInfo(tx, userId, input)
        : {
            addressId: snapshot.addressId ?? null,
            addressSnapshot: snapshot.deliveryAddressSnapshot,
            location: snapshot.deliveryLocation,
          };

    const maxPrepMinutes = Math.max(...cart.items.map((i) => i.prepMinutes));
    const eta = calculateDeliveryEta({
      prepMinutes: maxPrepMinutes,
      restaurantCoords: { lat: cart.restaurant.lat, lng: cart.restaurant.lng },
      restaurantCity: cart.restaurant.city,
      deliveryLocation: delivery.location,
      cityCentroids,
    });

    // Atomic single-use confirmation consumption prevents concurrent replay / duplicate orders
    const now = new Date();
    const consumed = await tx.orderConfirmation.updateMany({
      where: {
        id: confirmation.id,
        userId,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        consumedAt: now,
        overBudgetApproved: cart.requiresOverBudgetApproval ? Boolean(input.overBudgetApproved) : false,
      },
    });

    if (consumed.count !== 1) {
      throw new ConflictError(
        "This confirmation ID has already been used or expired.",
        "CONFIRMATION_ALREADY_USED",
      );
    }

    const created = await tx.order.create({
      data: {
        orderNumber: generateOrderNumber(),
        userId,
        restaurantId: cart.restaurant.id,
        addressId: delivery.addressId,
        deliveryAddressSnapshot: delivery.addressSnapshot,
        confirmationId: confirmation.id,
        status: OrderStatus.PLACED,
        subtotal: cart.subtotal,
        deliveryFee: cart.deliveryCharge,
        totalAmount: cart.total,
        etaMinutes: eta.etaMinutes,
        deliveryDistanceKm: eta.distanceKm !== null ? new Prisma.Decimal(eta.distanceKm) : null,
        etaBasis: eta.basis,
        items: {
          create: cart.items.map((item) => ({
            dishId: item.dishId,
            dishNameSnapshot: item.name,
            unitPrice: item.unitPrice,
            quantity: item.quantity,
            lineTotal: item.totalPrice,
          })),
        },
        statusEvents: {
          create: {
            status: OrderStatus.PLACED,
            note: "Order placed successfully",
          },
        },
      },
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            openHours: true,
            cuisine: { select: { name: true } },
            city: { select: { name: true } },
          },
        },
        items: true,
        statusEvents: { orderBy: { createdAt: "asc" } },
      },
    });

    // Clear cart ONLY after order creation succeeds inside the same transaction
    if (cart.cartId) {
      await tx.cartItem.deleteMany({ where: { cartId: cart.cartId } });
      await tx.cart.update({
        where: { id: cart.cartId },
        data: {
          restaurantId: null,
          version: { increment: 1 },
        },
      });
    }

    return created;
  });

  scheduleOrderSimulation(order.id);
  return formatOrderRecord(order);
}

export async function listOrders(userId: string) {
  const orders = await prisma.order.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: {
      restaurant: {
        select: {
          id: true,
          name: true,
          openHours: true,
          cuisine: { select: { name: true } },
          city: { select: { name: true } },
        },
      },
      items: true,
      statusEvents: { orderBy: { createdAt: "asc" } },
    },
  });

  return orders.map(formatOrderRecord);
}

export async function getOrderById(userId: string, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: {
        select: {
          id: true,
          name: true,
          openHours: true,
          cuisine: { select: { name: true } },
          city: { select: { name: true } },
        },
      },
      items: true,
      statusEvents: { orderBy: { createdAt: "asc" } },
    },
  });

  // Return 404 for both missing and cross-user access to prevent ID enumeration
  if (!order || order.userId !== userId) {
    throw new NotFoundError(`Order "${orderId}" not found`);
  }

  return formatOrderRecord(order);
}

export async function cancelOrder(userId: string, orderId: string, reason?: string) {
  const updatedOrder = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, userId: true, status: true },
    });

    if (!order || order.userId !== userId) {
      throw new NotFoundError(`Order "${orderId}" not found`);
    }

    if (!canCancelOrder(order.status)) {
      throw new ConflictError(
        `Order in status ${order.status} can no longer be cancelled. Cancellation is only allowed while PLACED or ACCEPTED.`,
        "ORDER_NOT_CANCELLABLE",
      );
    }

    const now = new Date();
    const cleanReason = reason?.trim() || "Cancelled by user";

    const res = await tx.order.updateMany({
      where: {
        id: orderId,
        userId,
        status: { in: [OrderStatus.PLACED, OrderStatus.ACCEPTED] },
      },
      data: {
        status: OrderStatus.CANCELLED,
        cancelledAt: now,
        cancellationReason: cleanReason,
      },
    });

    if (res.count !== 1) {
      throw new ConflictError(
        "Order status changed before cancellation could complete.",
        "ORDER_NOT_CANCELLABLE",
      );
    }

    await tx.orderStatusEvent.create({
      data: {
        orderId,
        status: OrderStatus.CANCELLED,
        note: cleanReason,
      },
    });

    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            openHours: true,
            cuisine: { select: { name: true } },
            city: { select: { name: true } },
          },
        },
        items: true,
        statusEvents: { orderBy: { createdAt: "asc" } },
      },
    });
  });

  cancelScheduledSimulation(orderId);
  return formatOrderRecord(updatedOrder);
}
