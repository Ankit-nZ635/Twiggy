import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt, { type SignOptions } from "jsonwebtoken";
import { getEnv } from "../config/env";
import { UnauthorizedError } from "./errors";

export interface JwtClaims {
  sub: string;
  jti: string;
  isEval: boolean;
  iat: number;
  exp: number;
}

const DURATION_MS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

export function parseDurationToMs(duration: string): number {
  const match = /^(\d+)([smhd])$/.exec(duration.trim());
  if (!match) {
    throw new Error(`Invalid duration string: "${duration}"`);
  }
  const value = Number(match[1]);
  const unit = match[2]!;
  const multiplier = DURATION_MS[unit];
  if (!Number.isFinite(value) || value <= 0 || !multiplier) {
    throw new Error(`Invalid duration string: "${duration}"`);
  }
  return value * multiplier;
}

export async function hashPassword(plainPassword: string): Promise<string> {
  const env = getEnv();
  return bcrypt.hash(plainPassword, env.BCRYPT_ROUNDS);
}

export async function verifyPassword(plainPassword: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plainPassword, hash);
}

let cachedDummyHash: { rounds: number; hash: string } | null = null;

/**
 * Returns a bcrypt hash with the configured cost factor so unknown-email login
 * attempts execute comparable work to known-email attempts (mitigates timing enumeration).
 */
export async function getDummyPasswordHash(): Promise<string> {
  const rounds = getEnv().BCRYPT_ROUNDS;
  if (!cachedDummyHash || cachedDummyHash.rounds !== rounds) {
    const hash = await bcrypt.hash(crypto.randomBytes(24).toString("hex"), rounds);
    cachedDummyHash = { rounds, hash };
  }
  return cachedDummyHash.hash;
}

export function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export function signAccessToken(input: {
  userId: string;
  isEval: boolean;
  expiresIn?: string;
}): { token: string; tokenHash: string; jti: string; expiresAt: Date } {
  const env = getEnv();
  const expiresIn = input.expiresIn ?? (input.isEval ? env.EVAL_JWT_EXPIRES_IN : env.JWT_EXPIRES_IN);
  const fallbackExpiresMs = parseDurationToMs(expiresIn);
  const jti = crypto.randomUUID();

  const options: SignOptions = {
    algorithm: "HS256",
    expiresIn: expiresIn as SignOptions["expiresIn"],
    jwtid: jti,
    subject: input.userId,
    issuer: "twiggy-genie-api",
  };

  const token = jwt.sign({ isEval: input.isEval }, env.JWT_SECRET, options);
  const decoded = jwt.decode(token) as { exp?: number } | null;
  const expiresAt =
    typeof decoded?.exp === "number"
      ? new Date(decoded.exp * 1000)
      : new Date(Date.now() + fallbackExpiresMs);

  return {
    token,
    tokenHash: hashToken(token),
    jti,
    expiresAt,
  };
}

export function verifyAccessToken(rawToken: string): JwtClaims {
  const env = getEnv();
  try {
    const decoded = jwt.verify(rawToken, env.JWT_SECRET, {
      algorithms: ["HS256"],
      issuer: "twiggy-genie-api",
    });

    if (typeof decoded !== "object" || decoded === null) {
      throw new UnauthorizedError("Invalid authentication token", "INVALID_TOKEN");
    }

    const sub = typeof decoded.sub === "string" ? decoded.sub : "";
    const jti = typeof decoded.jti === "string" ? decoded.jti : "";
    const iat = typeof decoded.iat === "number" ? decoded.iat : 0;
    const exp = typeof decoded.exp === "number" ? decoded.exp : 0;
    const isEval = typeof decoded.isEval === "boolean" ? decoded.isEval : false;

    if (!sub || !jti || !exp) {
      throw new UnauthorizedError("Invalid authentication token payload", "INVALID_TOKEN");
    }

    return { sub, jti, isEval, iat, exp };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    if (err instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError("Authentication token has expired", "TOKEN_EXPIRED");
    }
    throw new UnauthorizedError("Invalid authentication token", "INVALID_TOKEN");
  }
}
