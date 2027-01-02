# PM-J1 Offline Joint Recovery Protocol & API Contract

**Phase 1 is limited to isolated [project labs](project-wire.md).** Freeze and staging require the original lab identity. Stage verifies the new location and binds the lab marker to the new generation and canonical directory. Production roles cannot be used as targets.

**Offline PM-J1 (format version 2) joint recovery contract.** Legacy v1 (`user_version = 1`) recovery in [core-recovery.mjs](../src/core-recovery.mjs) is unchanged. Single-store J1 recovery (`core-recovery.mjs` `freeze` / `restore` / `transfer` and `new CoreStore(dir, { maintenance: true })`) remains closed (`project_recovery_requires_host`).

## Scope & Security Guarantees

1. **Trusted separate host proof**: Joint recovery requires a separate, cryptographically authenticated current host proof (`pm-j1-host-recovery-proof.v1`) and a live `HostRecoveryAdapter` outside `sourceDir`, `snapshotDir`, and `destinationDir`. Any proof bundled with or located inside `snapshotDir`, `sourceDir`, or `destinationDir` (including via symlink/junction) is rejected (`untrusted_proof_location`).
2. **Complete binding coverage**: The proof and fresh external high-water must cover the exact set of all registered bindings in `j1_scopes` (no missing or unknown bindings): `profile_id`, `workspace_id`, `controller_id`, `library_id`, `generation`, `source_id`, `scope_revision`, `epoch`, `owner` (including `off`), `base_owner`, `paused`, `restrictions` (pending/digest/revision/unresolved + full withdrawal history), `document` (presence/version/digest), `transfer` (active/last id, step, decision), and `local_stop` (`writers_stopped`, `outbox_drained`, `pending_outbox_count`).
3. **Fresh high-water + separate signed challenge exchanges + frozen/target consistency gates**:
   - Each `verify`, `stage`, and `commit` phase runs a separate signed high-water challenge/response exchange (`high-water-challenge.json` -> `high-water-response.json`) with a fresh single-use `challenge_nonce` bound to `{ phase, recovery_id, freeze_id }`; `ack` runs a separate signed publish challenge/response exchange (`publish-challenge.json` -> `publish-receipt.json`) bound to `{ phase: 'ack', recovery_id, freeze_id, claim_id }` and the target publish tuple. Nonces are recorded once in `claims.json` and cannot be replayed across phases.
   - `freezeJointRecovery` records `source_logical_digest` across all logical SQLite tables and events (excluding lifecycle meta keys `state`, `project_checkpoint`, `joint_recovery`, `joint_recovery_target`), which is re-verified on every subsequent phase (`source_state_drifted`). `stageJointRecovery` records `destination_logical_digest` and `dest_staged_event_seq` for the staged target, which is re-verified (together with the exact post-stage event chain and revoked grants/tokens) before `abort`, `commit` (initial and resume), and `ack` (`destination_state_drifted`, `invalid_staged_destination`).
4. **Anti-replay & exclusivity**: Enforces single-use claims (`proof_id`, `proof_digest`, `(library_id, old_generation)`, `(destination_dir, destination_identity)`), rejects cross-directory and concurrent reuse (binds to canonical path + OS `dev/ino` directory identity), and retires `old_generation` on publish. Blocking old whole-backup replay depends on surviving independent trusted host state (the pinned trust anchor and external claim/cutover ledger) and the retired/frozen original source; it is not guaranteed across simultaneous out-of-band rollback or replacement of all stores (original source, destination, and external host trust state) together.
5. **Fail closed on uncertainty**:
   - **Allowed**: ordinary reconciled pauses (`paused: true`, `owner: 'off'`, `pending_count: 0`, `unresolved: false`, no active transfer) and completed reconciled withdrawals (`state: 'retired'`, no `value`, matching tombstone history). Neither is ever revived.
   - **Blocked**: any in-flight or ambiguous transfer (`active_transfer_id !== null` or any `j1_transfers` row not in `['active', 'aborted']`), pending/unreconciled restrictions, unresolved withdrawal targets, unstopped writers, non-empty host outbox, live PM daemon, pending PM `jobs`, non-admissible workspace, corrupted/unbounded snapshot tail, logical state drift, or any mismatch.
