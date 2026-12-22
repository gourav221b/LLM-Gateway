// NFR-PERF-1: gateway overhead vs. a direct call to the same upstream
// (apps/mock-llm) must stay under 15ms p95 / 30ms p99. Run both scenarios
// in the same invocation so they share load conditions, then compare the
// two groups' http_req_duration in the summary.
import http from "k6/http";
import { check } from "k6";
import { Trend } from "k6/metrics";

const gatewayDuration = new Trend("gateway_leg_duration_ms", true);
const directDuration = new Trend("direct_leg_duration_ms", true);

export const options = {
  scenarios: {
    via_gateway: {
      executor: "constant-vus",
      exec: "viaGateway",
      vus: Number(__ENV.VUS ?? 10),
      duration: __ENV.DURATION ?? "30s",
    },
    direct_upstream: {
      executor: "constant-vus",
      exec: "directUpstream",
      vus: Number(__ENV.VUS ?? 10),
      duration: __ENV.DURATION ?? "30s",
    },
  },
};

const GATEWAY_URL = __ENV.GATEWAY_URL ?? "http://localhost:8080";
const MOCK_LLM_URL = __ENV.MOCK_LLM_URL ?? "http://localhost:9090";
const VIRTUAL_KEY = __ENV.VIRTUAL_KEY ?? "test-key";

const payload = JSON.stringify({
  model: __ENV.MODEL_ALIAS ?? "chat-fast",
  messages: [{ role: "user", content: "overhead probe" }],
  stream: false,
});

export function viaGateway() {
  const res = http.post(`${GATEWAY_URL}/v1/chat/completions`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VIRTUAL_KEY}`,
      "x-gateway-cache": "bypass",
    },
    tags: { leg: "gateway" },
  });
  check(res, { "gateway: status 200": (r) => r.status === 200 });
  gatewayDuration.add(res.timings.duration);
}

export function directUpstream() {
  const res = http.post(`${MOCK_LLM_URL}/v1/chat/completions`, payload, {
    headers: { "Content-Type": "application/json" },
    tags: { leg: "direct" },
  });
  check(res, { "direct: status 200": (r) => r.status === 200 });
  directDuration.add(res.timings.duration);
}
