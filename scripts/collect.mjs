// Finds what is going wrong on POAP: error log lines from Grafana Cloud Loki, grouped into
// findings (same service, event, error type and message shape), most frequent first.
//
//   node scripts/collect.mjs > findings.json
//
// Env: LOKI_URL (https://logs-prod-XXX.grafana.net), LOKI_USER (the Loki instance id),
// GRAFANA_READ_TOKEN (logs:read only), WINDOW_HOURS (default 6), MAX_FINDINGS (default 3).
// The log text is untrusted (it can carry user input): it is sanitized and truncated here, and
// the agent's prompt treats it as data.
import { createHash } from "node:crypto";

const QUERY = '{service_name=~"poap-.*"} | detected_level = "error"';

/** Same error, whatever ids or numbers its message carries. */
export function normalize(message) {
  return message
    .replace(/0x[0-9a-fA-F]{8,}/g, "<hex>")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "<uuid>",
    )
    .replace(/\d+(\.\d+)?/g, "<n>")
    .slice(0, 200);
}

/** Printable text only, at most `max` characters: what reaches the model. */
export function sanitize(value, max) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/[^\P{C}\n\t]/gu, "");
  return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
}

/** The first of `keys` present in the entry's labels or metadata (Loki flattens `err.type`). */
function field(entry, ...keys) {
  for (const key of keys) {
    for (const source of [entry.metadata, entry.labels]) {
      if (source?.[key] !== undefined && source[key] !== "") return source[key];
    }
  }
  return undefined;
}

/** Loki streams (categorize-labels encoding) to flat entries. */
export function entries(response) {
  const out = [];
  for (const stream of response?.data?.result ?? []) {
    for (const [ns, line, extra] of stream.values ?? []) {
      out.push({
        time: new Date(Number(BigInt(ns) / 1_000_000n)).toISOString(),
        line,
        labels: stream.stream ?? {},
        metadata: { ...extra?.structuredMetadata, ...extra?.parsed },
      });
    }
  }
  return out;
}

/** Groups entries into findings, most frequent first. */
export function findings(list, max) {
  const groups = new Map();
  for (const e of list) {
    const service = field(e, "service_name") ?? "unknown";
    const event = field(e, "event") ?? null;
    const errType = field(e, "err_type", "err.type") ?? null;
    const context = field(e, "context") ?? null;
    const shape = normalize(e.line);
    const fingerprint = createHash("sha256")
      .update([service, event, errType, context, shape].join("|"))
      .digest("hex")
      .slice(0, 12);
    const group = groups.get(fingerprint);
    if (group) {
      group.count += 1;
      continue;
    }
    groups.set(fingerprint, {
      fingerprint,
      count: 1,
      service,
      event,
      errType,
      context,
      sample: {
        time: e.time,
        message: sanitize(e.line, 500),
        stack: sanitize(field(e, "err_stack", "err.stack"), 4000),
        traceId: field(e, "trace_id", "traceid") ?? null,
        version: field(e, "version", "service_version") ?? null,
      },
    });
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, max);
}

async function main() {
  const { LOKI_URL, LOKI_USER, GRAFANA_READ_TOKEN } = process.env;
  if (!LOKI_URL || !LOKI_USER || !GRAFANA_READ_TOKEN) {
    throw new Error("LOKI_URL, LOKI_USER and GRAFANA_READ_TOKEN are required");
  }
  const hours = Number(process.env.WINDOW_HOURS ?? 6);
  const end = BigInt(Date.now()) * 1_000_000n;
  const start = end - BigInt(hours * 3600) * 1_000_000_000n;
  const url = new URL("/loki/api/v1/query_range", LOKI_URL);
  url.search = new URLSearchParams({
    query: QUERY,
    start: start.toString(),
    end: end.toString(),
    limit: "2000",
    direction: "backward",
  }).toString();
  const res = await fetch(url, {
    headers: {
      authorization: `Basic ${Buffer.from(`${LOKI_USER}:${GRAFANA_READ_TOKEN}`).toString("base64")}`,
      // Structured metadata (event, err_type, trace_id…) apart from the stream labels
      "X-Loki-Response-Encoding-Flags": "categorize-labels",
    },
  });
  if (!res.ok)
    throw new Error(
      `Loki answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
    );
  const result = findings(
    entries(await res.json()),
    Number(process.env.MAX_FINDINGS ?? 3),
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
