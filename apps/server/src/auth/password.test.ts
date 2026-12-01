import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "./password";

describe("password hashing", () => {
  it("verifies the password it hashed and rejects any other", async () => {
    const stored = await hashPassword("correct horse");
    expect(stored).toMatch(/^scrypt\$[\w-]+\$[\w-]+$/);
    expect(await verifyPassword("correct horse", stored)).toBe(true);
    expect(await verifyPassword("correct horsE", stored)).toBe(false);
    expect(await verifyPassword("", stored)).toBe(false);
  });

  it("salts each hash, so the same password never hashes the same twice", async () => {
    expect(await hashPassword("a")).not.toBe(await hashPassword("a"));
  });

  it("throws on a stored hash it cannot read", async () => {
    await expect(verifyPassword("a", "bcrypt$x$y")).rejects.toThrow(/scrypt\$salt\$key/);
  });
});
