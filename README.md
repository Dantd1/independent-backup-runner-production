# Generic independent backup runner — review artifact

Only backup runtime, handlers, installers and synthetic tests/examples. No
application frontends, real accounts/configuration, credentials or backup data.
Native legacy guard examples use reserved synthetic identifiers. The active
staging source is not replaced by this package. Configure the real Sites origin
only in the private installation target/input, never in this public repository.

Install locked dependencies in scripts/backup with npm ci --ignore-scripts;
run npm test there and in production-candidate. The only workflow is manual,
requires two repository gates and a protected environment, with no schedule,
artifacts or cache. The example input cannot execute a real operation.

Deployment/installers: deployment/install-run.mjs prepare, verify, publish,
apply-code and apply-inputs. Prepare into a separate PRIVATE directory; never
publish that directory. Every mutation requires a matching artifact/plan digest,
target, scope, expiring approval and zero incremental cost verification. Code
and protected-input installation also require the applicable literal production
release approval and rollback baseline. Inputs require independent encrypted
escrow and recovery proof; Windows hidden entry sends them over stdin only.
No installer issues credentials, executes database DDL or enables capture,
schedule or monitoring. SQL foundation/rollback files need separate approval.
Provider success remains pending consumer verification. Inspect a partial
journal before retrying; never blindly repeat a failed or timed-out operation.