6. **Two-writer prevention & crash resumability**:
   - State machine: `open` -> `freeze` (`frozen`) -> `stage` (`staged`) -> (`abort` before commit -> `open`) OR (`commit`: durably sets `source: retired` + `joint_recovery.status = 'claiming'` BEFORE external claim -> `committing` -> `dest: committed`, `source: committed`) -> `ack` (`acking` -> `dest: open`, `source: acked/retired`).
   - `abortJointRecovery` is permanently forbidden (`decision_final`, 409) as soon as `commitJointRecovery` persists `source: retired` and `joint_recovery.status = 'claiming'` prior to invoking `hostAdapter.claimRecovery`.
   - Pre-commit `abortJointRecovery` from `'staged'` requires the exact matching, unmodified staged `destinationDir` (path, `dev/ino` identity, `staging_checkpoint`, and `destination_logical_digest`); if the staged destination is missing, replaced, or modified, abort fails closed and `sourceDir` remains closed.
   - Both `commitJointRecovery` (from `'claiming'`, `'committing'`, `'committed'`, `'acking'`, `'acked'`) and `ackJointRecovery` are crash-resumable ONLY for the exact same `(recovery_id, destination_dir, destination_identity)` and pinned host issuer/proof.
7. **Credential rotation, fencing & preservation**:
   - Rotates `generation`, library `epoch`, and every binding's `epoch` in `destinationDir`.
   - Clears ALL `grants` (including external grants such as `jarvis2-personal` / `secondbrain`) and ALL `j1_scopes` tokens/rights so no grant re-opens inadvertently.
   - Preserves immutable receipts (`j1_operations`, `receipts`), history (`j1_history`), transfer history (`j1_transfers`), and tombstones (`j1_entries` retired items, `guards`, retired `records`).

---

## Module Exports (`src/project-recovery.mjs`)

### Constants

- `HOST_PROOF_SCHEMA = 'pm-j1-host-recovery-proof.v1'`
- `HOST_HIGH_WATER_SCHEMA = 'pm-j1-host-high-water.v1'`
- `HOST_TRUST_SCHEMA = 'pm-j1-host-trust.v1'`
- `HOST_HIGH_WATER_CHALLENGE_SCHEMA = 'pm-j1-host-high-water-challenge.v1'`
- `HOST_PUBLISH_CHALLENGE_SCHEMA = 'pm-j1-host-publish-challenge.v1'`
- `HOST_PUBLISH_RECEIPT_SCHEMA = 'pm-j1-host-publish-receipt.v1'`
- `JOINT_RECOVERY_VERSION = 1`

### Core Protocol Functions

#### 1. `freezeJointRecovery(sourceDir, options?)` (sync)

Atomically freezes an open format-2 PM-J1 library (`state = 'frozen'`), rotates `project-checkpoint.json`, and writes durable `meta('joint_recovery')`. Fails if daemon is live, `jobs` is non-empty, library is v1, or already frozen.

- `options`: `{ excludedWorkspaces?: string[], now?: () => number }`
- Returns `FreezeChallenge`:

```json
{
  "ok": true,
  "status": "frozen",
  "recovery_id": "<uuid>",
  "freeze_id": "<uuid>",
  "library_id": "<uuid>",
  "generation": "<uuid>",
  "source_dir": "<canonical-path>",
  "source_identity": "<dev/ino>",
  "pre_freeze_checkpoint_digest": "<64-hex>",
  "freeze_checkpoint_digest": "<64-hex>",
  "event_seq": 12,
  "event_chain": "<64-hex-or-null>",
  "binding_ids": ["<binding-id>"],
  "frozen_at": 1767340000000
}
```

