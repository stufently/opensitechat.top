import { expect, test } from "vitest";
import { parsePortabilityTemporaryBudget } from "../../packages/contracts/src/config.js";

test.each([undefined, "1", "10737418240", "9223372036854775807"])(
  "trusted temporary budget accepts canonical positive BIGINT: %s",
  (value) => {
    expect(parsePortabilityTemporaryBudget(value)).toBe(value ?? "10737418240");
  },
);
test.each([
  "",
  "0",
  "-1",
  "+1",
  "01",
  " 1",
  "1 ",
  "1.0",
  "1e9",
  "9223372036854775808",
  "Infinity",
  "1\n",
])(
  "trusted temporary budget rejects ambiguous or overflowing values: %s",
  (value) => {
    expect(() => parsePortabilityTemporaryBudget(value)).toThrow(
      "INVALID_PORTABILITY_CONFIGURATION",
    );
  },
);
