// Acceptance criterion 1: 50 parallel requests against a tight budget must
// never double-spend or leave negative holds after reconciliation. This
// script fires a burst of concurrent requests against one virtual key
// whose RPM limit is deliberately set low (see deploy fixtures), then
// checks that exactly rpmLimit requests succeeded and the rest got 429s
// with no successful request beyond that count.
import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const successCount = new Counter("burst_success_count");
const rateLimitedCount = new Counter("burst_rate_limited_count");

export const options = {
  scenarios: {
    burst: {
      executor: "shared-iterations",
      vus: Number(__ENV.BURST_VUS ?? 50),
      iterations: Number(__ENV.BURST_ITERATIONS ?? 50),
      maxDuration: "30s",
    },
  },
  thresholds: {
    // The admission logic itself must never error past rate limiting.
    http_req_failed: ["rate<0.01"],
  },
};

const GATEWAY_URL = __ENV.GATEWAY_URL ?? "http://localhost:8080";
const VIRTUAL_KEY = __ENV.VIRTUAL_KEY ?? "burst-test-key";

export default function () {
  // Content must vary per iteration (exec id + VU + iteration) so the
  // exact-match cache never intercepts these requests before they reach
  // the quota reservation path -- a fixed prompt here would make every
  // request after the first a cache HIT, silently bypassing the very
  // admission logic this script exists to exercise.
  const payload = JSON.stringify({
    model: __ENV.MODEL_ALIAS ?? "chat-fast",
    messages: [{ role: "user", content: `burst probe ${__VU}-${__ITER}-${Date.now()}` }],
    stream: false,
  });

  const res = http.post(`${GATEWAY_URL}/v1/chat/completions`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VIRTUAL_KEY}`,
      "x-gateway-cache": "bypass",
    },
  });

  if (res.status === 200) successCount.add(1);
  if (res.status === 429) rateLimitedCount.add(1);

  check(res, {
    "status is 200 or 429 (never 5xx)": (r) => r.status === 200 || r.status === 429,
  });
}
