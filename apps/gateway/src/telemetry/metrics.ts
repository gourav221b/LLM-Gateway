/**
 * Minimal Prometheus text-exposition registry.
 *
 * Hand-rolled rather than pulling in prom-client: the gateway needs a
 * handful of counters, one gauge and one histogram, and the text format is
 * a dozen lines to emit. Labels are joined into a single series key, so
 * cardinality is whatever the callers pass -- keep it to bounded values
 * (provider, model, outcome), never a team or key id.
 */

type Labels = Record<string, string | number>;

function seriesKey(name: string, labels: Labels): string {
  const parts = Object.keys(labels)
    .sort()
    .map((k) => `${k}="${String(labels[k]).replace(/["\\\n]/g, "_")}"`);
  return parts.length > 0 ? `${name}{${parts.join(",")}}` : name;
}

/** Seconds. Chosen for a proxy: single-digit ms overhead up to slow upstreams. */
const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export interface Metrics {
  incr(name: string, labels?: Labels, by?: number): void;
  setGauge(name: string, value: number, labels?: Labels): void;
  observeLatency(name: string, seconds: number, labels?: Labels): void;
  render(): string;
}

const HELP: Record<string, string> = {
  gateway_requests_total: "Chat completion requests by outcome.",
  gateway_cache_total: "Cache lookups by result (hit, miss, bypass, semantic_hit).",
  gateway_failovers_total: "Times a target failed pre-byte and the next in the chain was tried.",
  gateway_quota_denials_total: "Requests rejected by the quota reserve script, by reason.",
  gateway_coalesced_total: "Requests served by joining an in-flight identical request.",
  gateway_tokens_total: "Tokens settled against real provider usage, by direction.",
  gateway_cost_micros_total: "Settled cost in USD micros.",
  gateway_upstream_latency_seconds: "Upstream provider latency.",
  gateway_request_latency_seconds: "End-to-end gateway handler latency.",
  gateway_circuit_open: "1 when a provider/model circuit is open, 0 otherwise.",
  gateway_usage_flush_failures_total: "Usage rollup flushes that failed to reach Postgres.",
  gateway_usage_buffer_dropped_total: "Usage rows dropped because the in-memory buffer was full.",
};

const TYPES: Record<string, "counter" | "gauge" | "histogram"> = {
  gateway_upstream_latency_seconds: "histogram",
  gateway_request_latency_seconds: "histogram",
  gateway_circuit_open: "gauge",
};

export function createMetrics(): Metrics {
  const counters = new Map<string, number>();
  const gauges = new Map<string, number>();
  const histograms = new Map<string, { counts: number[]; sum: number; count: number; labels: Labels; name: string }>();
  const names = new Map<string, string>();

  function remember(key: string, name: string): void {
    names.set(key, name);
  }

  return {
    incr(name, labels = {}, by = 1) {
      const key = seriesKey(name, labels);
      counters.set(key, (counters.get(key) ?? 0) + by);
      remember(key, name);
    },

    setGauge(name, value, labels = {}) {
      const key = seriesKey(name, labels);
      gauges.set(key, value);
      remember(key, name);
    },

    observeLatency(name, seconds, labels = {}) {
      const key = seriesKey(name, labels);
      let h = histograms.get(key);
      if (!h) {
        h = { counts: new Array(LATENCY_BUCKETS.length).fill(0), sum: 0, count: 0, labels, name };
        histograms.set(key, h);
      }
      h.sum += seconds;
      h.count += 1;
      for (let i = 0; i < LATENCY_BUCKETS.length; i += 1) {
        if (seconds <= LATENCY_BUCKETS[i]!) h.counts[i] = (h.counts[i] ?? 0) + 1;
      }
    },

    render() {
      const lines: string[] = [];
      const emitted = new Set<string>();

      const header = (name: string): void => {
        if (emitted.has(name)) return;
        emitted.add(name);
        if (HELP[name]) lines.push(`# HELP ${name} ${HELP[name]}`);
        lines.push(`# TYPE ${name} ${TYPES[name] ?? "counter"}`);
      };

      for (const [key, value] of counters) {
        header(names.get(key) ?? key);
        lines.push(`${key} ${value}`);
      }
      for (const [key, value] of gauges) {
        header(names.get(key) ?? key);
        lines.push(`${key} ${value}`);
      }
      for (const h of histograms.values()) {
        header(h.name);
        const base = Object.entries(h.labels)
          .map(([k, v]) => `${k}="${v}"`)
          .join(",");
        const withLe = (le: string): string => (base ? `${base},le="${le}"` : `le="${le}"`);
        for (let i = 0; i < LATENCY_BUCKETS.length; i += 1) {
          lines.push(`${h.name}_bucket{${withLe(String(LATENCY_BUCKETS[i]))}} ${h.counts[i]}`);
        }
        lines.push(`${h.name}_bucket{${withLe("+Inf")}} ${h.count}`);
        lines.push(`${h.name}_sum${base ? `{${base}}` : ""} ${h.sum}`);
        lines.push(`${h.name}_count${base ? `{${base}}` : ""} ${h.count}`);
      }

      return `${lines.join("\n")}\n`;
    },
  };
}
