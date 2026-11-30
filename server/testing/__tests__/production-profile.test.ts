import { describe, expect, it } from "vitest";
import { applyProductionProfile, isProductionProfile, type ProfileTarget } from "../production-profile";

/** The environment prepareTestEnvironment leaves for a database-mode browser run. */
const prepared = (): NodeJS.ProcessEnv => ({
  NODE_ENV: "test", PFA_TEST_MODE: "database", PFA_TEST_OUTBOUND: "deny", TEST_BROWSER_CLIENT: "built",
  PFA_BROWSER_PROFILE: "production", TRUST_PROXY: "false",
});

describe("R20.3 production-mode browser profile", () => {
  it("leaves test mode so CSRF and the limiters are live, behind one trusted proxy hop", () => {
    const env = prepared();
    expect(isProductionProfile(env)).toBe(true);
    expect(applyProductionProfile(env)).toEqual({ profile: "production", nodeEnv: "development", client: "built", trustProxy: "1" });
    expect(env).toMatchObject({ NODE_ENV: "development", DATABASE_SSL: "false", TRUST_PROXY: "1", SCHEDULER_ENABLED: "false" });
  });

  it.each<[string, NodeJS.ProcessEnv]>([
    ["an unprotected process", { NODE_ENV: "development" }],
    ["unit mode", { PFA_TEST_MODE: "unit" }],
    ["open outbound egress", { PFA_TEST_OUTBOUND: "allow" }],
    ["the Vite dev client", { TEST_BROWSER_CLIENT: undefined }],
  ])("refuses to start from %s", (_case, overrides) => {
    const env = { ...prepared(), ...overrides };
    expect(() => applyProductionProfile(env)).toThrow(/production-mode profile/);
    expect(env.NODE_ENV).toBe(overrides.NODE_ENV ?? "test");
  });

  it("is off unless asked for", () => {
    expect(isProductionProfile({ ...prepared(), PFA_BROWSER_PROFILE: undefined })).toBe(false);
  });
});

describe("the production runtime (NODE_ENV=production on the manifest's TLS origin, Redis and database TLS)", () => {
  const target = { server: { origin: "https://127.0.0.1:5443" }, redis: { host: "127.0.0.1", port: 56379 } };
  const verifiedRedisUrl = "redis://127.0.0.1:56379";
  const runtime = (): NodeJS.ProcessEnv => ({
    ...prepared(), PFA_BROWSER_RUNTIME: "production",
    PFA_TEST_TLS_CA_FILE: "/job/ca.crt", PFA_TEST_TLS_CERT_FILE: "/job/server.crt", PFA_TEST_TLS_KEY_FILE: "/job/server.key",
  });

  it("runs the app as production on the manifest's endpoints, with verified database TLS", () => {
    const env = runtime();
    expect(applyProductionProfile(env, target, verifiedRedisUrl)).toEqual({ profile: "production", nodeEnv: "production", client: "built", trustProxy: "1" });
    expect(env).toMatchObject({
      NODE_ENV: "production", DATABASE_SSL: "true", DATABASE_SSL_CA_FILE: "/job/ca.crt", REDIS_URL: "redis://127.0.0.1:56379",
      TRUST_PROXY: "1", SCHEDULER_ENABLED: "false", WEBAUTHN_RP_ID: "127.0.0.1", WEBAUTHN_ORIGIN: "https://127.0.0.1:5443",
    });
  });

  it.each<[string, NodeJS.ProcessEnv, ProfileTarget | undefined]>([
    ["an http manifest origin", runtime(), { ...target, server: { origin: "http://127.0.0.1:5000" } }],
    ["no manifest Redis", runtime(), { server: target.server }],
    ["no manifest", runtime(), undefined],
    ["no generated CA", { ...runtime(), PFA_TEST_TLS_CA_FILE: undefined }, target],
  ])("refuses %s and stays in test mode", (_case, env, given) => {
    expect(() => applyProductionProfile(env, given, verifiedRedisUrl)).toThrow(/production runtime/);
    expect(env.NODE_ENV).toBe("test");
  });

  it("refuses to enter production until the Redis identity has been verified", () => {
    const env = runtime();
    expect(() => applyProductionProfile(env, target)).toThrow(/verified manifest Redis/);
    expect(env.NODE_ENV).toBe("test");
    expect(env.REDIS_URL).toBeUndefined();
  });
});
