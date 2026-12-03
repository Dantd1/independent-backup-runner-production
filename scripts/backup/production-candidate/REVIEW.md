# Production backup executable review package — 2026-11-27

Private review artifact, not a public generic publication or an activated backup.
No production capture, new login, secret, bucket, route or schedule was created.
Production validation authorization was recorded on 2026-11-27. It was used for
metadata-only SQL inspections; no application functions or customer records were
read/executed. Installation, issuance and production execution remain **unapproved**.

Current decision 2026-11-27: Daniel selected the **dedicated global reader as a
review candidate**, after hosted selective grants proved insufficient. Reuse the
native staging validations; issue/install no access and change no production.
`deployment/roles.review.sql` describes that candidate but deliberately raises
`production_backup_installation_not_authorized` before any DDL and ends ROLLBACK.
It is review SQL, outside migrations. Restricted SQL/context helpers remain
historical regression coverage, not the commissioning path. Choice of candidate
does not supply an operation approval or effective production capability review.

## Executable entries

The selected runtime uses `legacy-v1`, the native format qualified in staging:
roles/catalog/counts and pg_dump share the exported snapshot. Table data in
Vault/net/cron/pgsodium remain excluded; login capabilities are broader than dump
contents. Existing staging archives and restricted-format archives retain their
recovery paths. No source access or permission was installed by this change.

From `scripts/backup/production-candidate`, after the locked dependencies exist:

```text
node operational-run.mjs plan private-input.json
node deployment/render-run.mjs private-input.json private-render-directory
node operational-run.mjs probe private-input.json private-probe-receipt.jsonl
node operational-run.mjs seed private-input.json private-seed-receipt.jsonl
node operational-run.mjs capture private-input.json private-capture-receipt.jsonl
node recover-run.mjs prepare-cache private-recovery-input.json private-cache-receipt.jsonl
node recover-run.mjs restore-cache private-recovery-input.json private-restore-receipt.jsonl
```

All input/receipt files belong in a protected local directory or the approved
runner's ephemeral private directory, never Git or chat. Receipts are exclusive
create; an existing receipt blocks before I/O. A started/incomplete receipt needs
inspection, not automatic repetition. Live credentials are supplied only by
protected environment input, never CLI arguments or JSON metadata. Never paste
tokens/passwords in the chat. `sample-input.json` is synthetic, approval=false.
Its successful plan is a parser/contract check, not verified production capacity.

Capture/seed/probe require an explicit operation approval bound to project,
repository and a maximum 30-minute window, current allowance observations and
scope/rights/recipient recovery gates. No command creates approval. Restore is
offline from pinned ciphertext, no remote fallback, using a disposable local
Docker destination with `--network none`, `--pull=never`, no host plaintext files.
The PostgreSQL image must already exist. Application-flow checks and real source
coverage remain a subsequent authorized recovery exercise, not a consequence of
the synthetic test. RTO4h is not certified.

The capture stores a small independently encrypted receipt in `production/receipts/`
after the immutable manifest; readback and retention are checked. It contains
the pinned manifest reference, so losing a GitHub runner does not lose the only
reference to the backup. Fetch/decrypt that receipt through a protected bounded
recovery session to fill `recovery.manifestRef`. Its secret identity is supplied
only to recovery, never the unattended writer. A 256KiB/four-class-operation
reserve is withheld from capture planning for this receipt.

## Concrete deployment artifacts (disabled)

* `deployment/storage-entry.ts` and `storage-runtime.mjs`: dedicated Supabase
  function, JWT gateway check disabled only because the handler enforces its own
  timestamped HMAC, bounded body and read-only operation allowlist. SQL is TLS
  verify-full/read-only. The server runtime key never enters the backup runner.
* `deployment/sites-worker.mjs`: dedicated Worker, existing production R2/KV
  read bindings, exact internal route, production marker verified. No publish,
  put/delete or public application route is exposed by the exporter.
* `deployment/render.mjs`/`render-run.mjs`: render Wrangler, function entrypoint
  configuration and the exact proposed KV marker. No deploy/SQL/subprocess API.
* `deployment/roles.review.sql`: selected global candidate, installation blocked.
  Historical restricted proposals remain outside migrations.
* `workflow.production.example.yml`: manual commissioning only, protected
  environment, standard public Linux runner, pinned clients, no schedule,
  artifact/cache, production environment creation or automatic approval renewal.

Storage/Sites HMACs are different values; do not copy the sample or reuse a
staging credential. Dedicated bucket/reader/writer/recipient and escrow recovery
are still prerequisites before installation. New material is captured once in
one protected session, escrowed/recovered, then installed; no password is kept
to avoid another prompt.

## Native reader: global candidate selected, activation pending