#### 2. `verifyJointRecovery(params)` (async)

Read-only validation of frozen `sourceDir`, `snapshotDir`, `hostProof`, and fresh external high-water (`phase: 'verify'`). Does not create or mutate files or databases.

- `params`: `{ sourceDir, snapshotDir, hostProof, hostAdapter, proofPath?, excludedWorkspaces?, now? }`
- Returns:

```json
{
  "ok": true,
  "recovery_id": "<uuid>",
  "freeze_id": "<uuid>",
  "library_id": "<uuid>",
  "generation": "<uuid>",
  "snapshot_seq": 10,
  "frozen_seq": 12,
  "tail_events": 2,
  "proof_id": "<id>",
  "proof_digest": "<64-hex>",
  "high_water_version": 1,
  "bindings": [
    {
      "binding_id": "<id>",
      "profile_id": "<id>",
      "workspace_id": "<id>",
      "controller_id": "<id>",
      "owner": "native | host | off",
      "base_owner": "native | host",
      "paused": false,
      "scope_revision": "<rev>",
      "epoch": "<epoch>",
      "withdrawal_count": 0,
      "withdrawal_digest": "<64-hex>"
    }
  ]
}
```

#### 3. `stageJointRecovery(params)` (async)

Validates `sourceDir`, `snapshotDir`, `hostProof`, and fresh external high-water (`phase: 'stage'`), creates a **fresh isolated** `destinationDir` (must not exist, must not overlap `sourceDir`, `snapshotDir`, trust paths, or managed project roots), reconciles verified snapshot + proven post-snapshot tail without reviving pauses/withdrawals, clears all grants/tokens, rotates `generation` and binding `epoch`s, leaves `destinationDir` closed (`state = 'staged'`), and binds `sourceDir` exclusively to `destinationDir`.

- `params`: `{ sourceDir, snapshotDir, destinationDir, hostProof, hostAdapter, proofPath?, excludedWorkspaces?, now?, _testHooks? }`
- `_testHooks` (testing only): `{ afterCreateDestination?, afterStageDestination? }`
- Returns:

```json
{
  "ok": true,
  "status": "staged",
  "recovery_id": "<uuid>",
  "freeze_id": "<uuid>",
  "library_id": "<uuid>",
  "old_generation": "<uuid>",
  "new_generation": "<uuid>",
  "source_dir": "<canonical-path>",
  "destination_dir": "<canonical-path>",
  "destination_identity": "<dev/ino>",
  "proof_id": "<id>",
  "proof_digest": "<64-hex>",
  "target_checkpoint_digest": "<64-hex>",
  "rotated_epochs": { "<binding-id>": "<new-epoch>" },
  "bindings": [],
  "quarantined_non_project_records": 0
}
```

#### 4. `abortJointRecovery(params)` (sync)

Explicit pre-decision abort. Allowed only when `sourceDir` is still `state = 'frozen'` and `joint_recovery.status` is `'frozen'` or `'staged'`. Permanently rejected (`decision_final`, 409) once `commitJointRecovery` persists `source: retired` and `joint_recovery.status = 'claiming'` (before external claim) and for all subsequent statuses (`'committing'`, `'committed'`, `'acking'`, `'acked'`).

- When `joint_recovery.status === 'staged'`, `abortJointRecovery` requires the exact matching, unmodified staged `destinationDir` (verified by canonical path, `dev/ino` identity, `state === 'staged'`, `staging_checkpoint`, and `destination_logical_digest` + post-stage event chain); if an abort crashes after persisting destination `'aborted'` (before marker write or source reopen), retrying `abortJointRecovery` for the exact same frozen source and matching already-aborted destination resumes solely the abort (verifying `state === 'aborted'`, valid `aborted_at`, `destination_logical_digest`, and exactly one matching `joint_recovery_aborted` post-stage event without duplicating the event or ever allowing `commitJointRecovery`). If the staged destination is missing, replaced, or tampered with, abort fails closed (`missing_staged_destination`, `destination_mismatch`, `destination_identity_mismatch`, `invalid_staged_destination`, or `destination_state_drifted`) and `sourceDir` remains closed.
- On success, marks any staged destination `'aborted'`, re-opens `sourceDir`, logs `joint_recovery_aborted`, and rotates `project-checkpoint.json`.

