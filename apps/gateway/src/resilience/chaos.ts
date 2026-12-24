/**
 * Opt-in failure injection for exercising failover from the playground.
 *
 * A request carrying `x-gateway-chaos: fail-first-target` has its first
 * eligible target fail as if the provider returned 503 before any byte.
 * The gateway only honors the header when GATEWAY_ENABLE_CHAOS=true, which
 * the local Docker Compose stack sets and production deployments should not.
 */
export const CHAOS_HEADER = "x-gateway-chaos";
export const FORCED_FAILURE_VALUE = "fail-first-target";

export function chaosEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GATEWAY_ENABLE_CHAOS === "true";
}

export function wantsForcedFailure(headerValue: string | string[] | undefined): boolean {
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  return value?.trim().toLowerCase() === FORCED_FAILURE_VALUE;
}