Daniel selected the global candidate for review after the support replies and
the restricted rehearsal. The historical investigation below does not reopen
that choice. Production runtime review still needs exact effective allowlists,
explicit Vault acknowledgement and a separate time-limited operation approval.
No real input is marked approved; the installation SQL still fails closed.

The projection of existing PUBLIC ACLs in production found four technical
objects, 17 net/cron APIs and 14 SECURITY DEFINER functions with PUBLIC EXECUTE.
Some are trigger/read helpers; this count is not a finding of 14 exploitable
functions. It does show that a global reader is not strictly read-only merely
because its intended SQL transaction is READ ONLY. Effective new-login rights
still require testing; the role has not been created.

Strict zero-capability mode remains the default. An optional production-specific
review must explicitly approve the exact projected/effective lists and all
extra capabilities; staging approval is not reused. Drift or an application
table write grant stops capture. The review metadata stays approved=false.
The proposed global reader also has technical SELECT access to Vault/pgsodium,
potentially including decrypted-secret views. Those data are excluded from the
dump; exclusion does not remove the login's capability. The optional review
requires a separate explicit acknowledgement of that global access. No Vault
values were read in this validation. Do not describe this login as strictly
read-only or as incapable of reading secrets.
Historical strict path is blocked: Supabase support's AI reply on 2026-11-27,
corroborated by its official pg_net knowledge base, confirms there is no supported
per-login exclusion from managed PUBLIC net grants. Do not repeat the ineffective
REVOKE or remove/recreate the extension. See
`docs/backup-runner/pg-net-support-decision-2026-11-27.md` for the bounded proposal:
the restricted staging NOLOGIN rehearsal verified its negatives/rollback but
left39 relations unreadable. The global candidate is now selected; operational
approvals and capability guards remain unchanged.

Subsequent support reply at16:53UTC, corroborated by official managed Auth/Storage
permission documentation, also rules out selective grants for complete pg_dump
on this hosted project. The restricted NOLOGIN rehearsal rolled back exactly,
but39 relations were unreadable. See
`docs/backup-runner/managed-grants-decision-2026-11-27.md` for the chosen dedicated
global native reader candidate and the rationale against a partial export.
Do not repeat the selective-grant rehearsal or claim it produced a full dump.
No new global approval, production installation or guard change is implied.

## Coexistence and remaining activation conditions

The opt-in partition policy is installed and inventory-qualified in the active
staging runner at f210571 (2026-11-27). Exporter input contracts are rendered
disabled and compile-checked, not installed in production. See
`docs/backup-runner/coexistence-exporter-inputs-2026-11-27.md`.
Two named buckets each have a fixed storage ceiling plus an envelope
for every other account object, with total at most9GB. Example for review:
4GB staging +4GB production +1GB other. Unknown bucket names fail closed; without
the policy the original single-bucket guard is unchanged. Each environment
counts retained versions and refuses new writes at its own ceiling. Verify
actual used bytes/other prefixes before choosing allocations. This avoids
granting staging access to production objects, but does not certify retention
or growth indefinitely. Never create the second bucket before installing and
validating the reviewed coexistence update in staging.

Download/API allowances remain shared. Before commissioning, serialize transfer
windows and reserve headroom for the running staging backup, monitor and cofre.
Do not reuse a local journal independently in ephemeral Actions jobs as though
it were an account-wide distributed lock. The manual workflow consumes a fresh
operation window; it is not yet an unattended recurring production policy.

Next reviewed sequence: resolve the native profile; reconfirm account capacity
before adding the real production bucket; provision/escrow/recover
dedicated accesses; install disabled exporters; run read probes; seed bounded
file windows; commit a fresh complete database/manifest; prepare cache and
restore together; then enable a separately reviewed production monitor/schedule.
Existing R3, alert delivery and offline kit proofs are preserved. The 11h15
staging conference is not modified by this package.

## Rollback

The generic package and private installers are closed for review in
`docs/backup-runner/generic-package-installers-review-2026-11-27.md` (173 tests).
`deployment/install-run.mjs` separates prepare/verify from publication, disabled
code deployment and escrowed inputs. Each mutation requires an exact scoped,
short-lived approval and code/metadata digests, with expiry checked at each step.
Only the generic manifest files may be published; real targets, generated SQL,
approval templates and private installation artifacts stay outside that tree.
No access issuance, DDL, provider installation or production capture was executed.

Before activation, nothing remote to revert. For installed commissioning parts,
disable only the dedicated exporter/flags and new identities, restore only the
new exact route, and retain encrypted objects and existing readers/keyrings.
After a failed capture keep the previous successful receipt. Never delete
locked objects, weaken staging guards, revoke shared keys, or roll back customer
data as a way to undo this backup setup. Production releases retain AGENTS gates.