- `params`: `{ sourceDir, recoveryId?, destinationDir?, now? }`
- Returns:

```json
{
  "ok": true,
  "status": "aborted",
  "recovery_id": "<uuid>",
  "library_id": "<uuid>",
  "generation": "<uuid>",
  "state": "open",
  "destination_aborted": true
}
```

#### 5. `commitJointRecovery(params)` (async)

Crash-resumable point of no return. Re-validates frozen `sourceDir` (including `source_logical_digest`), staged `destinationDir` (including `destination_logical_digest` and post-stage event chain), pinned `hostProof`/issuer, and a separate **fresh signed external high-water** exchange (`phase: 'commit'`). Before calling `hostAdapter.claimRecovery`, it durably transitions `sourceDir` to `state = 'retired'` and `joint_recovery.status = 'claiming'`, permanently blocking `abortJointRecovery` (`decision_final`) even if the process crashes or the claim reply is lost. It then acquires/verifies the **single-use claim** from `hostAdapter.claimRecovery`, transitions `sourceDir` to `'committing'`, marks `destinationDir` `'committed'` (still closed to writers), and finalizes `'committed'` on `sourceDir`. Crash-resume from `'claiming'` or `'committing'` (or idempotent replay from `'committed'`/`'acking'`/`'acked'`) is permitted only for the exact same `(recovery_id, destination_dir, destination_identity)`.

- `params`: `{ sourceDir, destinationDir, recoveryId?, hostProof, hostAdapter, proofPath?, excludedWorkspaces?, now?, _testHooks? }`
- `_testHooks` (testing only): `{ beforeClaim?, afterClaim?, afterSourceCommitStart?, afterDestinationCommitted? }`
- Returns:

```json
{
  "ok": true,
  "status": "committed",
  "idempotent": false,
  "recovery_id": "<uuid>",
  "freeze_id": "<uuid>",
  "claim_id": "<id>",
  "library_id": "<uuid>",
  "old_generation": "<uuid>",
  "new_generation": "<uuid>",
  "source_state": "retired",
  "destination_dir": "<canonical-path>",
  "destination_identity": "<dev/ino>",
  "target_checkpoint_digest": "<64-hex>",
  "rotated_epochs": { "<binding-id>": "<new-epoch>" }
}
```

#### 6. `ackJointRecovery(params)` (async)

Crash-resumable activation. Calls `hostAdapter.confirmPublish`, opens `destinationDir` (`state = 'open'`, seals `project-checkpoint.json = target_checkpoint`), verifies `destinationDir` opens cleanly, and marks `sourceDir` `'acked'` (source remains permanently `'retired'`).

- `params`: `{ sourceDir, destinationDir, recoveryId?, hostAdapter, now?, _testHooks? }`
- `_testHooks` (testing only): `{ afterConfirmPublish?, beforeWriteTargetCheckpoint?, afterOpenDestination? }`
- Returns:

```json
{
  "ok": true,
  "status": "acked",
  "idempotent": false,
  "recovery_id": "<uuid>",
  "claim_id": "<id>",
  "library_id": "<uuid>",
  "old_generation": "<uuid>",
  "new_generation": "<uuid>",
  "source_state": "retired",
  "destination_dir": "<canonical-path>",
  "destination_state": "open",
  "project_checkpoint_digest": "<64-hex>",
  "rotated_epochs": { "<binding-id>": "<new-epoch>" },
  "grants_cleared": true
}
```

