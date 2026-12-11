import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { __resetRateLimits } from "../../src/http/middleware/rateLimit.js";

/**
 * The HTTP boundary, exercised through the real middleware stack. Every request
 * here is refused before it reaches the database, so no infrastructure is
 * needed.
 */
const app = createApp();
const ORIGIN = "http://localhost:3000";
const SIGN_IN_LIMIT = 20;

describe("HTTP boundary", () => {
  beforeEach(() => __resetRateLimits());

  it("does not let a client pick its own address to escape the sign-in limit", async () => {
    // A direct client can put anything in X-Forwarded-For. If the API trusted
    // it, every request below would get a fresh bucket and none would be
    // refused — unlimited password guessing at ~128 MB of scrypt per guess.
    const statuses: number[] = [];
    for (let i = 0; i < SIGN_IN_LIMIT + 5; i++) {
      const res = await request(app)
        .post("/api/auth/login")
        .set("Origin", ORIGIN)
        .set("X-Requested-With", "docchat")
        .set("X-Forwarded-For", `203.0.113.${i}`)
        .send({});
      statuses.push(res.status);
    }

    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    // Until the limit is reached, each one is refused by validation (422) instead.
    expect(new Set(statuses.slice(0, SIGN_IN_LIMIT))).toEqual(new Set([422]));
  });

  it("refuses a state-changing request that lacks the fetch header", async () => {
    // A cross-site form can POST, but it cannot set a custom header without a
    // preflight that the CORS allow-list rejects.
    const res = await request(app).post("/api/auth/login").set("Origin", ORIGIN).send({});

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
  });

  it("requires a session for documents and chat", async () => {
    for (const path of ["/api/documents", "/api/chat/conversations"]) {
      const res = await request(app).get(path).set("Origin", ORIGIN);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("unauthenticated");
    }
  });

  it("never reveals the framework or a stack trace", async () => {
    const res = await request(app).get("/api/no-such-route").set("Origin", ORIGIN);

    expect(res.status).toBe(404);
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/at \w+ \(|node_modules/);
  });
});
