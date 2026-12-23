import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import {
  addCartItem,
  clearCart,
  getCart,
  removeCartItem,
  updateCartItem,
} from "../services/cartService";

export const cartRouter = Router();

cartRouter.use(requireAuth);

const addItemSchema = z
  .object({
    dishId: z.string().trim().min(1, "dishId is required").max(64),
    quantity: z
      .number()
      .int("quantity must be a whole number")
      .min(1, "quantity must be at least 1")
      .max(50, "quantity must not exceed 50")
      .default(1),
  })
  .strict();

const updateItemSchema = z
  .object({
    quantity: z
      .number()
      .int("quantity must be a whole number")
      .min(1, "quantity must be at least 1; use DELETE to remove an item")
      .max(50, "quantity must not exceed 50"),
  })
  .strict();

cartRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const cart = await getCart(req.auth!.userId);
  res.status(200).json(cart);
});

cartRouter.post("/items", async (req: Request, res: Response): Promise<void> => {
  const input = addItemSchema.parse(req.body);
  const cart = await addCartItem(req.auth!.userId, input);
  res.status(201).json(cart);
});

cartRouter.put("/items/:itemId", async (req: Request, res: Response): Promise<void> => {
  const itemId = String(req.params.itemId ?? "").trim();
  const input = updateItemSchema.parse(req.body);
  const cart = await updateCartItem(req.auth!.userId, itemId, input.quantity);
  res.status(200).json(cart);
});

cartRouter.delete("/items/:itemId", async (req: Request, res: Response): Promise<void> => {
  const itemId = String(req.params.itemId ?? "").trim();
  const cart = await removeCartItem(req.auth!.userId, itemId);
  res.status(200).json(cart);
});

cartRouter.delete("/", async (req: Request, res: Response): Promise<void> => {
  const cart = await clearCart(req.auth!.userId);
  res.status(200).json(cart);
});
