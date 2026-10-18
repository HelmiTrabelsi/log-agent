import assert from "node:assert/strict";
import { test } from "node:test";

import { entries, findings, normalize, sanitize } from "./collect.mjs";

const loki = {
  data: {
    result: [
      {
        stream: { service_name: "poap-worker", detected_level: "error" },
        values: [
          [
            "1792186197396000000",
            "Job 7f9c2a1e-1111-4222-8333-944455556666: tracking failed",
            {
              structuredMetadata: {
                event: "mint.tracking_failed",
                err_type: "TypeError",
                err_stack:
                  "TypeError: fetch failed\n    at track (src/claims/mint-worker.ts:244:9)",
                trace_id: "adb184bc773a508e95a8869e22810b80",
                version: "d54660021eccb91ec15886518ad0746aa53f7c09",
                context: "MintWorker",
              },
            },
          ],
          [
            "1792186198396000000",
            "Job 0a0a0a0a-1111-4222-8333-944455556666: tracking failed",
            {
              structuredMetadata: {
                event: "mint.tracking_failed",
                err_type: "TypeError",
                context: "MintWorker",
              },
            },
          ],
        ],
      },
      {
        stream: { service_name: "poap-api" },
        values: [
          ["1792186199396000000", 'column "trace_parent" does not exist', {}],
        ],
      },
    ],
  },
};

test("groups the same error whatever ids it carries, most frequent first", () => {
  const result = findings(entries(loki), 3);
  assert.equal(result.length, 2);
  assert.equal(result[0].count, 2);
  assert.equal(result[0].event, "mint.tracking_failed");
  assert.equal(result[0].sample.traceId, "adb184bc773a508e95a8869e22810b80");
  assert.equal(
    result[0].sample.version,
    "d54660021eccb91ec15886518ad0746aa53f7c09",
  );
  assert.match(result[0].sample.stack, /mint-worker\.ts:244/);
  assert.equal(result[1].service, "poap-api");
  assert.match(result[0].fingerprint, /^[0-9a-f]{12}$/);
});

test("keeps at most the requested number of findings", () => {
  assert.equal(findings(entries(loki), 1).length, 1);
});

test("normalizes ids and numbers so one bug is one finding", () => {
  assert.equal(
    normalize(
      "Job 7f9c2a1e-1111-4222-8333-944455556666 attempt 3 tx 0xabcdef0123456789",
    ),
    "Job <uuid> attempt <n> tx <hex>",
  );
});

test("sanitizes what reaches the model: no control characters, bounded size", () => {
  assert.equal(sanitize("ok\u0007\u001b[31m red", 100), "ok[31m red");
  assert.equal(sanitize("x".repeat(10), 4), "xxxx…[truncated]");
  assert.equal(sanitize(undefined, 10), null);
});
