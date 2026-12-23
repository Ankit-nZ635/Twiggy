import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import {
  cancelOrder,
  getOrderById,
  listOrders,
  placeOrder,
  previewOrder,
} from "../services/orderService";

export const ordersRouter = Router();

ordersRouter.use(requireAuth);

const deliveryOverrideFields = {
  address: z.string().trim().min(3).max(300).optional(),
  addressId: z.string().trim().min(1).max(128).optional(),
  city: z.string().trim().min(2).max(100).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
};

const previewOrderSchema = z
  .object(deliveryOverrideFields)
  .strict()
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), {
    message: "Both lat and lng must be provided together",
    path: ["lat"],
  })
  .optional();

const placeOrderSchema = z
  .object({
    confirmationId: z.string().trim().min(1, "confirmationId from POST /api/orders/preview is required").max(200),
    overBudgetApproved: z.boolean().optional(),
    ...deliveryOverrideFields,
  })
  .strict()
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), {
    message: "Both lat and lng must be provided together",
    path: ["lat"],
  });

const cancelOrderSchema = z
  .object({
    reason: z.string().trim().min(1).max(300).optional(),
  })
  .strict()
  .optional();

ordersRouter.post("/preview", async (req: Request, res: Response): Promise<void> => {
  const input = previewOrderSchema.parse(req.body);
  const preview = await previewOrder(req.auth!.userId, input);
  res.status(200).json(preview);
});

ordersRouter.post("/", async (req: Request, res: Response): Promise<void> => {
  const input = placeOrderSchema.parse(req.body);
  const order = await placeOrder(req.auth!.userId, input);
  res.status(201).json(order);
});

ordersRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const orders = await listOrders(req.auth!.userId);
  res.status(200).json({ orders });
});

ordersRouter.get("/:orderId", async (req: Request, res: Response): Promise<void> => {
  const orderId = String(req.params.orderId ?? "").trim();
  const order = await getOrderById(req.auth!.userId, orderId);
  res.status(200).json(order);
});

ordersRouter.post("/:orderId/cancel", async (req: Request, res: Response): Promise<void> => {
  const orderId = String(req.params.orderId ?? "").trim();
  const input = cancelOrderSchema.parse(req.body);
  const order = await cancelOrder(req.auth!.userId, orderId, input?.reason);
  res.status(200).json(order);
});
