import crypto from "node:crypto";
import { Prisma, type DietPreference } from "@prisma/client";
import { prisma } from "../db/prisma";
import { ConflictError, UnauthorizedError } from "../lib/errors";
import type { CanonicalAllergen } from "../lib/preferences";
import {
  getDummyPasswordHash,
  hashPassword,
  signAccessToken,
  verifyPassword,
} from "../lib/security";

export interface AuthUserSummary {
  id: string;
  name: string;
  email: string;
  isEval: boolean;
  createdAt: string;
}

export interface AuthSessionResult {
  user: AuthUserSummary;
  token: string;
  expiresAt: string;
}

export interface EvalTokenInput {
  diet: DietPreference;
  allergens: CanonicalAllergen[];
  city: string;
  budget?: number | null;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function registerUser(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthSessionResult> {
  const email = normalizeEmail(input.email);
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (existing) {
    throw new ConflictError("An account with this email already exists", "EMAIL_EXISTS");
  }

  const passwordHash = await hashPassword(input.password);

  let created: {
    user: { id: string; name: string; email: string; isEval: boolean; createdAt: Date };
    signed: { token: string; tokenHash: string; jti: string; expiresAt: Date };
  };

  try {
    created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: input.name.trim(),
          email,
          passwordHash,
          isEval: false,
          profile: {
            create: {
              diet: "veg",
              city: "",
            },
          },
        },
        select: {
          id: true,
          name: true,
          email: true,
          isEval: true,
          createdAt: true,
        },
      });

      const signed = signAccessToken({ userId: user.id, isEval: false });
      await tx.authToken.create({
        data: {
          userId: user.id,
          tokenHash: signed.tokenHash,
          expiresAt: signed.expiresAt,
        },
      });

      return { user, signed };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new ConflictError("An account with this email already exists", "EMAIL_EXISTS");
    }
    throw err;
  }

  return {
    user: {
      id: created.user.id,
      name: created.user.name,
      email: created.user.email,
      isEval: created.user.isEval,
      createdAt: created.user.createdAt.toISOString(),
    },
    token: created.signed.token,
    expiresAt: created.signed.expiresAt.toISOString(),
  };
}

export async function loginUser(input: {
  email: string;
  password: string;
}): Promise<AuthSessionResult> {
  const email = normalizeEmail(input.email);
  const user = await prisma.user.findUnique({
    where: { email },
    select: {
      id: true,
      name: true,
      email: true,
      passwordHash: true,
      isEval: true,
      createdAt: true,
    },
  });

  if (!user) {
    // Perform dummy bcrypt work to mitigate timing-based account enumeration
    const dummyHash = await getDummyPasswordHash();
    await verifyPassword(input.password, dummyHash);
    throw new UnauthorizedError("Invalid email or password", "INVALID_CREDENTIALS");
  }

  const passwordMatches = await verifyPassword(input.password, user.passwordHash);
  if (!passwordMatches) {
    throw new UnauthorizedError("Invalid email or password", "INVALID_CREDENTIALS");
  }

  const signed = signAccessToken({ userId: user.id, isEval: user.isEval });
  await prisma.authToken.create({
    data: {
      userId: user.id,
      tokenHash: signed.tokenHash,
      expiresAt: signed.expiresAt,
    },
  });

  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      isEval: user.isEval,
      createdAt: user.createdAt.toISOString(),
    },
    token: signed.token,
    expiresAt: signed.expiresAt.toISOString(),
  };
}

export async function logoutToken(tokenId: string): Promise<void> {
  await prisma.authToken.updateMany({
    where: {
      id: tokenId,
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  });
}

export async function createEvalUserToken(input: EvalTokenInput): Promise<{ token: string }> {
  const uniqueId = crypto.randomUUID();
  const evalEmail = `eval-${uniqueId}@eval.twiggy.local`;
  const randomPassword = crypto.randomBytes(32).toString("hex");
  const passwordHash = await hashPassword(randomPassword);
  const normalizedCity = input.city.trim();

  const token = await prisma.$transaction(async (tx) => {
    const cityMatch = await tx.city.findFirst({
      where: { name: { equals: normalizedCity, mode: "insensitive" } },
      select: { id: true },
    });

    const user = await tx.user.create({
      data: {
        name: `Eval User ${uniqueId.slice(0, 8)}`,
        email: evalEmail,
        passwordHash,
        isEval: true,
        profile: {
          create: {
            diet: input.diet,
            city: normalizedCity,
            cityId: cityMatch?.id ?? null,
            defaultBudget: input.budget ?? null,
          },
        },
      },
      select: { id: true },
    });

    if (input.allergens.length > 0) {
      const allergenRows = await tx.allergen.findMany({
        where: { code: { in: input.allergens } },
        select: { id: true, code: true },
      });
      const idByCode = new Map(allergenRows.map((a) => [a.code, a.id]));
      const missing = input.allergens.filter((code) => !idByCode.has(code));
      if (missing.length > 0) {
        throw new Error(`Missing canonical allergen(s) in database: ${missing.join(", ")}`);
      }

      await tx.userAllergen.createMany({
        data: input.allergens.map((code) => ({
          userId: user.id,
          allergenId: idByCode.get(code)!,
        })),
        skipDuplicates: true,
      });
    }

    const signed = signAccessToken({ userId: user.id, isEval: true });
    await tx.authToken.create({
      data: {
        userId: user.id,
        tokenHash: signed.tokenHash,
        expiresAt: signed.expiresAt,
      },
    });

    return signed.token;
  });

  return { token };
}