#### 7. `inspectJointRecovery(params)` (sync)

Read-only status inspection of `sourceDir` (and optional `destinationDir`). Never mutates files and never exposes tokens or conversation content.

- `params`: `{ sourceDir, destinationDir? }`
- Returns `{ ok: true, source: { dir, state, library_id, generation, checkpoint_valid, recovery, bindings }, destination: null | { dir, state, library_id, generation, checkpoint_valid, recovery_target, marker } }`.

---

## JSON Shapes

### `HostRecoveryProof` (`pm-j1-host-recovery-proof.v1`)

All objects are validated strictly (no unknown fields, no duplicate keys, safe integers only, well-formed UTF-8 strings). `payload_digest` is the RFC 8785 SHA-256 `fingerprint(...)` of the proof object excluding `payload_digest` and `signature`.

```json
{
  "schema": "pm-j1-host-recovery-proof.v1",
  "proof_id": "proof-001",
  "recovery_id": "<FreezeChallenge.recovery_id>",
  "freeze_id": "<FreezeChallenge.freeze_id>",
  "issued_at": 1767340000000,
  "expires_at": 1767343600000,
  "issuer": {
    "adapter_kind": "synthetic-test-host",
    "host_id": "host-1",
    "key_id": "key-1"
  },
  "library": {
    "library_id": "<uuid>",
    "generation": "<uuid>",
    "freeze_checkpoint_digest": "<64-hex>",
    "event_seq": 12,
    "event_chain": "<64-hex-or-null>"
  },
  "local_state": {
    "writers_stopped": true,
    "outbox_drained": true,
    "pending_outbox_count": 0,
    "active_writers": 0
  },
  "bindings": [
    {
      "binding_id": "<uuid>",
      "library_id": "<uuid>",
      "generation": "<uuid>",
      "source_id": "jarvis2-project",
      "profile_id": "profile-a",
      "workspace_id": "ws-a",
      "controller_id": "desktop-1",
      "scope_revision": "<rev>",
      "epoch": "<epoch>",
      "owner": "native | host | off",
      "base_owner": "native | host",
      "paused": false,
      "restrictions": {
        "pending_count": 0,
        "restriction_digest": null,
        "restriction_revision": null,
        "unresolved": false,
        "withdrawal_count": 1,
        "withdrawal_digest": "<64-hex>",
        "withdrawals": [
          {
            "ref": "<entry-ref>",
            "topic": "<topic>",
            "revision": "<entry-rev>",
            "visibility": "default | search_only",
            "withdrawn_at": 1767339000000,
            "evidence_ref": "<evidence-ref>"
          }
        ]
      },
      "document": {
        "present": true,
        "version": "doc-v2",
        "digest": "<64-hex>"
      },
      "transfer": {
        "active_transfer_id": null,
        "last_transfer_id": null,
        "last_transfer_step": null,
        "last_transfer_decision": null
      },
      "local_stop": {
        "writers_stopped": true,
        "outbox_drained": true,
        "pending_outbox_count": 0
      }
    }
  ],
  "payload_digest": "<64-hex>",
  "signature": {
    "algorithm": "ed25519",
    "key_id": "key-1",
    "value": "<base64-signature-over-payload_digest>"
  }
}
```

### `HostHighWater` (`pm-j1-host-high-water.v1`)

Returned by `hostAdapter.readHighWater(context)` (and delivered as `<trustDir>/high-water-response.json` in reply to `<trustDir>/high-water-challenge.json` for CLI/file-adapter use):

