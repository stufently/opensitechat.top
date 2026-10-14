import { expect, test } from "vitest";
import {
  resolveAdmissionIp,
  validateTrustedProxyCidrs,
} from "../apps/api/src/plugins/rate-limit.js";

test("socket authority ignores even malformed or forged XFF from an untrusted peer", () => {
  expect(resolveAdmissionIp("203.0.113.7", "not an IP", ["10.0.0.0/8"])).toBe(
    "203.0.113.7",
  );
  expect(resolveAdmissionIp("203.0.113.7", "198.51.100.1", [])).toBe(
    "203.0.113.7",
  );
});
test("trusted proxies resolve right-to-left and stop before attacker-controlled leftmost hops", () => {
  expect(
    resolveAdmissionIp("10.0.0.8", "192.0.2.200, 198.51.100.7, 10.0.0.9", [
      "10.0.0.0/8",
    ]),
  ).toBe("198.51.100.7");
  expect(resolveAdmissionIp("10.0.0.8", "198.51.100.7", ["10.0.0.0/8"])).toBe(
    "198.51.100.7",
  );
});
test.each(["::ffff:198.51.100.7", "::ffff:c633:6407"])(
  "IPv4 mapped IPv6 cannot create alternate rate identities: %s",
  (ip) => {
    expect(resolveAdmissionIp(ip, undefined, [])).toBe("198.51.100.7");
  },
);
test("equivalent IPv6 addresses share RFC5952 identity", () => {
  expect(resolveAdmissionIp("2001:0DB8:0:0:0:0:0:1", undefined, [])).toBe(
    "2001:db8::1",
  );
  expect(resolveAdmissionIp("2001:db8::1", undefined, [])).toBe("2001:db8::1");
  expect(resolveAdmissionIp("::", undefined, [])).toBe("::");
});
test.each([
  "",
  "unknown",
  "127.0.0.1:80",
  "[2001:db8::1]",
  "fe80::1%eth0",
  "192.0.2.1,,198.51.100.1",
])("trusted malformed forwarded chain fails closed: %s", (value) => {
  expect(() => resolveAdmissionIp("10.0.0.8", value, ["10.0.0.0/8"])).toThrow(
    "INVALID_CLIENT_IP",
  );
});
test("forwarded size and hop count are bounded", () => {
  expect(() =>
    resolveAdmissionIp("10.0.0.8", "1".repeat(2049), ["10.0.0.0/8"]),
  ).toThrow("INVALID_CLIENT_IP");
  expect(() =>
    resolveAdmissionIp("10.0.0.8", Array(21).fill("10.0.0.9").join(","), [
      "10.0.0.0/8",
    ]),
  ).toThrow("INVALID_CLIENT_IP");
});
test.each([
  "0.0.0.0",
  "10.0.0.0/33",
  "::/129",
  "::ffff:10.0.0.0/95",
  "10.0.0.0/-1",
  "10.0.0.0/01",
  "invalid/8",
])("invalid trusted proxy CIDR is rejected at startup: %s", (value) => {
  expect(() => validateTrustedProxyCidrs([value])).toThrow();
});
test("valid trusted proxy settings are accepted before request handling", () => {
  expect(() =>
    validateTrustedProxyCidrs([
      "10.0.0.0/8",
      "::1/128",
      "::ffff:127.0.0.1/128",
    ]),
  ).not.toThrow();
});
