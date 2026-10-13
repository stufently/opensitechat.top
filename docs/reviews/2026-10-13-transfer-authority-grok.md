# Task 14B remote authority review (limited)

Verdict: **no blockers** in this limited scope (remote TLS client, record stream, enrollment, source read-credential grant). This is not full-project approval.

## Scope checked

- `SafeTransferHttps` / `normalizeTransferOrigin` (SSRF, pin, TLS, body caps, credential placement)
- `RemoteProjectMigrationAuthority` and `RemoteSourceBinding` (proof, current, NDJSON)
- `RemoteTransferEnrollmentService` plus `transfer_enrollment_store|read|remove`
- `ProjectTransferReadAuthority` issue/revoke/proof/current/records/attest plus `transfer_credential_issue|resolve|revoke`
- `FreshTransferOwnerSessions` and `registerTransferReadAuthority`

Not re-litigated, per the approved v1 contract: fresh-MFA source-owner manual attestation is not a cryptographic target proof; no new target readback or challenge; local finalization’s real-45 activation receipt, pre-capture source write gate, and mirrored gate journal are outside this bundle.

## Why the in-scope controls hold

- **SSRF / pin.** `normalizeTransferOrigin` allows only `https` origins with no userinfo, path, query, hash, backslash, or controls. IP literals must pass `isPublicKnowledgeAddress`. Every request resolves through `defaultResolve` (or the injected resolver), `validateAnswers` rejects empty, oversized, zone-id, family-mismatched, or non-public answers, and `pinnedLookup` forces that address. `servername` stays the URL host, `rejectUnauthorized` is true, `agent: false`. Status must be 200 (proof/records) or 204 (current); 3xx is rejected and the stock client does not follow redirects. The bearer is a header, not part of the URL.
- **Credential shape and TTL.** Source issue uses `randomUUID` + `randomBytes(32)` base64url (43 chars), stores HMAC-SHA256 under `opensitechat.transfer.read.v1`, and sets a 24h `expires_at`. Resolve requires hash match, unexpired row, active workspace, ready gate, and provenance. App checks the stamp again. Revoke and rotation delete by gate. Target enrollment stores `sealIdentitySecret` ciphertext with AAD `workspaceId:id`, never the bearer, and `enroll` returns `{id, proof}` only.
- **Scope.** Issue/resolve/proof bind workspace, gate, artifact, object, hash, and target. Proof must match origin, ledger, and `requiredFrom`. Submitted through may be behind the live head, not ahead, and not a same-cursor digest swap. Record lines must match source workspace, origin, and ledger, with a strictly increasing cursor not past `through`. Enrollment rejects same-workspace source/target and, on renewal, refuses URL or proof changes (`assertCompatible` plus SQL equality of config minus ciphertext). Importing/transferred workspaces cannot take a new enrollment or a new source credential; renewal is the existing row plus fresh owner MFA (`lifecycle IN ('active','importing')`).
- **Stream integrity (transport, not ledger-chain).** Caps: 16 KiB request, 64 KiB metadata, 1 MiB line, 10 GiB records, safe-integer count. Identity encoding only. Client hashes the same record lines the route hashes and requires `proof` then `end`. Truncation, extra lines, or a hash mismatch fail closed. Abort destroys the socket.
- **Authz surface of these routes.** Proof/current/records use the bearer only; errors are `{code}` with `no-store`. Ordinary session auth is not opened here. `authorityFor` is an internal decrypt-and-bind, with no public route in this bundle.

## Not blockers

- `transfer_enrollment_remove` returns success when the id is absent, and `42501` when the id exists in another workspace. That is a cross-tenant existence bit. Ids are random UUIDs, and no other row is returned or deleted.
- `assertFinalizeIntent` rejects `replay_through.cursor` greater than the attested cut, then `verifyHead` runs on the intent’s cursor and digest. A strictly earlier cursor is not rejected in TypeScript. Whether the SQL echo can differ is not in this bundle; the shown path still verifies and scans whatever intent it appends.
- Remote import does not recompute ledger digests from NDJSON. A peer who already owns the enrolled origin can lie. That is the approved non-cryptographic remote trust model, not a missed pin or grant check.

## Limits

- `isPublicKnowledgeAddress`, `sealIdentitySecret` / `openIdentitySecret`, `LocalProjectMigrationAuthority`, `transfer_artifact_proof`, `transfer_finalize_context`, and tenant RLS were not in the bundle. This review does not claim they are correct; it also does not treat them as missing.
- No runtime, profiles, secrets, live DNS, or fixture CA were exercised. The approved explicit-fixture-CA connector is not production DNS acceptance and was not re-reviewed as a deploy pin.
- No public app or coordinator wiring (14C), SaaS quota, ZIP bytes, or real-45 activation receipt was in this source.
- HMAC key entropy is only “non-empty” at construction. The 32-byte bearer secret is generated in `issue`.
- A caller-supplied `TransferHttpsOptions.request` or `https` can skip the pin. Production constructors shown use the default client.
