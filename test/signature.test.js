import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyLinearSignature } from "../src/signature.js";

test("verifies valid signature", () => {
  const payload = Buffer.from(JSON.stringify({ hello: "world" }));
  const secret = "test-secret";
  const signature = createHmac("sha256", secret).update(payload).digest("hex");

  assert.equal(verifyLinearSignature(payload, signature, secret), true);
});

test("rejects invalid signature", () => {
  const payload = Buffer.from(JSON.stringify({ hello: "world" }));
  const secret = "test-secret";

  assert.equal(verifyLinearSignature(payload, "invalid", secret), false);
});
