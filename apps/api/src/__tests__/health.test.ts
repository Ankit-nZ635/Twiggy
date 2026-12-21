import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import * as prismaModule from "../db/prisma";

const app = createApp();

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prismaModule.disconnectDatabase();
});

describe("Health & error handling endpoints", () => {
  it("GET /health returns ok with live PostgreSQL connectivity and catalog counts", async () => {
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body.status).toBe("ok");
    expect(res.body.service).toBe("twiggy-api");
    expect(res.body.database.connected).toBe(true);
    expect(typeof res.body.database.latencyMs).toBe("number");
    expect(res.body.catalog).toEqual({
      restaurants: 120,
      dishes: 3000,
      cities: 6,
      cuisines: 8,
      allergens: 7,
    });
  });

  it("GET /api/health returns the same ok response", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
    expect(res.body.catalog.restaurants).toBe(120);
    expect(res.body.catalog.dishes).toBe(3000);
  });

  it("GET /health returns 503 degraded without leaking secrets when database ping fails", async () => {
    vi.spyOn(prismaModule, "pingDatabase").mockResolvedValue({
      ok: false,
      latencyMs: 5,
      error: "postgresql://secret:password@db:5432/twiggy unreachable",
    });

    const res = await request(app).get("/health");
    expect(res.status).toBe(503);
    expect(res.body.status).toBe("degraded");
    expect(res.body.database.connected).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("password");
  });

  it("allows configured CORS origins and omits header for disallowed origins", async () => {
    const allowed = await request(app)
      .get("/health")
      .set("Origin", "http://localhost:3000");
    expect(allowed.headers["access-control-allow-origin"]).toBe("http://localhost:3000");

    const blocked = await request(app)
      .get("/health")
      .set("Origin", "https://evil.example.com");
    expect(blocked.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("returns structured 400 JSON for malformed JSON bodies", async () => {
    const res = await request(app)
      .post("/health")
      .set("Content-Type", "application/json")
      .send("{bad json");

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: {
        code: "INVALID_JSON",
        message: "Request body contains invalid JSON",
      },
    });
  });

  it("returns structured 413 JSON for oversized payloads (>1MB)", async () => {
    const oversized = JSON.stringify({ data: "x".repeat(1024 * 1024 + 1024) });
    const res = await request(app)
      .post("/health")
      .set("Content-Type", "application/json")
      .send(oversized);

    expect(res.status).toBe(413);
    expect(res.body).toEqual({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds the maximum allowed size",
      },
    });
  });

  it("returns structured 404 JSON for unknown routes", async () => {
    const res = await request(app).get("/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Route not found: GET /api/does-not-exist",
      },
    });
  });
});
