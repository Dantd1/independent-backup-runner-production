# Isolated production backup preparation candidate

Capacity-only operational qualification is prepared locally behind
`CAPACITY_VALIDATION_ENABLED=false`. A future reviewed deployment may scope the
existing renewal pipeline to one authenticated recovery operation for at most
20 minutes while capture, dispatch, automatic renewal and cron remain disabled.
Only metadata collectors/admission run; no capture/dispatch port is exposed by
the validation controller. It preserves scheduled attempt counters, requires the
same budget/protection/freshness checks and closes metadata gates/reservations.
Installing or opening this window needs its own explicit production scope.

Capacity criterion revision (2026-12-03, local candidate only): trusted deployment
configuration may select `CAPACITY_ADMISSION_MODE=financial-inventory-v1` with
the existing valid reviewed Supabase protection and financial policy. Native B2
inventory, the shared ledger, and current GitHub/Cloudflare controls replace the
requirement for unsupported live B2/Supabase balance APIs. The resulting v2 record
explicitly does not assert provider balances or availability. Protection retains
its original review/expiry; expiry blocks admission and claims, including expiry
during collection. Transfers still require a live funded lease; this mode grants
no manual bypass. The example defaults to `provider-panels-v1`, operational gates
remain false and no trigger is installed. Selecting the mode is not activating
capture/dispatch. Installation and operational validation require separate scope.

Updated 2026-11-27: [executable review entries and deployment artifacts](REVIEW.md)
are now present. The original preparation CLI remains restricted; the separate
commissioning/recovery CLIs require explicit scope, capacity and operation gates.
They passed synthetic/local native tests, not a production capture or activation.
The historical preparation notes below do not override the current review gates.

This package contains scope/cost gates, source/database protocol adapters,
authenticated HTTP/B2 clients and encrypted archive write/restore functions.
The HTTP/B2 clients were tested only against localhost fixtures with synthetic
keys, including persistent ciphertext and a new recovery process. It does **not**
contain a deployed export endpoint, credential installer or activated schedule.
Commissioning/recovery commands exist only behind the gates in REVIEW.md. It must not
be represented as an operational production backup implementation.

`sources.mjs` implements a read-only Storage/R2/KV protocol adapter with an
explicitly injected transport. It checks exporter identity, resource and expiry,
budgets metadata and object reads, rejects redirects/errors/duplicates/unsafe
paths, verifies sizes/etags, recatalogs and rereads KV values to detect drift.
It discards plaintext after verification and does not persist a backup or certify
an atomic snapshot. Tests supply synthetic Response objects: no HTTP requests.
`database.mjs` now implements snapshot transaction orchestration and a strict
privilege audit for an injected SQL connection/dump transport. `integrated.mjs`
joins that adapter to Storage/R2/KV reads and a verified encrypted memory archive.
Tests use a synthetic SQL driver, dump and object transport. Plaintext is cleared
after consumption; failures prevent simulated commit. This is not native database
or real B2 persistence validation. `http.mjs`, `b2.mjs` and `archive.mjs` add the
authenticated, bounded transport and archive persistence protocol.
`exporters.mjs` adds portable HMAC handlers and SQL/Storage/R2/KV source adapters;
`native.mjs` supplies the pinned-major PostgreSQL client executor, verified TLS
configuration, audited snapshot dump, bounded process lifetime and role metadata.
`capture.mjs` joins these components with measured-budget gates and encrypted
persistence. Prepared handlers and runtime are tested locally, not installed.
Restricted live credentials/destination, remote TLS/provider proof and real
escrow recovery remain missing. Metadata for
the Storage exporter must additionally include its private project marker;
the existing staging exporter is deliberately not compatible or modified.

The existing staging package is unchanged. Do not replace its project reference
or weaken its guards to capture production. This candidate keeps trusted
production/staging anchors separate and rejects crossed sources, destination
prefix/bucket, issuer references, dispatch repository and recipient reference.
It rejects application writes and unapproved native PUBLIC capabilities.

