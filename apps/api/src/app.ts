import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import { getEnv } from "./config/env";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { requestLogger } from "./middleware/requestLogger";
import { authRouter } from "./routes/auth";
import { cartRouter } from "./routes/cart";
import { evalRouter } from "./routes/eval";
import { healthRouter } from "./routes/health";
import { ordersRouter } from "./routes/orders";
import { profileRouter } from "./routes/profile";
import { restaurantsRouter } from "./routes/restaurants";

export function createApp(): Express {
  const env = getEnv();
  const app = express();

  const allowedOrigins = env.CORS_ORIGIN.split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(requestLogger);
  app.use(helmet());
  app.use(
    cors({
      origin: allowedOrigins,
      credentials: true,
    }),
  );
  app.use(express.json({ limit: "1mb" }));

  app.use(healthRouter);
  app.use("/api/auth", authRouter);
  app.use("/api/profile", profileRouter);
  app.use("/api/eval", evalRouter);
  app.use("/api/restaurants", restaurantsRouter);
  app.use("/api/cart", cartRouter);
  app.use("/api/orders", ordersRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
