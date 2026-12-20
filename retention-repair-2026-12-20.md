# Production backup retention incident — 20 December 2026

The owner authorized fixing the backup block, preserving every existing copy and
the current cost ceiling, and proving a subsequent capture from the existing
schedule. This scope excludes application/database deployments and manual
capture dispatches.

Exact refusal: `capacity-auto-1997475`, 2026-12-20T00:52:47.205Z,
`capacity_environment_retention_exceeds_guard`. The failed admission recorded
1,591,623,388 bytes in production and 4,160,041,624 bytes in staging. Staging's
projection exceeded its 5.25GB allocation by 17,337,880 bytes.

A metered native inventory at 2026-12-20T13:43:57.292Z confirmed the same two
buckets only, 1,591,623,388 / 4,194,546,997 bytes respectively. No bodies were
read, no copies removed, and no capture dispatched. The temporary metadata
probe closed and regular settings were restored before preparing the repair.

Reviewed allocation, in bytes:

| Envelope | Previous | Corrected |
| --- | ---: | ---: |
| Production | 2,750,000,000 | 2,900,000,000 |
| Staging | 5,250,000,000 | 5,600,000,000 |
| Other uses, currently no other buckets | 1,000,000,000 | 500,000,000 |
| Account ceiling | 9,000,000,000 | 9,000,000,000 |

Both environment growth reservations remain 1,040,187,392 bytes, and the maximum
next upload remains 67,108,864 bytes per environment. The current projection is
8,500,762,897 bytes including the other-use reserve. The financial policy,
retention periods, credentials, source closure/readback checks, cron and ledger
remain unchanged. The smaller other-use envelope must be reviewed before any
new storage use; unexpected buckets still fail closed. Continued growth may
eventually require another capacity decision, with no automatic cap increase
or deletion authorized here.

The correction accepts only this exact failed admission, its complete historical
summary and the allocation above. Existing incident handling remains supported.
The bounded reconciliation preserves failures, counters, funds, copies and
health; fresh capacity collection must pass before automatic operation resumes.
The corrected protected input is encrypted and recovered before installation;
the previous input remains available for rollback. Source, coordinator policy
and both executor allocations must agree before reopening regular operation.

Validation before publication: 1,605 tests passed with no skips or failures,
including exact-incident audit preservation, altered-evidence refusals, unchanged
growth/upload/ceiling requirements and fresh inventory capacity rejection.
This document records preparation; operational receipts separately prove
installation, reconciliation and the subsequent automatic capture/monitor.
