import { describe, expect, it } from "vitest";
import {
  resolveAesKey,
  sealJson,
  signToken,
  timingSafeStringEqual,
  toBase64,
  unsealJson,
  verifyToken
} from "../src/crypto";

describe("crypto", () => {
  it("seals and unseals JSON using HKDF key derived from WHOOP_CLIENT_SECRET", async () => {
    const key = await resolveAesKey("super-secret-whoop-client-secret");
    const payload = { access_token: "acc_123", refresh_token: "ref_456", expires_at: 999999999 };
    const sealed = await sealJson(key, payload);

    expect(sealed.v).toBe(1);
    expect(sealed.ct).not.toContain("acc_123");
    expect(sealed.ct).not.toContain("ref_456");

    const decrypted = await unsealJson<typeof payload>(key, sealed);
    expect(decrypted).toEqual(payload);
  });

  it("supports an explicit 32-byte base64 TOKEN_ENCRYPTION_KEY override", async () => {
    const explicitKey = toBase64(crypto.getRandomValues(new Uint8Array(32)));
    const key = await resolveAesKey("ignored-when-explicit-set", explicitKey);
    const sealed = await sealJson(key, { hello: "world" });
    expect(await unsealJson(key, sealed)).toEqual({ hello: "world" });
  });

  it("rejects explicit TOKEN_ENCRYPTION_KEY with wrong byte length", async () => {
    const badKey = toBase64(new Uint8Array(16));
    await expect(resolveAesKey("secret", badKey)).rejects.toThrow("32 bytes");
  });

  it("signs and verifies HMAC state tokens with >= 8 chars and rejects tampering/expiry", async () => {
    const secret = "test-whoop-secret";
    const token = await signToken({ kind: "setup" }, secret, 60_000);
    expect(token.length).toBeGreaterThanOrEqual(8);

    expect(await verifyToken(token, secret)).toEqual({ kind: "setup" });
    expect(await verifyToken(`${token}x`, secret)).toBeNull();
    expect(await verifyToken(token, "wrong-secret")).toBeNull();

    const expired = await signToken({ kind: "setup" }, secret, -1000);
    expect(await verifyToken(expired, secret)).toBeNull();
  });

  it("compares bearer strings in constant time", async () => {
    expect(await timingSafeStringEqual("my-token-123", "my-token-123")).toBe(true);
    expect(await timingSafeStringEqual("my-token-123", "my-token-124")).toBe(false);
    expect(await timingSafeStringEqual("short", "much-longer-token")).toBe(false);
  });
});