```json
{
  "schema": "pm-j1-host-high-water.v1",
  "high_water_version": 1,
  "updated_at": 1767340000000,
  "expires_at": 1767340300000,
  "checked_at": 1767340001000,
  "challenge_nonce": "<echoed-from-challenge>",
  "operation": {
    "phase": "verify | stage | commit",
    "recovery_id": "<uuid>",
    "freeze_id": "<uuid>"
  },
  "issuer": {
    "adapter_kind": "jarvis2-host",
    "host_id": "host-1",
    "key_id": "key-1"
  },
  "library": {
    "library_id": "<uuid>",
    "generation": "<uuid>",
    "checkpoint_digest": "<64-hex>"
  },
  "local_state": {
    "writers_stopped": true,
    "outbox_drained": true,
    "pending_outbox_count": 0,
    "active_writers": 0
  },
  "bindings": [ /* same per-binding shape as HostRecoveryProof.bindings */ ],
  "payload_digest": "<64-hex>",
  "signature": {
    "algorithm": "ed25519",
    "key_id": "key-1",
    "value": "<base64-signature-over-payload_digest>"
  }
}
```

- `payload_digest` and `signature` cover **every field except `payload_digest` and `signature`**, including `challenge_nonce`, `checked_at`, and `operation`. PM never fills in `challenge_nonce` or `checked_at` on behalf of the host and never accepts an old static `high-water.json`.
- For real file-backed trust (`createFileHostAdapter` / CLI), `library.checkpoint_digest` MUST be a non-null 64-hex digest matching `freeze_checkpoint_digest`, and each `verify` / `stage` / `commit` phase consumes its own single-use pending challenge (`high-water-challenge.json` -> `high-water-response.json`).
- When `base_owner === 'host'`, `document.present` MUST be `true` with non-empty `version` and 64-hex `digest`. When `base_owner === 'native'` and `document.present === false`, `version` and `digest` MUST be `null`.

### `HostPublishReceipt` (`pm-j1-host-publish-receipt.v1`)

Required by `createFileHostAdapter.confirmPublish` (delivered as `<trustDir>/publish-receipt.json` in reply to `<trustDir>/publish-challenge.json`) BEFORE `ackJointRecovery` activates `destinationDir`. PM never auto-confirms publication from its own ledger.

```json
{
  "schema": "pm-j1-host-publish-receipt.v1",
  "receipt_id": "pub-001",
  "challenge_nonce": "<echoed-from-publish-challenge>",
  "confirmed_at": 1767340001000,
  "expires_at": 1767340300000,
  "operation": {
    "phase": "ack",
    "recovery_id": "<uuid>",
    "freeze_id": "<uuid>",
    "claim_id": "<claim-id>"
  },
  "issuer": {
    "adapter_kind": "jarvis2-host",
    "host_id": "host-1",
    "key_id": "key-1"
  },
  "publish": {
    "library_id": "<uuid>",
    "old_generation": "<uuid>",
    "new_generation": "<uuid>",
    "destination_dir": "<canonical-path>",
    "destination_identity": "<dev/ino>",
    "target_checkpoint_digest": "<64-hex>",
    "rotated_epochs": { "<binding-id>": "<new-epoch>" }
  },
  "payload_digest": "<64-hex>",
  "signature": {
    "algorithm": "ed25519",
    "key_id": "key-1",
    "value": "<base64-signature-over-payload_digest>"
  }
}
```

### Pinned Trust Anchor (`<trustDir>/host-trust.json` + `<trustDir>/host-public-key.pem`)

Offline CLI and `createFileHostAdapter` require pinned trust files inside `trustDir` (regular non-symlink files; never derived from CLI flags or untrusted proof/response statements):

```json
{
  "schema": "pm-j1-host-trust.v1",
  "adapter_kind": "jarvis2-host",
  "host_id": "host-1",
  "key_id": "key-1",
  "public_key_sha256": "<64-hex-sha256-of-spki-der-public-key>"
}
```

---

## Host Adapter Contract & Helpers

### `HostRecoveryAdapter` Interface

Every caller must pass a `hostAdapter` implementing:

