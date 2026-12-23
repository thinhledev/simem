import assert from "node:assert/strict";
import test from "node:test";
import { sanitize } from "../src/memory/sanitize.js";

test("redacts common credential formats and counts each kind", () => {
  const input = [
    "ANTHROPIC_API_KEY=sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345",
    "export OPENAI_API_KEY='sk-proj-abcdefghijklmnopqrstuvwxyz123456'",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "aws AKIAIOSFODNN7EXAMPLE",
    "postgres://admin:hunter2secret@db.internal:5432/app",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
  ].join("\n");
  const { text, redactions } = sanitize(input);
  for (const secret of ["AbCdEfGhIjKlMnOp", "abcdefghijklmnopqrstuvwxyz123456", "ghp_abcdefghij", "AKIAIOSFODNN7EXAMPLE", "hunter2secret", "dozjgNryP4J3", "MIIEow"]) {
    assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
  }
  assert.match(text, /postgres:\/\/admin:\[REDACTED\]@db\.internal/);
  assert.ok((redactions["private-key"] ?? 0) === 1);
  assert.ok(Object.values(redactions).reduce((a, b) => a + b, 0) >= 7);
});

test("leaves ordinary prose and code alone", () => {
  const input = "Use the token bucket in src/rate-limit.ts; the PASSWORD field is validated by zod. const apiKey = config.apiKey;";
  assert.deepEqual(sanitize(input), { text: input, redactions: {} });
});

test("redacts Kaggle credentials, bearer tokens, and passwords given in prose", () => {
  const cases: Array<[input: string, secret: string]> = [
    ["the bare token is KGAT_0123456789abcdef0123", "0123456789abcdef0123"],
    ["KAGGLE_KEY=0123456789abcdef0123456789abcdef", "0123456789abcdef"],
    ['{"username":"sam","key":"0123456789abcdef0123456789abcdef"}', "0123456789abcdef"],
    ["postgres://admin:hunter22xyz@db.internal/app", "hunter22xyz"],
    ["Authorization: Bearer abc123def456ghi789jkl", "abc123def456"],
    ["The staging password is hunter22 for now.", "hunter22"],
  ];
  for (const [input, secret] of cases) {
    const { text, redactions } = sanitize(input);
    assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
    assert.equal(Object.values(redactions).reduce((a, b) => a + b, 0), 1, input);
    assert.deepEqual(sanitize(text), { text, redactions: {} }, "redacting twice changes nothing");
  }
  for (const input of ["The password is required for admins.", "Use Bearer authentication/authorization headers.", 'Set "key": "cache-by-user" in the config.', "The key idea is reusing scratch qubits."]) {
    assert.deepEqual(sanitize(input), { text: input, redactions: {} });
  }
});
