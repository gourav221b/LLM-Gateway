-- KEYS[1] = rate limit hash key, e.g. "rl:{virtualKeyId}:<window>"
-- KEYS[2] = budget hash key, e.g. "budget:{teamId}:202601"
-- ARGV[1] = estimated tokens that were reserved (0 if no hold was taken,
--           e.g. the fail-open path -- see below)
-- ARGV[2] = actual tokens used (0 for a full refund on pre-stream failure)
-- ARGV[3] = estimated cost micros that were reserved (0 if no hold was taken)
-- ARGV[4] = actual cost micros used (0 for a full refund on pre-stream failure)
-- ARGV[5] = rate limit window TTL seconds, used only if KEYS[1] must be
--           created here (no hold was ever taken on it)
-- ARGV[6] = budget window TTL seconds, used only if KEYS[2] must be
--           created here
--
-- Returns: 1 if at least one key was reconciled or created, 0 if both
-- already expired with a real reservation outstanding (true no-op).
--
-- Two cases per key:
--   estimated > 0 (a hold was taken): only adjust an EXISTING key, by
--     (actual - estimated), clamped at 0. If the key already expired
--     (window rolled over before reconcile ran), this is a no-op -- the
--     reservation is gone and there is nothing to true up.
--   estimated == 0 (no hold was taken, e.g. fail-open admission):
--     unconditionally HINCRBY the actual amount, creating the key with
--     the right TTL if it does not exist yet. Skipping this would let
--     fail-open traffic go completely unrecorded rather than merely
--     mis-adjusted.

local rlKey = KEYS[1]
local budgetKey = KEYS[2]
local estimatedTokens = tonumber(ARGV[1])
local actualTokens = tonumber(ARGV[2])
local estimatedCostMicros = tonumber(ARGV[3])
local actualCostMicros = tonumber(ARGV[4])
local windowSeconds = tonumber(ARGV[5])
local budgetWindowSeconds = tonumber(ARGV[6])

local reconciled = 0

if estimatedTokens == 0 then
  if actualTokens ~= 0 then
    local rlExisted = redis.call("EXISTS", rlKey)
    redis.call("HINCRBY", rlKey, "tok", actualTokens)
    if rlExisted == 0 then
      redis.call("EXPIRE", rlKey, windowSeconds)
    end
    reconciled = 1
  end
elseif redis.call("EXISTS", rlKey) == 1 then
  local tokenDelta = actualTokens - estimatedTokens
  local currentTokens = tonumber(redis.call("HGET", rlKey, "tok")) or 0
  local updatedTokens = currentTokens + tokenDelta
  if updatedTokens < 0 then
    updatedTokens = 0
  end
  redis.call("HSET", rlKey, "tok", updatedTokens)
  reconciled = 1
end

if estimatedCostMicros == 0 then
  if actualCostMicros ~= 0 then
    local budgetExisted = redis.call("EXISTS", budgetKey)
    redis.call("HINCRBY", budgetKey, "cost", actualCostMicros)
    if budgetExisted == 0 then
      redis.call("EXPIRE", budgetKey, budgetWindowSeconds)
    end
    reconciled = 1
  end
elseif redis.call("EXISTS", budgetKey) == 1 then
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
