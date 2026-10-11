import { DomainError } from "../../../contracts/src/common.js";
export type PriceSnapshot = {
  provider: string;
  model: string;
  version: string;
  currency: "USD";
  input_micros_per_million: string;
  output_micros_per_million: string;
  reasoning_micros_per_million: string;
  max_input_tokens: number;
  max_output_tokens: number;
  max_reasoning_tokens: number;
  max_attempts: number;
  usage_lookup: boolean;
};
export type UsageEstimate = {
  price: PriceSnapshot;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  attempts: number;
};
/** Token counts are totals across attempts; estimates describe ceilings per attempt. */
export type ActualUsage = Omit<UsageEstimate, "price"> & {
  external_usage_id?: string;
};
export const MAX_MICROS = 9223372036854775807n;
export function micros(value: unknown, code = "INVALID_MICROS"): bigint {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > MAX_MICROS
  )
    throw new DomainError(422, code);
  return BigInt(value);
}
function count(value: unknown, max: number) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= max
  );
}
export function validatePriceSnapshot(value: unknown): PriceSnapshot {
  const p = value as PriceSnapshot;
  if (
    !p ||
    typeof p !== "object" ||
    Array.isArray(p) ||
    Object.keys(p).length !== 12 ||
    ![p.provider, p.model, p.version].every(
      (x) => typeof x === "string" && /^[a-zA-Z0-9._:/-]{1,120}$/.test(x),
    ) ||
    p.currency !== "USD" ||
    typeof p.usage_lookup !== "boolean" ||
    ![p.max_input_tokens, p.max_output_tokens, p.max_reasoning_tokens].every(
      (x) => count(x, 1e9),
    ) ||
    !count(p.max_attempts, 1000) ||
    p.max_attempts < 1
  )
    throw new DomainError(422, "INVALID_PRICE");
  for (const key of [
    "input_micros_per_million",
    "output_micros_per_million",
    "reasoning_micros_per_million",
  ] as const)
    micros(p[key], "INVALID_PRICE");
  return {
    provider: p.provider,
    model: p.model,
    version: p.version,
    currency: "USD",
    input_micros_per_million: p.input_micros_per_million,
    output_micros_per_million: p.output_micros_per_million,
    reasoning_micros_per_million: p.reasoning_micros_per_million,
    max_input_tokens: p.max_input_tokens,
    max_output_tokens: p.max_output_tokens,
    max_reasoning_tokens: p.max_reasoning_tokens,
    max_attempts: p.max_attempts,
    usage_lookup: p.usage_lookup,
  };
}
function cost(price: PriceSnapshot, usage: ActualUsage, total: boolean) {
  const p = validatePriceSnapshot(price);
  if (
    !usage ||
    !count(usage.attempts, p.max_attempts) ||
    usage.attempts < 1 ||
    !count(
      usage.input_tokens,
      p.max_input_tokens * (total ? usage.attempts : 1),
    ) ||
    !count(
      usage.output_tokens,
      p.max_output_tokens * (total ? usage.attempts : 1),
    ) ||
    !count(
      usage.reasoning_tokens,
      p.max_reasoning_tokens * (total ? usage.attempts : 1),
    ) ||
    (usage.external_usage_id !== undefined &&
      (typeof usage.external_usage_id !== "string" ||
        !/^[a-zA-Z0-9._:/-]{1,256}$/.test(usage.external_usage_id)))
  )
    throw new DomainError(422, "INVALID_USAGE");
  let result = 0n;
  for (const [tokens, rate] of [
    [usage.input_tokens, p.input_micros_per_million],
    [usage.output_tokens, p.output_micros_per_million],
    [usage.reasoning_tokens, p.reasoning_micros_per_million],
  ] as const)
    result += (BigInt(tokens) * micros(rate) + 999999n) / 1000000n;
  if (!total) result *= BigInt(usage.attempts);
  if (result > MAX_MICROS) throw new DomainError(422, "USAGE_OVERFLOW");
  return result.toString();
}
export function estimateCost(estimate: UsageEstimate) {
  return cost(estimate.price, estimate, false);
}
export function actualCost(price: PriceSnapshot, usage: ActualUsage) {
  return cost(price, usage, true);
}
