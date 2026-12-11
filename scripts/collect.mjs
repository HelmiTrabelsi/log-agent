// Finds what is going wrong in production: error log lines from Grafana Cloud Loki or Google Cloud
// Logging, grouped into findings (same service, event, error type and message shape), most
// frequent first.
//
//   node scripts/collect.mjs > findings.json
//
// Env: LOG_SOURCE (loki, the default, or gcp), WINDOW_HOURS (default 6), MAX_FINDINGS (default 3),
// MAX_LINES (default 100000: error lines read, page after page, before it stops and warns).
// loki: LOKI_URL (https://logs-prod-XXX.grafana.net), LOKI_USER (the Loki instance id),
//   GRAFANA_READ_TOKEN (logs:read only), LOKI_QUERY (LogQL for the error lines).
// gcp: GCP_PROJECT, GCP_ACCESS_TOKEN (Logs Viewer), GCP_FILTER (default severity>=ERROR).
// Errors that are never a code bug (network, outage, health check: see NOISE) are counted and
// dropped, so no model runs on them.
// The log text is untrusted (it can carry user input): it is sanitized and truncated here, and
// the agent's prompt treats it as data.
import { createHash } from "node:crypto";

/** Infrastructure, not code: a service down or unreachable, a timeout, a failed health check. */
export const NOISE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|socket hang up|ConnectTimeoutError|HeadersTimeoutError|Bad Gateway|Service Unavailable|Gateway Timeout|health ?check/i;

/** True when the entry's message or error type is infrastructure noise. */
export function isNoise(entry) {
  return NOISE.test(
    `${entry.line} ${field(entry, "err_type", "err.type") ?? ""}`,
  );
}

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
        ns,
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

/**
 * Every entry in [start, end), newest first: Loki returns at most `pageSize` per query, so each
 * page ends where the previous one's oldest entry was. `fetchPage(start, end)` returns Loki JSON.
 */
export async function fetchAll(fetchPage, start, end, pageSize, maxLines) {
  const all = [];
  while (all.length < maxLines) {
    const page = entries(await fetchPage(start, end));
    all.push(...page);
    if (page.length < pageSize) return { entries: all, truncated: false };
    // shortcut: Loki's end is exclusive, so lines sharing the page's oldest nanosecond but cut off
    // by the limit are skipped; harmless for counts, revisit only if lines are logged in bursts
    // with identical timestamps.
    const oldest = page.reduce(
      (min, e) => (BigInt(e.ns) < min ? BigInt(e.ns) : min),
      end,
    );
    if (oldest <= start) return { entries: all, truncated: false };
    end = oldest;
  }
  return { entries: all, truncated: true };
}

/** Google Cloud Logging entries (entries:list) to the same flat entries as Loki's. */
export function gcpEntries(response) {
  return (response?.entries ?? []).map((e) => {
    const json = e.jsonPayload ?? {};
    const res = e.resource?.labels ?? {};
    const line =
      e.textPayload ?? json.message ?? json.msg ?? JSON.stringify(json);
    return {
      ns: String(BigInt(Date.parse(e.timestamp)) * 1_000_000n),
      time: e.timestamp,
      line,
      labels: {
        service_name:
          res.service_name ??
          res.container_name ??
          res.function_name ??
          e.resource?.type,
      },
      metadata: {
        event: json.event,
        err_type: json.err_type ?? json.err?.type ?? json.error?.type,
        err_stack:
          json.err_stack ??
          json.err?.stack ??
          json.error?.stack ??
          json.stack_trace ??
          json.stack,
        context: json.context,
        // "projects/<project>/traces/<id>": the id
        trace_id: e.trace?.split("/").pop(),
        version: json.version ?? e.labels?.version,
      },
    };
  });
}

/** Every Cloud Logging entry the filter matches, page after page. `fetchPage(token)` returns JSON. */
export async function fetchAllGcp(fetchPage, maxLines) {
  const all = [];
  let token;
  do {
    const page = await fetchPage(token);
    all.push(...gcpEntries(page));
    token = page.nextPageToken;
  } while (token && all.length < maxLines);
  return { entries: all, truncated: Boolean(token) };
}

async function readGcp(hours, maxLines) {
  const { GCP_PROJECT, GCP_ACCESS_TOKEN } = process.env;
  if (!GCP_PROJECT || !GCP_ACCESS_TOKEN) {
    throw new Error("GCP_PROJECT and GCP_ACCESS_TOKEN are required");
  }
  const since = new Date(Date.now() - hours * 3600_000).toISOString();
  const filter = `(${process.env.GCP_FILTER || "severity>=ERROR"}) AND timestamp>="${since}"`;
  let first = true;
  return fetchAllGcp(async (pageToken) => {
    // entries:list allows 60 requests a minute per project
    if (!first) await new Promise((r) => setTimeout(r, 1000));
    first = false;
    const res = await fetch("https://logging.googleapis.com/v2/entries:list", {
      method: "POST",
      headers: {
        authorization: `Bearer ${GCP_ACCESS_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        resourceNames: [`projects/${GCP_PROJECT}`],
        filter,
        orderBy: "timestamp desc",
        pageSize: 1000,
        pageToken,
      }),
    });
    if (!res.ok)
      throw new Error(
        `Cloud Logging answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
      );
    return res.json();
  }, maxLines);
}

async function readLoki(hours, maxLines) {
  const { LOKI_URL, LOKI_USER, GRAFANA_READ_TOKEN, LOKI_QUERY } = process.env;
  if (!LOKI_URL || !LOKI_USER || !GRAFANA_READ_TOKEN || !LOKI_QUERY) {
    throw new Error(
      "LOKI_URL, LOKI_USER, GRAFANA_READ_TOKEN and LOKI_QUERY are required",
    );
  }
  const end = BigInt(Date.now()) * 1_000_000n;
  const start = end - BigInt(hours * 3600) * 1_000_000_000n;
  const pageSize = 5000; // Loki's default max_entries_limit_per_query
  const fetchPage = async (from, to) => {
    const url = new URL("/loki/api/v1/query_range", LOKI_URL);
    url.search = new URLSearchParams({
      query: LOKI_QUERY,
      start: from.toString(),
      end: to.toString(),
      limit: String(pageSize),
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
    return res.json();
  };
  return fetchAll(fetchPage, start, end, pageSize, maxLines);
}

async function main() {
  const hours = Number(process.env.WINDOW_HOURS ?? 6);
  const maxLines = Number(process.env.MAX_LINES ?? 100000);
  const source = process.env.LOG_SOURCE || "loki";
  if (source !== "loki" && source !== "gcp") {
    throw new Error(`LOG_SOURCE must be loki or gcp, not ${source}`);
  }
  const all =
    source === "gcp"
      ? await readGcp(hours, maxLines)
      : await readLoki(hours, maxLines);
  console.error(`${all.entries.length} error lines in the last ${hours}h`);
  if (all.truncated) {
    console.error(
      `::warning::Stopped at MAX_LINES=${maxLines}: older errors are not counted`,
    );
  }
  const real = all.entries.filter((e) => !isNoise(e));
  console.error(
    `${all.entries.length - real.length} of them infrastructure noise, skipped`,
  );
  const result = findings(real, Number(process.env.MAX_FINDINGS ?? 3));
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
