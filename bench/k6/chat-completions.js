import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  scenarios: {
    steady_load: {
      executor: "constant-vus",
      vus: Number(__ENV.VUS ?? 20),
      duration: __ENV.DURATION ?? "30s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<2000"],
  },
};

const BASE_URL = __ENV.GATEWAY_URL ?? "http://localhost:8080";
const VIRTUAL_KEY = __ENV.VIRTUAL_KEY ?? "test-key";

export default function () {
  const payload = JSON.stringify({
    model: "mock-model",
    messages: [{ role: "user", content: "hello from k6" }],
    stream: false,
  });

  const res = http.post(`${BASE_URL}/v1/chat/completions`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${VIRTUAL_KEY}`,
    },
  });

  check(res, {
    "status is 200": (r) => r.status === 200,
  });

  sleep(1);
}
