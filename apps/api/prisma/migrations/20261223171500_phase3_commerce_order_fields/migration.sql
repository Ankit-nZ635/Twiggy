-- AlterTable
ALTER TABLE "orders"
  ADD COLUMN "cancellation_reason" TEXT,
  ADD COLUMN "cancelled_at" TIMESTAMP(3),
  ADD COLUMN "delivery_distance_km" DECIMAL(6,2),
  ADD COLUMN "eta_basis" TEXT NOT NULL DEFAULT 'insufficient_location',
  ALTER COLUMN "eta_minutes" DROP NOT NULL;

-- Update CHECK constraint so nullable eta_minutes is permitted when location is insufficient
ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_eta_minutes_positive";
ALTER TABLE "orders"
  ADD CONSTRAINT "orders_eta_minutes_positive" CHECK ("eta_minutes" IS NULL OR "eta_minutes" > 0);

-- Guarantee simulator never creates duplicate status transition events for an order
CREATE UNIQUE INDEX "order_status_events_order_id_status_key" ON "order_status_events"("order_id", "status");
