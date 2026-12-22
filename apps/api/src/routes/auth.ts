import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { loginUser, logoutToken, registerUser } from "../services/authService";

export const authRouter = Router();

const registerSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Name must be at least 2 characters")
      .max(100, "Name must not exceed 100 characters"),
    email: z.string().trim().email("Please provide a valid email address").max(255),
    password: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .max(128, "Password must not exceed 128 characters")
      .refine((pw) => /[A-Za-z]/.test(pw) && /\d/.test(pw), {
        message: "Password must contain at least one letter and one number",
      }),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().trim().email("Please provide a valid email address").max(255),
    password: z.string().min(1, "Password is required").max(128),
  })
  .strict();

authRouter.post("/register", async (req: Request, res: Response): Promise<void> => {
  const input = registerSchema.parse(req.body);
  const result = await registerUser(input);
  res.status(201).json(result);
});

authRouter.post("/login", async (req: Request, res: Response): Promise<void> => {
  const input = loginSchema.parse(req.body);
  const result = await loginUser(input);
  res.status(200).json(result);
});

authRouter.post("/logout", requireAuth, async (req: Request, res: Response): Promise<void> => {
  await logoutToken(req.auth!.tokenId);
  res.status(200).json({ message: "Logged out successfully" });
});