- `kind: string` — pinned adapter identifier; forbidden: `'snapshot'`, `'snapshot_bundled'`, `'unsigned'`, `'self'`, `'unknown'`. Never grants synthetic or bypass privileges by string value.
- `trustPaths?: string[]` — external trust paths verified to be disjoint from `sourceDir`, `snapshotDir`, and `destinationDir`.
- `verifyAttestation(proof, context)` -> `{ ok: true }` or `{ ok: false, code }` / throw.
- `prepareHighWaterChallenge?(context)` -> optional pending-challenge preparation returning the expected `challenge_nonce` (used by two-step offline file adapter).
- `readHighWater(context)` -> signed `HostHighWater` (where `context = { phase, challenge_nonce, library_id, generation, recovery_id, freeze_id, freeze_checkpoint_digest, now }`).
- `claimRecovery(claim)` -> `{ ok: true, claim_id, idempotent? }` or `{ ok: false, code }` / throw.
  - `claim` shape: `{ recovery_id, freeze_id, library_id, old_generation, new_generation, proof_id, proof_digest, source_checkpoint_digest, destination_dir, destination_identity, target_checkpoint_digest, rotated_epochs }`.
- `confirmPublish(receipt)` -> `{ ok: true, idempotent?, publish_receipt_id?, publish_receipt_digest? }` or `{ ok: false, code }` / throw.
  - `receipt` shape: `{ recovery_id, freeze_id, claim_id, library_id, old_generation, new_generation, destination_dir, destination_identity, target_checkpoint_digest, rotated_epochs, published_at }`.

### Exported Helpers (`src/project-recovery.mjs`)

- `computeWithdrawalDigest(entries)` -> `{ withdrawal_count, withdrawal_digest, withdrawals }`
- `computeProofPayloadDigest(unsignedPayload)` -> `<64-hex>` (covers all fields except `payload_digest` and `signature`)
- `computePublicKeyDigest(publicKeyPem)` -> `<64-hex>` (SHA-256 of Ed25519 SPKI DER)
- `generateSyntheticHostKeyPair(key_id?)` -> `{ key_id, publicKeyPem, privateKeyPem }`
- `signSyntheticHostProof(payload, { privateKeyPem, key_id })` -> signed `HostRecoveryProof`
- `signSyntheticHighWater(payload, { privateKeyPem, key_id })` -> signed `HostHighWater`
- `signSyntheticPublishReceipt(payload, { privateKeyPem, key_id })` -> signed `HostPublishReceipt`
- `verifySignedEnvelope(envelope, { publicKeyPem, key_id?, expectedSchema })` -> `{ ok: true }`
- `createFileHostAdapter({ trustDir, publicKeyPem?, key_id?, host_id?, kind?, now?, challengeTtlMs? })` -> `HostRecoveryAdapter` (CLI/offline verifier; requires pinned `host-public-key.pem` + `host-trust.json`, implements separate two-step single-use pending challenge handshakes `high-water-challenge.json`/`high-water-response.json` and `publish-challenge.json`/`publish-receipt.json` with challenge TTL capped to the 60s freshness window, manages `claims.json` coordinated via an OS-released `node:sqlite` `BEGIN IMMEDIATE` lock on `claims-lock.sqlite` in `trustDir`; never requires host private key and never auto-confirms). Live concurrent callers fail closed (`concurrent_recovery_conflict`), links/invalid lock paths are rejected (`untrusted_proof_location`), and process exit releases the SQLite lock automatically without lock-file deletion or expired-lock stealing.
- `createSyntheticHostAdapter({ trustDir, host_id?, keyPair?, kind?, highWater?, now? })` -> `{ adapter, keyPair, trustDir, setHighWater, getHighWater, issueProof, readClaims, signHighWater, signPublishReceipt }` (**in-process synthetic testing only**, wired via explicit in-process callbacks unreachable from CLI flags or JSON tags; never modifies a real host).

---

## CLI (`scripts/project-recovery.mjs`)

Output is UTF-8 JSON on stdout; failures print `{"error":"<code>", ...}` to stderr and exit with code 1. Never reads default home/user config and never accepts adapter-kind or synthetic CLI overrides; optional `--excluded <json-file>` supplies `excludedWorkspaces`.

