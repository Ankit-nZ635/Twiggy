import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { Prisma } from "@prisma/client";
import { AppError } from "../lib/errors";
import { logger } from "../lib/logger";

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: "NOT_FOUND",
      message: `Route not found: ${req.method} ${req.originalUrl}`,
    },
  });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: err.issues,
      },
    });
    return;
  }

  // Handle Express / body-parser errors (malformed JSON, payload too large)
  if (typeof err === "object" && err !== null) {
    const parserErr = err as { type?: unknown; status?: unknown; statusCode?: unknown };
    if (parserErr.type === "entity.parse.failed" || (err instanceof SyntaxError && parserErr.status === 400)) {
      res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Request body contains invalid JSON",
        },
      });
      return;
    }
    if (parserErr.type === "entity.too.large" || parserErr.status === 413 || parserErr.statusCode === 413) {
      res.status(413).json({
        error: {
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds the maximum allowed size",
        },
      });
      return;
    }
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    logger.warn("Prisma request error", {
      code: err.code,
      path: req.originalUrl,
      meta: err.meta,
    });
    if (err.code === "P2002") {
      res.status(409).json({
        error: {
          code: "CONFLICT",
          message: "A record with the same unique value already exists",
        },
      });
      return;
    }
    if (err.code === "P2025") {
      res.status(404).json({
        error: {
          code: "NOT_FOUND",
          message: "Requested record was not found",
        },
      });
      return;
    }
    res.status(503).json({
      error: {
        code: "DATABASE_ERROR",
        message: "Database operation failed",
      },
    });
    return;
  }

  logger.error("Unhandled error", {
    path: req.originalUrl,
    error: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });

  res.status(500).json({
    error: {
      code: "INTERNAL_SERVER_ERROR",
      message: "An unexpected error occurred",
    },
  });
}
