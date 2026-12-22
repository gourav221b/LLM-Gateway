-- KEYS[1] = rate limit hash key, e.g. "rl:{virtualKeyId}"
-- KEYS[2] = budget hash key, e.g. "budget:{teamId}:202601"
-- ARGV[1] = estimated tokens that were reserved
-- ARGV[2] = actual tokens used (0 for a full refund on pre-stream failure)
-- ARGV[3] = estimated cost micros that were reserved
-- ARGV[4] = actual cost micros used (0 for a full refund on pre-stream failure)
--
-- Returns: 1 if at least one key was reconciled, 0 if both had already
-- expired (no-op). Adjusts "tok" on KEYS[1] and "cost" on KEYS[2] by
-- (actual - estimated), clamped so neither goes below 0 (the window may
-- have rolled over between reserve and reconcile).

local rlKey = KEYS[1]
local budgetKey = KEYS[2]
local estimatedTokens = tonumber(ARGV[1])
local actualTokens = tonumber(ARGV[2])
local estimatedCostMicros = tonumber(ARGV[3])
local actualCostMicros = tonumber(ARGV[4])

local reconciled = 0

if redis.call("EXISTS", rlKey) == 1 then
  local tokenDelta = actualTokens - estimatedTokens
  local currentTokens = tonumber(redis.call("HGET", rlKey, "tok")) or 0
  local updatedTokens = currentTokens + tokenDelta
  if updatedTokens < 0 then
    updatedTokens = 0
  end
  redis.call("HSET", rlKey, "tok", updatedTokens)
  reconciled = 1
end

if redis.call("EXISTS", budgetKey) == 1 then
  local costDelta = actualCostMicros - estimatedCostMicros
  local currentCost = tonumber(redis.call("HGET", budgetKey, "cost")) or 0
  local updatedCost = currentCost + costDelta
  if updatedCost < 0 then
    updatedCost = 0
  end
  redis.call("HSET", budgetKey, "cost", updatedCost)
  reconciled = 1
end

return reconciled