For `verify`, `stage`, `commit`, and `ack`, the offline CLI runs a two-step handshake against pinned trust in `<trust-dir>`:
1. First invocation writes a fresh expiring challenge (`high-water-challenge.json` for `verify`/`stage`/`commit`, `publish-challenge.json` for `ack`; TTL capped to the 60s response freshness window) and exits non-zero with `{"error":"host_response_required","challenge_kind":"...","challenge_path":"...","response_path":"...","challenge_nonce":"...",...}`.
2. The trusted external host signs and writes the matching response (`high-water-response.json` or `publish-receipt.json`).
3. Re-running the same CLI command verifies the signed response against pinned `host-trust.json` + `host-public-key.pem`, consumes the challenge once (deleting the challenge/response files and recording the nonce in `claims.json`), and completes the phase. Expired pending challenges and stale signed responses are never silently accepted: they are rejected (`stale_high_water` / `stale_publish_receipt`), cleared, and rotated to a fresh pending challenge so valid retries are not jammed.

```text
node scripts/project-recovery.mjs freeze <source-dir> [challenge-out.json]
node scripts/project-recovery.mjs verify <source-dir> <snapshot-dir> <host-proof.json> <trust-dir>
node scripts/project-recovery.mjs stage <source-dir> <snapshot-dir> <destination-dir> <host-proof.json> <trust-dir>
node scripts/project-recovery.mjs commit <source-dir> <destination-dir> <recovery-id> <host-proof.json> <trust-dir>
node scripts/project-recovery.mjs ack <source-dir> <destination-dir> <recovery-id> <trust-dir>
node scripts/project-recovery.mjs abort <source-dir> [recovery-id]
node scripts/project-recovery.mjs status <source-dir> [destination-dir]
```

## Key Error Codes

- Trust / location / handshake: `invalid_host_adapter`, `missing_host_trust`, `invalid_host_trust`, `invalid_public_key`, `untrusted_proof_location`, `invalid_proof_signature`, `host_issuer_mismatch`, `recovery_proof_mismatch`, `expired_host_proof`, `host_response_required`, `invalid_host_challenge`, `stale_high_water`, `high_water_mismatch`, `high_water_operation_mismatch`, `missing_checkpoint_digest`, `stale_library_replay`, `invalid_high_water_nonce`, `invalid_publish_receipt`, `invalid_publish_nonce`, `stale_publish_receipt`, `publish_receipt_mismatch`, `publish_receipt_replayed`, `missing_publish_receipt`
- Binding / state validation: `incomplete_host_proof`, `unknown_binding_in_proof`, `binding_proof_mismatch`, `withdrawal_history_mismatch`, `missing_host_document_proof`, `in_flight_transfer`, `ambiguous_transfer`, `transfer_history_mismatch`, `pending_restrictions`, `unresolved_restriction`, `writers_not_stopped`, `outbox_not_drained`, `stop_daemon_first`, `pending_pm_jobs`, `workspace_not_admissible`
- Snapshot / chain / consistency: `invalid_snapshot`, `consistent_offline_copy_required`, `snapshot_ahead_of_source`, `event_chain_mismatch`, `snapshot_prefix_mismatch`, `unproven_source_mutation`, `history_tampered`, `unbounded_tail_event`, `tombstone_regression`, `receipt_tampered`, `source_state_drifted`, `destination_state_drifted`
- State machine / exclusivity: `not_a_project_library`, `target_exists`, `overlapping_paths`, `recovery_already_staged`, `missing_staged_destination`, `invalid_staged_destination`, `destination_mismatch`, `destination_identity_mismatch`, `proof_already_claimed`, `generation_already_claimed`, `destination_already_claimed`, `concurrent_recovery_conflict`, `claim_conflict`, `decision_final`, `not_committed`, `commit_incomplete`