`batches.mjs` and `incremental.mjs` add bounded, deterministic binary packs and
self-contained snapshot manifests with pinned B2 file versions. Unchanged
Storage/R2 packs use metadata probes and retention verification/extension;
KV values are read and rechecked, and the database receives a fresh snapshot.
The unattended writer requires only the public age recipient and an explicit
immutable key-version identifier, not the private recovery identity or an
additional index credential. Catalog/data hashes identify packs; no credential
fingerprints are written. Old archive formats remain supported separately.

The default batch layout is now `separated-mutable-v1`: Storage/R2 retain their
deterministic file partitions; KV, configuration and database records each have
their own family, still split by the existing byte/header limits. A KV or
configuration edit cannot invalidate a file pack. New manifests label the layout,
and the writer/restorer verify that no pack mixes families. The pack wire format,
catalog digest and file-only identities are unchanged; unlabelled legacy mixed
snapshots remain readable. Old mixed packs may need one bounded rebuild when
switching the planner: do not delete them while an older snapshot references them.
This is a local candidate change, not an update of the active staging runner.
Configuration records supplied to the planner are covered; production collection,
deployment wiring and source permissions remain separate pending work.

`recovery-cache.mjs` adds local, resumable recovery preparation. It persists
validated ciphertext only, plus nonsecret scope/usage controls. Immutable file
versions can be reused when switching to a newer committed manifest; the whole
new database is downloaded, never assembled from partial dumps. A fresh zero-cost
window is required before network reads; charges are reserved in the cache's
daily ledger before I/O, including a control allowance, without refunding failed
requests. This ledger serializes this cache only, not the shared B2 account or
other executors. Provider caps, fresh account/monthly allowances and a bounded
read-only transport remain prerequisites; calendar rollover is not authorization.

Preparation calls the existing archive verifier with a no-op consumer. It pauses
without application restoration when the daily window cannot fit the next pack.
Final recovery accepts only the offline cache, verifies the entire selected
snapshot before invoking the consumer, and checks database age at most 24h before
and after consumption. No cache miss falls back to B2. The consumer must still
target a separately guarded isolated environment; this API does not certify a
native application/service restore or RPO/RTO. No Windows password entry,
scheduler or operational recovery kit is installed here; executable review
commands are described in REVIEW.md.

Isolated staging APIs are separate from `productionContract`: `staging-target.mjs`,
`staging-sources.mjs` and `staging-integrated.mjs`, plus explicit staging factories
for the native client, B2 and batch archive. They allow only the fixed staging
resources and a unique `staging/candidate-integrated-v1/<uuid>/` destination.
No health marker or schedule is written. The integrated rehearsal captures a
bounded complete database and an explicitly representative Storage/R2/KV sample;
it never certifies full file coverage. Existing staging readers can be reused
without changing their issuer scopes; writes stay within the new run prefix.
Production entry points retain their original independent checks.

The current package contains non-secret staging isolation identifiers. It does
not include operational secret values or data and has not been authorized for
public publication. Local protected input/runner scripts remain outside it.

