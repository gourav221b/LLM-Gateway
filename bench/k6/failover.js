// Acceptance criterion 2: a target returning 429/503 before byte 1 must
// fail over to the next target in the alias chain; this requires an alias
// seeded with at least two targets, one pointed at apps/mock-llm with
// x-mock-inject-status forcing an error on the primary. Since the gateway
// never forwards arbitrary client headers upstream (see
// apps/gateway/src/adapters/*), the injection must be configured on the
// mock-llm side ahead of time (e.g. a dedicated "always-fails" alias
// target) rather than via a request header from this script.
import http from "k6/http";
import { check } from "k6";

export const options = {
  scenarios: {
    failover_probe: {
      executor: "constant-vus",
      vus: Number(__ENV.VUS ?? 5),
      duration: __ENV.DURATION ?? "20s",
    },
  },
  thresholds: {
    // Every request should still resolve successfully via the secondary
    // target even though the primary is deliberately broken.
    http_req_failed: ["rate<0.02"],
  },
};

const GATEWAY_URL = __ENV.GATEWAY_URL ?? "http://localhost:8080";
const VIRTUAL_KEY = __ENV.VIRTUAL_KEY ?? "failover-test-key";
const MODEL_ALIAS = __ENV.MODEL_ALIAS ?? "chat-failover-test";

export default function () {
  const payload = JSON.stringify({
    model: MODEL_ALIAS,
    messages: [{ role: "user", content: "failover probe" }],
    stream: false,
  });

  const res = http.post(`${GATEWAY_URL}/v1/chat/completions`, payload, {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${VIRTUAL_KEY}` },
  });

  check(res, {
    "status is 200 (failed over to secondary)": (r) => r.status === 200,
  });
}
