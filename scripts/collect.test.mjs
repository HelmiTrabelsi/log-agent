import assert from "node:assert/strict";
import { test } from "node:test";

import {
  entries,
  fetchAll,
  fetchAllGcp,
  findings,
  gcpEntries,
  isNoise,
  normalize,
  sanitize,
} from "./collect.mjs";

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

/** A fake Loki holding one line per nanosecond: like Loki, newest first, `limit` max. */
function fakeLoki(limit) {
  const calls = [];
  const fetchPage = async (start, end) => {
    calls.push([start, end]);
    const values = [];
    for (
      let ns = end - 1n;
      ns >= start && ns >= 0n && values.length < limit;
      ns--
    ) {
      values.push([String(ns), `boom ${ns}`]);
    }
    return {
      data: { result: [{ stream: { service_name: "poap-api" }, values }] },
    };
  };
  return { fetchPage, calls };
}

test("reads the whole window, page after page, without repeating a line", async () => {
  const loki = fakeLoki(5);
  const { entries: all, truncated } = await fetchAll(
    loki.fetchPage,
    0n,
    12n,
    5,
    1000,
  );
  assert.equal(truncated, false);
  assert.equal(all.length, 12);
  assert.equal(new Set(all.map((e) => e.ns)).size, 12);
  assert.deepEqual(loki.calls, [
    [0n, 12n],
    [0n, 7n],
    [0n, 2n],
  ]);
});

test("stops at maxLines and says the count is incomplete", async () => {
  const loki = fakeLoki(5);
  const { entries: all, truncated } = await fetchAll(
    loki.fetchPage,
    0n,
    100n,
    5,
    10,
  );
  assert.equal(truncated, true);
  assert.equal(all.length, 10);
});

test("treats outages, timeouts and health checks as noise, not code bugs", () => {
  const entry = (line, err_type) => ({
    line,
    labels: {},
    metadata: { err_type },
  });
  assert.equal(isNoise(entry("connect ECONNREFUSED 10.0.0.4:5432")), true);
  assert.equal(isNoise(entry("GET /health check failed: 503")), true);
  assert.equal(isNoise(entry("upstream answered 502 Bad Gateway")), true);
  assert.equal(isNoise(entry("request failed", "ConnectTimeoutError")), true);
  assert.equal(isNoise(entry('column "trace_parent" does not exist')), false);
  assert.equal(
    isNoise(entry("Cannot read properties of undefined", "TypeError")),
    false,
  );
});

const gcp = {
  entries: [
    {
      timestamp: "2026-12-07T10:00:00.123Z",
      severity: "ERROR",
      resource: {
        type: "cloud_run_revision",
        labels: { service_name: "shop-api" },
      },
      trace: "projects/shop-prod/traces/adb184bc773a508e95a8869e22810b80",
      jsonPayload: {
        message: "Order 7f9c2a1e-1111-4222-8333-944455556666 failed",
        event: "order.failed",
        err: {
          type: "TypeError",
          stack: "TypeError: x\n    at pay (src/pay.ts:12:3)",
        },
        version: "d54660021eccb91ec15886518ad0746aa53f7c09",
      },
    },
    {
      timestamp: "2026-12-07T09:00:00Z",
      resource: { type: "k8s_container", labels: { container_name: "worker" } },
      textPayload: "Order 0a0a0a0a-1111-4222-8333-944455556666 failed",
    },
  ],
};

test("reads Cloud Logging entries like Loki ones: service, event, error, stack, trace", () => {
  const [run, gke] = gcpEntries(gcp);
  const [finding] = findings([run], 1);
  assert.equal(finding.service, "shop-api");
  assert.equal(finding.event, "order.failed");
  assert.equal(finding.errType, "TypeError");
  assert.match(finding.sample.stack, /src\/pay\.ts:12/);
  assert.equal(finding.sample.traceId, "adb184bc773a508e95a8869e22810b80");
  assert.equal(
    finding.sample.version,
    "d54660021eccb91ec15886518ad0746aa53f7c09",
  );
  assert.equal(finding.sample.time, "2026-12-07T10:00:00.123Z");
  assert.equal(findings([gke], 1)[0].service, "worker");
  assert.equal(gke.line, "Order 0a0a0a0a-1111-4222-8333-944455556666 failed");
});

test("follows Cloud Logging's page tokens, and stops at maxLines", async () => {
  const pages = { undefined: { ...gcp, nextPageToken: "p2" }, p2: gcp };
  const seen = [];
  const fetchPage = async (token) => (seen.push(token), pages[token]);
  const all = await fetchAllGcp(fetchPage, 1000);
  assert.deepEqual(seen, [undefined, "p2"]);
  assert.equal(all.entries.length, 4);
  assert.equal(all.truncated, false);
  const cut = await fetchAllGcp(fetchPage, 2);
  assert.equal(cut.entries.length, 2);
  assert.equal(cut.truncated, true);
});
