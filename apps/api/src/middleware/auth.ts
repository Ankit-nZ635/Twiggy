import type { NextFunction, Request, Response } from "express";
import { prisma } from "../db/prisma";
import { UnauthorizedError } from "../lib/errors";
import { hashToken, verifyAccessToken } from "../lib/security";

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  isEval: boolean;
  tokenId: string;
  tokenHash: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export function extractBearerToken(authHeader: string | undefined): string {
  if (!authHeader) {
    throw new UnauthorizedError("Missing Authorization header", "MISSING_TOKEN");
  }
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0]?.toLowerCase() !== "bearer" || !parts[1]) {
    throw new UnauthorizedError(
      "Malformed Authorization header. Expected: Bearer <token>",
      "MALFORMED_AUTH_HEADER",
    );
  }
  return parts[1];
}

export async function authenticateBearerToken(rawToken: string): Promise<AuthContext> {
  const claims = verifyAccessToken(rawToken);
  const tokenHash = hashToken(rawToken);

  const tokenRecord = await prisma.authToken.findUnique({
    where: { tokenHash },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          isEval: true,
        },
      },
    },
  });

  if (!tokenRecord) {
    throw new UnauthorizedError("Authentication token is not recognized", "INVALID_TOKEN");
  }
  if (tokenRecord.revokedAt !== null) {
    throw new UnauthorizedError("Authentication token has been revoked", "TOKEN_REVOKED");
  }
  if (tokenRecord.expiresAt !== null && tokenRecord.expiresAt.getTime() <= Date.now()) {
    throw new UnauthorizedError("Authentication token has expired", "TOKEN_EXPIRED");
  }
  if (tokenRecord.userId !== claims.sub || !tokenRecord.user) {
    throw new UnauthorizedError("Invalid authentication token subject", "INVALID_TOKEN");
  }

  return {
    userId: tokenRecord.user.id,
    email: tokenRecord.user.email,
    name: tokenRecord.user.name,
    isEval: tokenRecord.user.isEval,
    tokenId: tokenRecord.id,
    tokenHash,
  };
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const rawToken = extractBearerToken(req.header("authorization"));
  req.auth = await authenticateBearerToken(rawToken);
  next();
}
