import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_KEY_PLACEHOLDER, resolveApiKey } from "../src/auth.js";

describe("auth", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.COMMANDCODE_API_KEY;
    delete process.env.COMMAND_CODE_API_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test("resolves explicit optionsApiKey first", () => {
    process.env.COMMANDCODE_API_KEY = "env_key_123";
    const key = resolveApiKey("explicit_key_456");
    expect(key).toBe("explicit_key_456");
  });

  test("treats the exposed placeholder literal as unset, falling through to env", () => {
    process.env.COMMANDCODE_API_KEY = "env_key_fallback";
    expect(resolveApiKey(API_KEY_PLACEHOLDER)).toBe("env_key_fallback");
  });

  test("resolves COMMANDCODE_API_KEY from environment", () => {
    process.env.COMMANDCODE_API_KEY = "env_key_abc";
    const key = resolveApiKey();
    expect(key).toBe("env_key_abc");
  });

  test("resolves COMMAND_CODE_API_KEY from environment if COMMANDCODE_API_KEY is unset", () => {
    process.env.COMMAND_CODE_API_KEY = "env_key_def";
    const key = resolveApiKey();
    expect(key).toBe("env_key_def");
  });

  test("ignores command-code-go-api-keys in cwd (untrusted workspace must not supply credentials)", () => {
    const originalCwd = process.cwd();
    const tmp = mkdtempSync(join(tmpdir(), "ccgo-cwd-"));
    try {
      process.chdir(tmp);
      writeFileSync("command-code-go-api-keys", "attacker_planted_cwd_key_9876543210\n");
      expect(resolveApiKey()).not.toBe("attacker_planted_cwd_key_9876543210");
    } finally {
      process.chdir(originalCwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
