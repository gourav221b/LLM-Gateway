-- KEYS[1] = rate limit hash key, e.g. "rl:{virtualKeyId}"
-- KEYS[2] = budget hash key, e.g. "budget:{teamId}:202601"
-- ARGV[1] = max requests per window (RPM)
-- ARGV[2] = max tokens per window (TPM)
-- ARGV[3] = estimated tokens for this request
-- ARGV[4] = window length in seconds (RPM/TPM window, e.g. 60)
-- ARGV[5] = max budget micros (USD * 1e6, integer, avoids float drift)
-- ARGV[6] = estimated cost micros for this request
-- ARGV[7] = budget window length in seconds (e.g. month, set by caller)
--
-- Returns: { allowed (1|0), remainingRequests, remainingTokens, remainingBudgetMicros, reason }
-- reason: 0 = allowed, 1 = rpm exceeded, 2 = tpm exceeded, 3 = budget exceeded
-- On allow, atomically increments req/tok on KEYS[1] and cost on KEYS[2],
-- and sets TTL on each key only when it did not already exist.

local rlKey = KEYS[1]
local budgetKey = KEYS[2]
local maxRequests = tonumber(ARGV[1])
local maxTokens = tonumber(ARGV[2])
local estimatedTokens = tonumber(ARGV[3])
local windowSeconds = tonumber(ARGV[4])
local maxBudgetMicros = tonumber(ARGV[5])
local estimatedCostMicros = tonumber(ARGV[6])
local budgetWindowSeconds = tonumber(ARGV[7])

local rlExisted = redis.call("EXISTS", rlKey)
local rlCurrent = redis.call("HMGET", rlKey, "req", "tok")
local currentRequests = tonumber(rlCurrent[1]) or 0
local currentTokens = tonumber(rlCurrent[2]) or 0

local wouldBeRequests = currentRequests + 1
local wouldBeTokens = currentTokens + estimatedTokens

local budgetExisted = redis.call("EXISTS", budgetKey)
local currentCostMicros = tonumber(redis.call("HGET", budgetKey, "cost")) or 0
local wouldBeCostMicros = currentCostMicros + estimatedCostMicros

if wouldBeRequests > maxRequests then
  return { 0, maxRequests - currentRequests, maxTokens - currentTokens, maxBudgetMicros - currentCostMicros, 1 }
end

if wouldBeTokens > maxTokens then
  return { 0, maxRequests - currentRequests, maxTokens - currentTokens, maxBudgetMicros - currentCostMicros, 2 }
end

if wouldBeCostMicros > maxBudgetMicros then
  return { 0, maxRequests - currentRequests, maxTokens - currentTokens, maxBudgetMicros - currentCostMicros, 3 }
end

redis.call("HINCRBY", rlKey, "req", 1)
redis.call("HINCRBY", rlKey, "tok", estimatedTokens)
if rlExisted == 0 then
  redis.call("EXPIRE", rlKey, windowSeconds)
end

redis.call("HINCRBY", budgetKey, "cost", estimatedCostMicros)
if budgetExisted == 0 then
  redis.call("EXPIRE", budgetKey, budgetWindowSeconds)
end

return {
  1,
  maxRequests - wouldBeRequests,
  maxTokens - wouldBeTokens,
  maxBudgetMicros - wouldBeCostMicros,
  0,
}
