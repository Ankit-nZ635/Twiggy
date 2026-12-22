import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { allergensSchema, budgetSchema, citySchema, dietSchema } from "../lib/preferences";
import { requireAuth } from "../middleware/auth";
import { getProfile, updateProfile } from "../services/profileService";

export const profileRouter = Router();

// All profile routes require valid Bearer authentication
profileRouter.use(requireAuth);

// Strict schema blocks mass assignment (rejects id, userId, role, passwordHash, email, isEval, etc.)
const updateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "name must be at least 2 characters")
      .max(100, "name must not exceed 100 characters")
      .optional(),
    address: z
      .string()
      .trim()
      .min(3, "address must be at least 3 characters")
      .max(300, "address must not exceed 300 characters")
      .nullable()
      .optional(),
    city: citySchema.optional(),
    diet: dietSchema.optional(),
    allergens: allergensSchema.optional(),
    budget: budgetSchema.nullable().optional(),
  })
  .strict();

profileRouter.get("/", async (req: Request, res: Response): Promise<void> => {
  const profile = await getProfile(req.auth!.userId);
  res.status(200).json(profile);
});

profileRouter.put("/", async (req: Request, res: Response): Promise<void> => {
  const input = updateProfileSchema.parse(req.body);
  const profile = await updateProfile(req.auth!.userId, input);
  res.status(200).json(profile);
});
