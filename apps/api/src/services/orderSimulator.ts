import { OrderStatus, Prisma } from "@prisma/client";
import { getEnv } from "../config/env";
import { prisma } from "../db/prisma";
import { ConflictError, NotFoundError } from "../lib/errors";
import { logger } from "../lib/logger";

export const ORDER_LIFECYCLE: readonly OrderStatus[] = [
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
  OrderStatus.PREPARING,
  OrderStatus.OUT_FOR_DELIVERY,
  OrderStatus.DELIVERED,
] as const;

export const CANCELLABLE_STATUSES: readonly OrderStatus[] = [
  OrderStatus.PLACED,
  OrderStatus.ACCEPTED,
] as const;

const TRANSITION_NOTES: Record<OrderStatus, string> = {
  PLACED: "Order placed (simulated lifecycle started)",
  ACCEPTED: "Restaurant accepted the order (simulated)",
  PREPARING: "Kitchen is preparing your food (simulated)",
  OUT_FOR_DELIVERY: "Delivery partner picked up your order (simulated)",
  DELIVERED: "Order delivered (simulated)",
  CANCELLED: "Order cancelled by user",
};

const activeTimers = new Map<string, NodeJS.Timeout>();

export function getNextLifecycleStatus(current: OrderStatus): OrderStatus | null {
  const idx = ORDER_LIFECYCLE.indexOf(current);
  if (idx === -1 || idx >= ORDER_LIFECYCLE.length - 1) {
    return null;
  }
  return ORDER_LIFECYCLE[idx + 1] ?? null;
}

export function isValidTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (to === OrderStatus.CANCELLED) {
    return CANCELLABLE_STATUSES.includes(from);
  }
  return getNextLifecycleStatus(from) === to;
}

export function canCancelOrder(status: OrderStatus): boolean {
  return CANCELLABLE_STATUSES.includes(status);
}

export function cancelScheduledSimulation(orderId: string): void {
  const timer = activeTimers.get(orderId);
  if (timer) {
    clearTimeout(timer);
    activeTimers.delete(orderId);
  }
}

export function clearAllSimulationTimers(): void {
  for (const timer of activeTimers.values()) {
    clearTimeout(timer);
  }
  activeTimers.clear();
}

/**
 * Deterministically advances an order to its next lifecycle state (or validates a requested target).
 * Uses an atomic conditional update and unique (order_id, status) event index to prevent duplicates.
 */
export async function advanceOrderStatus(
  orderId: string,
  targetStatus?: OrderStatus,
  note?: string,
): Promise<{ advanced: boolean; status: OrderStatus; previousStatus: OrderStatus }> {
  return prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true },
    });
    if (!order) {
      throw new NotFoundError(`Order "${orderId}" not found`);
    }

    const previousStatus = order.status;
    if (previousStatus === OrderStatus.CANCELLED || previousStatus === OrderStatus.DELIVERED) {
      if (targetStatus !== undefined) {
        throw new ConflictError(
          `Cannot transition order from terminal status ${previousStatus} to ${targetStatus}.`,
          "INVALID_ORDER_TRANSITION",
        );
      }
      return { advanced: false, status: previousStatus, previousStatus };
    }

    const nextStatus = targetStatus ?? getNextLifecycleStatus(previousStatus);
    if (!nextStatus || !isValidTransition(previousStatus, nextStatus)) {
      throw new ConflictError(
        `Invalid order status transition: ${previousStatus} -> ${nextStatus ?? "NONE"}.`,
        "INVALID_ORDER_TRANSITION",
      );
    }

    // Atomic compare-and-swap prevents concurrent double-advances
    const updated = await tx.order.updateMany({
      where: { id: orderId, status: previousStatus },
      data: { status: nextStatus },
    });

    if (updated.count !== 1) {
      return { advanced: false, status: previousStatus, previousStatus };
    }

    try {
      await tx.orderStatusEvent.create({
        data: {
          orderId,
          status: nextStatus,
          note: note ?? TRANSITION_NOTES[nextStatus],
        },
      });
    } catch (err) {
      // Unique constraint (order_id, status) guarantees zero duplicate event rows
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        return { advanced: false, status: nextStatus, previousStatus };
      }
      throw err;
    }

    if (nextStatus === OrderStatus.DELIVERED || nextStatus === OrderStatus.CANCELLED) {
      cancelScheduledSimulation(orderId);
    }

    return { advanced: true, status: nextStatus, previousStatus };
  });
}

/**
 * Schedules automatic simulated lifecycle transitions:
 * PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
 * Automatically halts if the order is cancelled or delivered.
 */
export function scheduleOrderSimulation(orderId: string, stepDelayMs?: number): void {
  const env = getEnv();
  if (stepDelayMs === undefined && !env.ORDER_SIMULATOR_ENABLED) {
    return;
  }

  const delay = stepDelayMs ?? env.ORDER_STATUS_STEP_MS;
  cancelScheduledSimulation(orderId);

  const timer = setTimeout(async () => {
    activeTimers.delete(orderId);
    try {
      const result = await advanceOrderStatus(orderId);
      if (result.advanced && getNextLifecycleStatus(result.status) !== null) {
        scheduleOrderSimulation(orderId, delay);
      }
    } catch (err) {
      logger.warn("Order simulation step skipped", {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, delay);

  timer.unref();
  activeTimers.set(orderId, timer);
}
