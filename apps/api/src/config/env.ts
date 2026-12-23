import crypto from "node:crypto";
import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// Load root .env first, then allow apps/api/.env to override if present
const repoRoot = path.resolve(__dirname, "../../../..");
dotenv.config({ path: path.join(repoRoot, ".env") });
dotenv.config({ path: path.resolve(__dirname, "../../.env"), override: true });

const durationRegex = /^\d+[smhd]$/;

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required")
    .refine(
      (val) => val.startsWith("postgres://") || val.startsWith("postgresql://"),
      "DATABASE_URL must be a valid PostgreSQL connection string",
    ),
  DATASET_DIR: z.string().default("./data/dataset/twiggy_genie_v1"),
  JWT_SECRET: z.string().optional(),
  JWT_EXPIRES_IN: z
    .string()
    .regex(durationRegex, "JWT_EXPIRES_IN must look like 15m, 2h, 24h, or 7d")
    .default("24h"),
  EVAL_JWT_EXPIRES_IN: z
    .string()
    .regex(durationRegex, "EVAL_JWT_EXPIRES_IN must look like 15m, 2h, 24h, or 7d")
    .default("2h"),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(14).default(10),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  DELIVERY_SPEED_KMH: z.coerce.number().positive().max(120).default(25),
  DELIVERY_FEE_RUPEES: z.coerce.number().int().min(0).max(500).default(30),
  BUDGET_APPROVAL_THRESHOLD: z.coerce.number().int().positive().default(2000),
  ORDER_STATUS_STEP_MS: z.coerce.number().int().min(50).max(600000).default(15000),
  ORDER_SIMULATOR_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
});

export type EnvConfig = Omit<z.infer<typeof envSchema>, "JWT_SECRET"> & {
  JWT_SECRET: string;
  repoRoot: string;
  resolvedDatasetDir: string;
};

let cachedEnv: EnvConfig | null = null;
let fallbackDevSecret: string | null = null;

function resolveJwtSecret(nodeEnv: "development" | "test" | "production", raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length >= 32) {
    return trimmed;
  }
  if (nodeEnv === "production") {
    throw new Error(
      "Invalid environment configuration: JWT_SECRET must be set to at least 32 characters in production",
    );
  }
  if (trimmed.length > 0 && trimmed.length < 32) {
    throw new Error(
      "Invalid environment configuration: JWT_SECRET must be at least 32 characters when provided",
    );
  }
  // Ephemeral secret only for non-production environments when JWT_SECRET is omitted (e.g. unit tests)
  if (!fallbackDevSecret) {
    fallbackDevSecret = crypto.randomBytes(48).toString("hex");
  }
  return fallbackDevSecret;
}

export function getEnv(): EnvConfig {
  if (cachedEnv) return cachedEnv;

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const jwtSecret = resolveJwtSecret(parsed.data.NODE_ENV, parsed.data.JWT_SECRET);

  const resolvedDatasetDir = path.isAbsolute(parsed.data.DATASET_DIR)
    ? parsed.data.DATASET_DIR
    : path.resolve(repoRoot, parsed.data.DATASET_DIR);

  cachedEnv = {
    ...parsed.data,
    JWT_SECRET: jwtSecret,
    repoRoot,
    resolvedDatasetDir,
  };
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
