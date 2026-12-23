import { getEnv } from "../config/env";

export interface CartPricingSummary {
  subtotal: number;
  deliveryCharge: number;
  total: number;
  requiresOverBudgetApproval: boolean;
  budgetApprovalThreshold: number;
}

export function calculateCartPricing(
  items: { unitPrice: number; quantity: number }[],
): CartPricingSummary {
  const env = getEnv();
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const deliveryCharge = subtotal > 0 ? env.DELIVERY_FEE_RUPEES : 0;
  const total = subtotal + deliveryCharge;

  return {
    subtotal,
    deliveryCharge,
    total,
    requiresOverBudgetApproval: total > env.BUDGET_APPROVAL_THRESHOLD,
    budgetApprovalThreshold: env.BUDGET_APPROVAL_THRESHOLD,
  };
}
