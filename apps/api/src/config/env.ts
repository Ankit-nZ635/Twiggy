import path from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

// Load root .env first, then allow apps/api/.env to override if present
const repoRoot = path.resolve(__dirname, "../../../..");
dotenv.config({ path: path.join(repoRoot, ".env") });
dotenv.config({ path: path.resolve(__dirname, "../../.env"), override: true });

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
});

export type EnvConfig = z.infer<typeof envSchema> & {
  repoRoot: string;
  resolvedDatasetDir: string;
};

let cachedEnv: EnvConfig | null = null;

export function getEnv(): EnvConfig {
  if (cachedEnv) return cachedEnv;

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const resolvedDatasetDir = path.isAbsolute(parsed.data.DATASET_DIR)
    ? parsed.data.DATASET_DIR
    : path.resolve(repoRoot, parsed.data.DATASET_DIR);

  cachedEnv = {
    ...parsed.data,
    repoRoot,
    resolvedDatasetDir,
  };
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
