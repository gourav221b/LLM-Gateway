import { test } from "node:test";
import assert from "node:assert";
import { createMetrics } from "./metrics.js";

test("counters accumulate per label set, not globally", () => {
  const m = createMetrics();
  m.incr("gateway_requests_total", { outcome: "ok" });
  m.incr("gateway_requests_total", { outcome: "ok" });
  m.incr("gateway_requests_total", { outcome: "error" });
  const out = m.render();
  assert.match(out, /gateway_requests_total\{outcome="ok"\} 2/);
  assert.match(out, /gateway_requests_total\{outcome="error"\} 1/);
});

test("label order does not create duplicate series", () => {
  const m = createMetrics();
  m.incr("gateway_cache_total", { provider: "groq", result: "hit" });
  m.incr("gateway_cache_total", { result: "hit", provider: "groq" });
  const matches = m.render().match(/^gateway_cache_total\{.*$/gm) ?? [];
  assert.equal(matches.length, 1, "same labels in a different order must collapse to one series");
  assert.match(matches[0]!, / 2$/);
});

test("histogram buckets are cumulative and carry sum and count", () => {
  const m = createMetrics();
  m.observeLatency("gateway_request_latency_seconds", 0.004);
  m.observeLatency("gateway_request_latency_seconds", 0.4);
  const out = m.render();
  // 0.004 falls in every bucket from 0.005 up; 0.4 only from 0.5 up.
  assert.match(out, /gateway_request_latency_seconds_bucket\{le="0\.005"\} 1/);
  assert.match(out, /gateway_request_latency_seconds_bucket\{le="0\.5"\} 2/);
  assert.match(out, /gateway_request_latency_seconds_bucket\{le="\+Inf"\} 2/);
  assert.match(out, /gateway_request_latency_seconds_count 2/);
});

test("each metric name emits exactly one TYPE header", () => {
  const m = createMetrics();
  m.incr("gateway_requests_total", { outcome: "ok" });
  m.incr("gateway_requests_total", { outcome: "error" });
  const headers = m.render().match(/^# TYPE gateway_requests_total /gm) ?? [];
  assert.equal(headers.length, 1);
});

test("gauges overwrite rather than accumulate", () => {
  const m = createMetrics();
  m.setGauge("gateway_circuit_open", 1, { provider: "groq" });
  m.setGauge("gateway_circuit_open", 0, { provider: "groq" });
  assert.match(m.render(), /gateway_circuit_open\{provider="groq"\} 0/);
});

test("label values with quotes cannot break the exposition format", () => {
  const m = createMetrics();
  m.incr("gateway_requests_total", { outcome: 'a"b\nc' });
  const out = m.render();
  assert.ok(!out.includes('a"b'), "quote must be escaped out of the label value");
  for (const line of out.trim().split("\n")) {
    assert.ok(line.startsWith("#") || /^\S+ -?[\d.e+]+$/.test(line), `malformed line: ${line}`);
  }
});
