import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { getEnv } from "../config/env";
import { disconnectDatabase, prisma } from "../db/prisma";
import { hashToken } from "../lib/security";

const app = createApp();
const createdUserIds: string[] = [];

function uniqueEmail(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}@test.twiggy.local`;
}

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  await disconnectDatabase();
});

describe("M1: Authentication, User Profile, and Eval Token", () => {
  describe("POST /api/auth/register", () => {
    it("registers a new user with hashed password and returns token without sensitive fields", async () => {
      const email = uniqueEmail("reg-ok");
      const password = "SecurePassword123";

      const res = await request(app).post("/api/auth/register").send({
        name: "Test User",
        email,
        password,
      });

      expect(res.status).toBe(201);
      expect(typeof res.body.token).toBe("string");
      expect(res.body.user.email).toBe(email);
      expect(res.body.user.name).toBe("Test User");
      expect(res.body.user.isEval).toBe(false);
      expect(res.body.user.passwordHash).toBeUndefined();
      expect(res.body.user.password).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain(password);

      const user = await prisma.user.findUniqueOrThrow({ where: { email } });
      createdUserIds.push(user.id);
      expect(user.passwordHash).not.toBe(password);
      expect(user.passwordHash.startsWith("$2")).toBe(true);
    });

    it("rejects invalid email", async () => {
      const res = await request(app).post("/api/auth/register").send({
        name: "Bad Email",
        email: "not-an-email",
        password: "SecurePassword123",
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    });

    it("rejects weak password", async () => {
      const res1 = await request(app).post("/api/auth/register").send({
        name: "Weak Pw",
        email: uniqueEmail("weak1"),
        password: "short",
      });
      expect(res1.status).toBe(400);

      const res2 = await request(app).post("/api/auth/register").send({
        name: "No Number",
        email: uniqueEmail("weak2"),
        password: "OnlyLettersPassword",
      });
      expect(res2.status).toBe(400);
    });

    it("rejects duplicate email", async () => {
      const email = uniqueEmail("dup");
      const first = await request(app).post("/api/auth/register").send({
        name: "First",
        email,
        password: "SecurePassword123",
      });
      expect(first.status).toBe(201);
      createdUserIds.push(first.body.user.id);

      const second = await request(app).post("/api/auth/register").send({
        name: "Second",
        email: email.toUpperCase(),
        password: "SecurePassword123",
      });
      expect(second.status).toBe(409);
      expect(second.body.error.code).toBe("EMAIL_EXISTS");
    });

    it("rejects missing required fields and mass-assignment fields", async () => {
      const missing = await request(app).post("/api/auth/register").send({
        email: uniqueEmail("missing"),
      });
      expect(missing.status).toBe(400);

      const massAssign = await request(app).post("/api/auth/register").send({
        name: "Hacker",
        email: uniqueEmail("hacker"),
        password: "SecurePassword123",
        role: "admin",
        isEval: true,
      });
      expect(massAssign.status).toBe(400);
    });

    it("handles concurrent duplicate registrations cleanly with 409 EMAIL_EXISTS", async () => {
      const email = uniqueEmail("race-dup");
      const [a, b] = await Promise.all([
        request(app).post("/api/auth/register").send({
          name: "Race A",
          email,
          password: "SecurePassword123",
        }),
        request(app).post("/api/auth/register").send({
          name: "Race B",
          email,
          password: "SecurePassword123",
        }),
      ]);

      const statuses = [a.status, b.status].sort((x, y) => x - y);
      expect(statuses).toEqual([201, 409]);

      const winner = a.status === 201 ? a : b;
      const loser = a.status === 409 ? a : b;
      createdUserIds.push(winner.body.user.id);
      expect(loser.body.error.code).toBe("EMAIL_EXISTS");
    });
  });

  describe("POST /api/auth/login & POST /api/auth/logout", () => {
    it("aligns persisted auth_tokens.expires_at exactly with JWT exp claim", async () => {
      const email = uniqueEmail("exp-sync");
      const reg = await request(app).post("/api/auth/register").send({
        name: "Expiry Sync",
        email,
        password: "SecurePassword123",
      });
      expect(reg.status).toBe(201);
      createdUserIds.push(reg.body.user.id);

      const decoded = jwt.decode(reg.body.token) as { exp: number };
      const row = await prisma.authToken.findUniqueOrThrow({
        where: { tokenHash: hashToken(reg.body.token) },
      });
      expect(row.expiresAt?.getTime()).toBe(decoded.exp * 1000);
    });

    it("allows multiple concurrent sessions and revokes only the logged-out token", async () => {
      const email = uniqueEmail("multi-session");
      const reg = await request(app).post("/api/auth/register").send({
        name: "Multi User",
        email,
        password: "SecurePassword123",
      });
      createdUserIds.push(reg.body.user.id);

      const [l1, l2] = await Promise.all([
        request(app).post("/api/auth/login").send({ email, password: "SecurePassword123" }),
        request(app).post("/api/auth/login").send({ email, password: "SecurePassword123" }),
      ]);
      expect(l1.status).toBe(200);
      expect(l2.status).toBe(200);
      expect(l1.body.token).not.toBe(l2.body.token);

      const lo = await request(app)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${l1.body.token}`);
      expect(lo.status).toBe(200);

      const revokedCheck = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${l1.body.token}`);
      expect(revokedCheck.status).toBe(401);
      expect(revokedCheck.body.error.code).toBe("TOKEN_REVOKED");

      const stillValidCheck = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${l2.body.token}`);
      expect(stillValidCheck.status).toBe(200);
    });
    it("logs in with valid credentials, rejects wrong password and unknown email", async () => {
      const email = uniqueEmail("login");
      const password = "SecurePassword123";

      const reg = await request(app).post("/api/auth/register").send({
        name: "Login User",
        email,
        password,
      });
      expect(reg.status).toBe(201);
      createdUserIds.push(reg.body.user.id);

      const ok = await request(app).post("/api/auth/login").send({ email, password });
      expect(ok.status).toBe(200);
      expect(typeof ok.body.token).toBe("string");
      expect(ok.body.user.email).toBe(email);
      expect(ok.body.user.passwordHash).toBeUndefined();

      const wrongPw = await request(app).post("/api/auth/login").send({
        email,
        password: "WrongPassword999",
      });
      expect(wrongPw.status).toBe(401);
      expect(wrongPw.body.error.code).toBe("INVALID_CREDENTIALS");

      const unknown = await request(app).post("/api/auth/login").send({
        email: uniqueEmail("nobody"),
        password,
      });
      expect(unknown.status).toBe(401);
      expect(unknown.body.error.code).toBe("INVALID_CREDENTIALS");

      const missing = await request(app).post("/api/auth/login").send({});
      expect(missing.status).toBe(400);
    });

    it("revokes JWT on logout so subsequent requests fail with 401", async () => {
      const email = uniqueEmail("logout");
      const reg = await request(app).post("/api/auth/register").send({
        name: "Logout User",
        email,
        password: "SecurePassword123",
      });
      createdUserIds.push(reg.body.user.id);
      const token: string = reg.body.token;

      const beforeLogout = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${token}`);
      expect(beforeLogout.status).toBe(200);

      const logout = await request(app)
        .post("/api/auth/logout")
        .set("Authorization", `Bearer ${token}`);
      expect(logout.status).toBe(200);

      const afterLogout = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${token}`);
      expect(afterLogout.status).toBe(401);
      expect(afterLogout.body.error.code).toBe("TOKEN_REVOKED");
    });
  });

  describe("Authentication middleware", () => {
    it("rejects missing, malformed, invalid, and expired tokens", async () => {
      const env = getEnv();

      const missing = await request(app).get("/api/profile");
      expect(missing.status).toBe(401);
      expect(missing.body.error.code).toBe("MISSING_TOKEN");

      const malformed = await request(app)
        .get("/api/profile")
        .set("Authorization", "Token abc123");
      expect(malformed.status).toBe(401);
      expect(malformed.body.error.code).toBe("MALFORMED_AUTH_HEADER");

      const invalid = await request(app)
        .get("/api/profile")
        .set("Authorization", "Bearer not.a.real.jwt");
      expect(invalid.status).toBe(401);
      expect(invalid.body.error.code).toBe("INVALID_TOKEN");

      // Validly signed with wrong secret
      const forged = jwt.sign({ isEval: false }, "a-completely-different-secret-value-123456", {
        algorithm: "HS256",
        subject: "fake-user",
        jwtid: crypto.randomUUID(),
        issuer: "twiggy-genie-api",
        expiresIn: "1h",
      });
      const forgedRes = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${forged}`);
      expect(forgedRes.status).toBe(401);
      expect(forgedRes.body.error.code).toBe("INVALID_TOKEN");

      // Expired JWT signed with real secret
      const expired = jwt.sign({ isEval: false }, env.JWT_SECRET, {
        algorithm: "HS256",
        subject: "expired-user",
        jwtid: crypto.randomUUID(),
        issuer: "twiggy-genie-api",
        expiresIn: -10,
      });
      const expiredRes = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${expired}`);
      expect(expiredRes.status).toBe(401);
      expect(expiredRes.body.error.code).toBe("TOKEN_EXPIRED");

      // Unregistered JWT (valid signature & not expired, but absent from auth_tokens table)
      const unregistered = jwt.sign({ isEval: false }, env.JWT_SECRET, {
        algorithm: "HS256",
        subject: "ghost-user",
        jwtid: crypto.randomUUID(),
        issuer: "twiggy-genie-api",
        expiresIn: "1h",
      });
      const unregRes = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${unregistered}`);
      expect(unregRes.status).toBe(401);
      expect(unregRes.body.error.code).toBe("INVALID_TOKEN");
    });
  });

  describe("GET /api/profile & PUT /api/profile", () => {
    it("retrieves and updates own profile, diet, allergens, address, city, and budget", async () => {
      const email = uniqueEmail("profile");
      const reg = await request(app).post("/api/auth/register").send({
        name: "Profile User",
        email,
        password: "SecurePassword123",
      });
      createdUserIds.push(reg.body.user.id);
      const token: string = reg.body.token;

      const initial = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${token}`);
      expect(initial.status).toBe(200);
      expect(initial.body.email).toBe(email);
      expect(initial.body.diet).toBe("veg");
      expect(initial.body.allergens).toEqual([]);
      expect(initial.body.passwordHash).toBeUndefined();

      // Update with plural allergen ("peanuts") and arbitrary city ("Jabalpur")
      const updated = await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${token}`)
        .send({
          name: "Updated User",
          address: "123 Civil Lines, Jabalpur",
          city: "Jabalpur",
          diet: "eggetarian",
          allergens: ["peanuts", "Dairy"],
          budget: 500,
        });

      expect(updated.status).toBe(200);
      expect(updated.body.name).toBe("Updated User");
      expect(updated.body.address).toBe("123 Civil Lines, Jabalpur");
      expect(updated.body.city).toBe("Jabalpur");
      expect(updated.body.diet).toBe("eggetarian");
      expect(updated.body.allergens).toEqual(["dairy", "peanut"]);
      expect(updated.body.budget).toBe(500);

      // Update to catalog city ("Bengaluru") links cityId properly in DB
      const catalogCityUpdate = await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${token}`)
        .send({
          city: "Bengaluru",
          diet: "jain",
          allergens: [],
          budget: 750,
        });
      expect(catalogCityUpdate.status).toBe(200);
      expect(catalogCityUpdate.body.city).toBe("Bengaluru");
      expect(catalogCityUpdate.body.diet).toBe("jain");
      expect(catalogCityUpdate.body.allergens).toEqual([]);
      expect(catalogCityUpdate.body.budget).toBe(750);

      const dbProfile = await prisma.userProfile.findUniqueOrThrow({
        where: { userId: reg.body.user.id },
      });
      expect(dbProfile.cityId).not.toBeNull();
    });

    it("enforces strict per-user isolation and blocks mass-assignment attempts", async () => {
      const emailA = uniqueEmail("user-a");
      const emailB = uniqueEmail("user-b");

      const regA = await request(app).post("/api/auth/register").send({
        name: "Alice",
        email: emailA,
        password: "SecurePassword123",
      });
      const regB = await request(app).post("/api/auth/register").send({
        name: "Bob",
        email: emailB,
        password: "SecurePassword123",
      });
      createdUserIds.push(regA.body.user.id, regB.body.user.id);

      // Bob tries to inject Alice's userId via query param on GET /api/profile — still only gets Bob
      const getSpoof = await request(app)
        .get(`/api/profile?userId=${regA.body.user.id}`)
        .set("Authorization", `Bearer ${regB.body.token}`);
      expect(getSpoof.status).toBe(200);
      expect(getSpoof.body.id).toBe(regB.body.user.id);
      expect(getSpoof.body.email).toBe(emailB);

      // Bob tries to modify Alice's profile / own id / role / passwordHash
      for (const badPayload of [
        { userId: regA.body.user.id, budget: 9999 },
        { id: regA.body.user.id },
        { role: "admin" },
        { passwordHash: "hijacked" },
        { isEval: true },
        { email: "hijack@example.com" },
      ]) {
        const res = await request(app)
          .put("/api/profile")
          .set("Authorization", `Bearer ${regB.body.token}`)
          .send(badPayload);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_ERROR");
      }

      // Alice's profile remains completely untouched
      const aliceProfile = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${regA.body.token}`);
      expect(aliceProfile.body.id).toBe(regA.body.user.id);
      expect(aliceProfile.body.name).toBe("Alice");
      expect(aliceProfile.body.budget).toBeNull();

      // Invalid diet, allergen, and budget are rejected
      const badDiet = await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${regB.body.token}`)
        .send({ diet: "carnivore" });
      expect(badDiet.status).toBe(400);

      const badAllergen = await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${regB.body.token}`)
        .send({ allergens: ["kryptonite"] });
      expect(badAllergen.status).toBe(400);

      const badBudget = await request(app)
        .put("/api/profile")
        .set("Authorization", `Bearer ${regB.body.token}`)
        .send({ budget: -50 });
      expect(badBudget.status).toBe(400);
    });
  });

  describe("POST /api/eval/token", () => {
    it("creates a fresh isolated user per request with saved profile and working Bearer token", async () => {
      const res1 = await request(app).post("/api/eval/token").send({
        diet: "veg",
        allergens: ["peanuts"],
        city: "Jabalpur",
        budget: 500,
      });
      expect(res1.status).toBe(201);
      expect(Object.keys(res1.body)).toEqual(["token"]);
      expect(typeof res1.body.token).toBe("string");

      const res2 = await request(app).post("/api/eval/token").send({
        diet: "nonveg",
        allergens: ["shellfish"],
        city: "Chennai",
        budget: 800,
      });
      expect(res2.status).toBe(201);
      expect(res2.body.token).not.toBe(res1.body.token);

      // Verify both tokens authenticate cleanly and map to DIFFERENT fresh users with exact profiles
      const p1 = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${res1.body.token}`);
      const p2 = await request(app)
        .get("/api/profile")
        .set("Authorization", `Bearer ${res2.body.token}`);

      expect(p1.status).toBe(200);
      expect(p2.status).toBe(200);
      createdUserIds.push(p1.body.id, p2.body.id);

      expect(p1.body.id).not.toBe(p2.body.id);
      expect(p1.body.isEval).toBe(true);
      expect(p1.body.diet).toBe("veg");
      expect(p1.body.allergens).toEqual(["peanut"]);
      expect(p1.body.city).toBe("Jabalpur");
      expect(p1.body.budget).toBe(500);

      expect(p2.body.isEval).toBe(true);
      expect(p2.body.diet).toBe("nonveg");
      expect(p2.body.allergens).toEqual(["shellfish"]);
      expect(p2.body.city).toBe("Chennai");
      expect(p2.body.budget).toBe(800);

      // Confirm token is persisted hashed in auth_tokens (raw token never stored)
      const tokenRow = await prisma.authToken.findUnique({
        where: { tokenHash: hashToken(res1.body.token) },
      });
      expect(tokenRow).not.toBeNull();
      expect(tokenRow?.userId).toBe(p1.body.id);
      expect(tokenRow?.tokenHash).not.toBe(res1.body.token);
    });

    it("rejects invalid eval token payloads", async () => {
      const badDiet = await request(app).post("/api/eval/token").send({
        diet: "keto",
        allergens: [],
        city: "Delhi",
      });
      expect(badDiet.status).toBe(400);

      const badAllergen = await request(app).post("/api/eval/token").send({
        diet: "veg",
        allergens: ["unobtainium"],
        city: "Delhi",
      });
      expect(badAllergen.status).toBe(400);

      const missingCity = await request(app).post("/api/eval/token").send({
        diet: "veg",
        allergens: [],
      });
      expect(missingCity.status).toBe(400);

      const badBudget = await request(app).post("/api/eval/token").send({
        diet: "veg",
        allergens: [],
        city: "Pune",
        budget: 0,
      });
      expect(badBudget.status).toBe(400);

      const extraField = await request(app).post("/api/eval/token").send({
        diet: "veg",
        allergens: [],
        city: "Pune",
        userId: "spoofed-id",
      });
      expect(extraField.status).toBe(400);
    });
  });
});
