import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { DomainError } from "../../../contracts/src/common.js";
export type IdentityAssertion = {
  site_key: string;
  external_user_id: string;
  exp: number;
  nonce: string;
  signature: string;
};
/** Stable key order and UTF-8 JSON are the website server's signing contract. */
export function canonicalAssertion(
  a: Omit<IdentityAssertion, "signature">,
): string {
  return JSON.stringify({
    site_key: a.site_key,
    external_user_id: a.external_user_id,
    exp: a.exp,
    nonce: a.nonce,
  });
}
export function validateAssertion(
  a: IdentityAssertion,
  siteKey: string,
  secret: string,
  now = Math.floor(Date.now() / 1000),
) {
  if (
    !a ||
    typeof a.site_key !== "string" ||
    a.site_key !== siteKey ||
    typeof a.external_user_id !== "string" ||
    !a.external_user_id.trim() ||
    a.external_user_id.length > 256 ||
    typeof a.nonce !== "string" ||
    a.nonce.length < 16 ||
    a.nonce.length > 256 ||
    !Number.isSafeInteger(a.exp) ||
    a.exp < now - 30 ||
    a.exp > now + 300 ||
    typeof a.signature !== "string" ||
    !/^[0-9a-f]{64}$/i.test(a.signature)
  )
    throw new DomainError(401, "INVALID_ASSERTION");
  const expected = createHmac("sha256", secret)
    .update(canonicalAssertion(a))
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(a.signature, "hex")))
    throw new DomainError(401, "INVALID_ASSERTION");
}
export function sealIdentitySecret(
  secret: string,
  masterKey: string,
  context: string,
) {
  const iv = randomBytes(12),
    cipher = createCipheriv(
      "aes-256-gcm",
      createHash("sha256").update(masterKey).digest(),
      iv,
    );
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([
    cipher.update(secret, "utf8"),
    cipher.final(),
  ]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
}
export function openIdentitySecret(
  value: string,
  masterKey: string,
  context: string,
) {
  const [iv, tag, ciphertext] = value.split(".");
  if (!iv || !tag || !ciphertext)
    throw new DomainError(503, "IDENTITY_UNAVAILABLE");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    createHash("sha256").update(masterKey).digest(),
    Buffer.from(iv, "base64url"),
  );
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}
