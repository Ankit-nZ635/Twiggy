import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { allergensSchema, budgetSchema, citySchema, dietSchema } from "../lib/preferences";
import { createEvalUserToken } from "../services/authService";

export const evalRouter = Router();

const evalTokenSchema = z
  .object({
    diet: dietSchema,
    allergens: allergensSchema.default([]),
    city: citySchema,
    budget: budgetSchema.nullable().optional(),
  })
  .strict();

evalRouter.post("/token", async (req: Request, res: Response): Promise<void> => {
  const input = evalTokenSchema.parse(req.body);
  const result = await createEvalUserToken(input);
  res.status(201).json(result);
});
