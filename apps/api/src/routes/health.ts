import { Router, type Request, type Response } from "express";
import { pingDatabase, prisma } from "../db/prisma";

export const healthRouter = Router();

async function handleHealth(_req: Request, res: Response): Promise<void> {
  const db = await pingDatabase();

  if (!db.ok) {
    res.status(503).json({
      status: "degraded",
      service: "twiggy-api",
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database: {
        connected: false,
        latencyMs: db.latencyMs,
      },
    });
    return;
  }

  const [restaurants, dishes, cities, cuisines, allergens] = await Promise.all([
    prisma.restaurant.count(),
    prisma.dish.count(),
    prisma.city.count(),
    prisma.cuisine.count(),
    prisma.allergen.count(),
  ]);

  res.status(200).json({
    status: "ok",
    service: "twiggy-api",
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
    database: {
      connected: true,
      latencyMs: db.latencyMs,
    },
    catalog: {
      restaurants,
      dishes,
      cities,
      cuisines,
      allergens,
    },
  });
}

healthRouter.get("/health", handleHealth);
healthRouter.get("/api/health", handleHealth);