Byte/storage/Class B/C forecasts are checked before payload uploads. A forecast
that cannot fit the current free window fails closed. Runtime B2 counters also
stop at the configured per-class plan. Shared account usage must still be freshly
observed and coordinated before any real run. Reused packs are not fully
downloaded/decrypted every capture; their full checksums and content are verified
during restore. Never equate metadata reuse with a new full physical readback.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run simulate
node run.mjs preflight path/to/private-preparation-config.json
```

The default fixture has generic synthetic IDs. No secret value is required or
accepted as configuration. Simulated keys live only in process memory. CLI logs
contain status/codes and aggregates, never configuration or object contents. The
simulated database/Storage/R2/KV/configuration records are encrypted and read
back before committing a synthetic success marker. Missing retention, source
drift or corrupted ciphertext must prevent success.

Preflight requires current (30-minute) B2/Supabase/Cloudflare allowance
observations, measured planned bytes and retention growth, an isolated public
standard Ubuntu runner without Actions artifacts/cache, zero-spend B2 caps,
included egress and sufficient download allowance. Unknown or stale evidence
blocks preparation approval; even a successful preflight does not enable live
capture.

`workflow.example.yml` is a manual self-test-only template, not installed. A
dedicated repository prevents the staging dispatch token from accessing a
production workflow. Public publication requires separate approval. Include only
the generic files in this directory; exclude live configuration, inventories,
credentials, backups and reports. Standard public Actions compute is free;
private or larger runners and artifact/cache storage require separate checks.

Before future live readiness: implement/review isolated provider connectors and
deployment wiring; validate the prepared exporters/executor and HTTP/B2 modules against an authorized remote
destination; verify quotas and actual retention volume; authorize and issue only
necessary scoped access; prove escrow recovery; perform one authorized capture
and isolated restore; verify the independent monitor. Real production operations
require separate release authorization. Do not reuse staging dispatch or data
credentials. Do not copy this preparation package into the recovery kit as if it
had passed a real production recovery. RTO certification remains deferred.

## Entrada do cache para staging

`openStagingRecoveryCache`, `prepareStagingBatchRecoveryCache` e
`restoreCachedStagingBatchSnapshot` usam a allowlist fixa de staging e o mesmo
controle de cache/janela/idade. Nao substituem a rotina operacional. Estado e
limites em `docs/backup-runner/staging-cache-integration-2026-11-26.md` no repo.

## Exporter versions — local review candidate

`exporter-version-transport.mjs` and `exporter-version-api.mjs` prepare an
explicit version from the deployed exporter, even when the latest version is
different after rollback. The beta Workers Versions API accepts an explicit
`inherit.version_id`; legacy script upload endpoints do not. Upload uses
`deploy=false`, followed by code/config readback and a separate deployment.
No fallback to `latest`, settings PATCH, automatic retries or credential
discovery is provided. Only the two dedicated backup exporters are allowed.

The protected caller must supply an authenticated, metered fetcher, a live
shared financial lease and an independently reviewed module manifest. Each
API instance is bound to one Worker and limited to 32 provider calls, 4MiB
sent and 12MiB received, including restore. No reserve, provider request or
activation occurs by importing these modules. Cleanup may restore only the
owned deployed version or confirm an already restored baseline; concurrent
deployments are never overwritten. Newly uploaded inactive versions remain
as history. These adapters are not yet wired into the recurring executor.

Local correction on 2026-12-04: restoration also verifies the effective
`R2_METADATA_ENABLED` setting. If baseline traffic is restored while this flag
remains true, one same-code version with an explicit false flag is read back
and deployed, inheriting the other bindings from the reviewed baseline ID.
Failure or concurrent change remains unconfirmed; cleanup does not retry uploads.
The closed deployment is confirmed against its exact ID, code/config and effective
flag within the existing 32-call API cap. It need not have the original version ID.

Renewal failures now retain their operation ID. Rejected claims preserve the
existing block and append a separate refusal. Legacy blocks without identity
remain rejected by default: `CAPACITY_VALIDATION_LEGACY_BLOCK_REVIEW_JSON` may
pin only a separately observed and explicitly reviewed legacy block (version 1,
priorOperationId and the exact block code/at). Both failed records, active prior
pointer, single counter, age, absent running admission and absent prior review
remain mandatory. This temporary deployment-only review must be cleared with
the validation scope; it is never accepted from request input or ordinary cron.
No real legacy record was inferred, installed or approved by these local tests.

`capacity-version-ports.mjs` now binds them to the protected capacity-validation
controller locally. `capacity-version-window.mjs` validates its complete reviewed
budget profile before provider IO, including restore and nested source reads.
The private operator candidate uses these ports without exporter settings PATCH.
This is local integration only; it does not install or authorize a remote window.
The lease remains 25 minutes, with eight minutes reserved for cleanup and a
collection deadline reduced by the actual time remaining. Missing reviewed module
manifests or insufficient time block opening. Full local suite after the
reconciliation/effective-closure correction: 799 passing tests.

The beta endpoint's availability/permissions and the real exporter metadata
still require an authorized remote preflight. Client-side concurrency checks
are not an atomic provider CAS; a coordinated exclusive maintenance window
remains necessary. Review in the Supabase repo:
`docs/backup-runner/production-e2-explicit-version-transport-review-2026-12-03.md`.
