# Transfer journal enrollment

Run this once, as the same OS user/UID that will own the API and worker journal mounts, before either service is allowed to serve source transfers. The process does not create this ledger on startup. A missing or mismatched history fails closed.

Create two directories, mode `0700`, on separately persistent storage. They are not the same directory, not a parent and child, and not a symlink to each other. Keep them off the files pool, the spool, and the privacy journal. Publish each path only through its own container mount. Do not mount the host root or a parent that contains unrelated state.

Choose `OSC_ENROLL_ORIGIN_ID` equal to the trusted `PRIVACY_ORIGIN_ID`. Choose `OSC_ENROLL_REQUIRED_FROM` so the ledger coverage is at or before the history this deployment must retain. The enrollment call is an explicit operator action. It refuses to replace a ledger that is already present. If a pair was lost, restore that authoritative independent pair. Do not enroll a new ledger to skip the gap.

Set the trusted origin and required coverage instant first. Then run:

```sh
OSC_OPERATOR_COMMAND=enroll-transfer \
OSC_ENROLL_JOURNAL_DIRECTORY=/var/lib/osc/transfer-journal \
OSC_ENROLL_JOURNAL_MIRROR=/var/lib/osc/transfer-journal-mirror \
OSC_ENROLL_ORIGIN_ID="$PRIVACY_ORIGIN_ID" \
OSC_ENROLL_REQUIRED_FROM="$TRANSFER_REQUIRED_FROM" \
node dist/privacy-operations.mjs enroll-transfer
```

From a source checkout the same command is `node --import tsx apps/api/src/cli/privacy-operations.ts enroll-transfer`.

The command prints one JSON object: `ok`, `operation` (`enroll-transfer`), `ledger_id`, `origin_id`, `required_from`, `cursor`, and `digest`. Those fields are not secrets. Copy them, and the two directory paths you passed, into both the API and the worker environment:

- `TRANSFER_JOURNAL_PATH` — the directory
- `TRANSFER_JOURNAL_MIRROR_PATH` — the mirror directory
- `TRANSFER_ORIGIN_ID` — `origin_id`
- `TRANSFER_LEDGER_ID` — `ledger_id`
- `TRANSFER_REQUIRED_FROM` — `required_from`

The configured paths must be the same paths the runtime containers mount. Leave credential settings unchanged. Do not print secrets, and do not treat a ZIP, a support bundle, or any user-supplied path as proof of this history.

Verify these mounts in your deployment and recovery rehearsal before enabling traffic. This command does not perform that rehearsal.
