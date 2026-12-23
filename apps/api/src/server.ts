import { createApp } from "./app";
import { getEnv } from "./config/env";
import { connectDatabase, disconnectDatabase } from "./db/prisma";
import { logger } from "./lib/logger";
import { clearAllSimulationTimers } from "./services/orderSimulator";

async function start(): Promise<void> {
  const env = getEnv();
  await connectDatabase();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    logger.info("Twiggy API server listening", {
      port: env.PORT,
      env: env.NODE_ENV,
      healthUrl: `http://localhost:${env.PORT}/health`,
    });
  });

  server.on("error", async (err) => {
    logger.error("HTTP server error", {
      error: err instanceof Error ? err.message : String(err),
    });
    await disconnectDatabase();
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down server", { signal });

    const forceTimer = setTimeout(() => {
      logger.warn("Forced shutdown after timeout");
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    server.closeIdleConnections?.();
    clearAllSimulationTimers();
    server.close(async () => {
      clearTimeout(forceTimer);
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

start().catch((err) => {
  logger.error("Failed to start Twiggy API server", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
