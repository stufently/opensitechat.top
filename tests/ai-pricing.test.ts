import { expect, test } from "vitest";
import {
  actualCost,
  estimateCost,
  validatePriceSnapshot,
  type PriceSnapshot,
} from "../packages/domain/src/ai/pricing.js";
const price: PriceSnapshot = {
  provider: "synthetic",
  model: "bounded",
  version: "v1",
  currency: "USD",
  input_micros_per_million: "1000001",
  output_micros_per_million: "2000001",
  reasoning_micros_per_million: "3000001",
  max_input_tokens: 10,
  max_output_tokens: 20,
  max_reasoning_tokens: 30,
  max_attempts: 2,
  usage_lookup: false,
};
test("integer ceil includes reasoning and retries; actual totals are not multiplied twice", () => {
  expect(
    estimateCost({
      price,
      input_tokens: 1,
      output_tokens: 1,
      reasoning_tokens: 1,
      attempts: 2,
    }),
  ).toBe("18");
  expect(
    actualCost(price, {
      input_tokens: 2,
      output_tokens: 2,
      reasoning_tokens: 2,
      attempts: 2,
    }),
  ).toBe("15");
});
test.each(["-1", "01", "1.2", "1e3", "9223372036854775808", 1, NaN])(
  "invalid rate %s rejects rather than floating conversion",
  (rate) => {
    expect(() =>
      validatePriceSnapshot({ ...price, input_micros_per_million: rate }),
    ).toThrow("INVALID_PRICE");
  },
);
test("unknown reasoning bounds and unbounded attempts fail closed", () => {
  expect(() =>
    validatePriceSnapshot({ ...price, max_reasoning_tokens: undefined }),
  ).toThrow("INVALID_PRICE");
  expect(() =>
    estimateCost({
      price,
      input_tokens: 11,
      output_tokens: 0,
      reasoning_tokens: 0,
      attempts: 1,
    }),
  ).toThrow("INVALID_USAGE");
  expect(() =>
    actualCost(price, {
      input_tokens: 1,
      output_tokens: 1,
      reasoning_tokens: 1,
      attempts: 3,
    }),
  ).toThrow("INVALID_USAGE");
});
test("overflow and malformed actual usage reject", () => {
  expect(() =>
    estimateCost({
      price: {
        ...price,
        input_micros_per_million: "9223372036854775807",
        max_input_tokens: 1000000,
      },
      input_tokens: 1000000,
      output_tokens: 0,
      reasoning_tokens: 0,
      attempts: 2,
    }),
  ).toThrow("USAGE_OVERFLOW");
  expect(() =>
    actualCost(price, {
      input_tokens: 0,
      output_tokens: 0,
      reasoning_tokens: 0,
      attempts: 1,
      external_usage_id: "x".repeat(257),
    }),
  ).toThrow("INVALID_USAGE");
});
