// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculateFinancialEnvelope,
  createFinancialCaptureBudget,
} from "../financial-envelope.mjs";
import {
  monthlyBackupBudgetAt,
  reserveMonthlyBackupBudget,
} from "../monthly-budget.mjs";

const start = Date.parse("2026-12-03T19:00:00Z");
const stop = monthlyBackupBudgetAt(start).stopMicroUSD;
const profile = {
  allParticipantsIncluded: true,
  productionAttempts: 62,
  stagingAttempts: 62,
  uploadBytesPerAttempt: 64 * 1048576,
  b2ReadBytesPerAttempt: 872 * 1048576,
  sourceReadBytesPerAttempt: 128 * 1048576,
  otherMicroUSDPerAttempt: 17000,
  controlReserveMicroUSD: 200000,
};
const metrics = [
  "workerRequests",
  "workerCpuMs",
  "kvReads",
  "kvLists",
  "r2ClassA",
  "r2ClassB",
];
const policy = {
  metrics: Object.fromEntries(metrics.map((m) => [m, {
    planned: m === "workerCpuMs" ? 102400 : 1024,
  }])),
};
const protection = {
  spendCapEnabled: true,
  observedAtUTC: "2026-12-03T18:48:32Z",
  periodEndUTC: "2026-12-22T00:00:00Z",
  validUntilUTC: "2026-12-22T00:00:00Z",
  approvalReference: "synthetic-review-only-not-real-authorization",
};
function fixture(
  { mode = "spend-cap-protected", base = 0, review = protection } = {},
) {
  let at = start, tail = Promise.resolve();
  const data = new Map();
  const view = (m) => ({
    get: async (k) => structuredClone(m.get(k)),
    put: async (k, v) => m.set(k, structuredClone(v)),
  });
  const storage = {
    ...view(data),
    transaction(fn) {
      const next = tail.then(async () => {
        const copy = new Map(structuredClone([...data]));
        const result = await fn(view(copy));
        data.clear();
        for (const item of copy) data.set(...item);
        return result;
      });
      tail = next.catch(() => {});
      return next;
    },
  };
  data.set("monthly-backup-budget/2026-12", {
    version: 2,
    month: "2026-12",
    observedSpendUpperMicroUSD: base,
    reservedMicroUSD: 0,
    reservationCount: 0,
  });
  data.set("monthly-backup-admission/2026-12", {
    version: 1,
    month: "2026-12",
    validUntilUTC: "2027-01-01T00:00:00Z",
  });
  const controller = createFinancialCaptureBudget(storage, profile, policy, {
    mode,
    sourceProtection: review,
    now: () => at,
  });
  return {
    data,
    storage,
    controller,
    setTime: (value) => at = value,
    now: () => at,
  };
}
const request = (n, participant = "production") => ({
  operationId: "local-capture-" + n,
  participant,
});

test("full paid model exposes package rounding and does not invent a free allowance", () => {
  const p = structuredClone(profile), c = structuredClone(policy);
  const r = calculateFinancialEnvelope(p, c);
  assert.deepEqual(p, profile);
  assert.deepEqual(c, policy);
  assert.equal(r.spendCapProtected.full31DayUpperMicroUSD, 4276624);
  assert.equal(r.paidUpper.full31DayUpperMicroUSD, 9774544);
  assert.equal(r.components.sourceEgressPerAttemptMicroUSD, 12080);
  assert.equal(r.components.sourceInvocationPackageReserveMicroUSD, 4000000);
  assert.equal(r.spendCapProtected.fitsBeforeStop, true);
  assert.equal(r.paidUpper.fitsBeforeStop, true);
  assert.equal(r.runtimeInstalled, false);
});

test("default policy is fully paid and refuses an opening balance exceeding the December stop", async () => {
  const f = fixture({ mode: "paid-upper", base: stop - 4100000 });
  const r = await f.controller.reserve(request(1));
  assert.equal(r.execute, false);
  assert.equal(r.status, "blocked_before_ceiling");
  assert.equal(f.data.has("financial-capture/local-capture-1"), false);
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
});

test("parallel capture reservations fund one fixed buffer and never cross the stop", async () => {
  const f = fixture({ base: stop - 3445470 });
  const results = await Promise.all(
    Array.from(
      { length: 124 },
      (_, n) =>
        f.controller.reserve(request(n, n % 2 ? "staging" : "production")),
    ),
  );
  assert.equal(results.filter((r) => r.execute).length, 98);
  assert.equal(
    (await f.controller.status()).projectedUpperMicroUSD,
    stop - 23622,
  );
  assert.equal(
    f.data.get("monthly-backup-budget/2026-12").reservationCount,
    99,
  );
  assert(
    results.filter((r) => !r.execute).every((r) =>
      r.status === "blocked_before_ceiling"
    ),
  );
});

test("all 124 conditional captures fit an empty ledger without touching the cap", async () => {
  const f = fixture();
  for (let n = 0; n < 124; n++) {
    const r = await f.controller.reserve(
      request(n, n % 2 ? "staging" : "production"),
    );
    assert.equal(r.execute, true);
    assert.equal(r.transportEnforcementInstalled, false);
    assert.equal(r.monthlyCoverageGuaranteed, false);
  }
  assert.equal((await f.controller.status()).projectedUpperMicroUSD, 4276624);
  await assert.rejects(
    f.controller.reserve(request(125)),
    /financial_capture_attempt_limit/,
  );
});

test("rounding for two source invoice periods is reserved before the first paid operation", async () => {
  const f = fixture({ mode: "paid-upper" });
  const r = await f.controller.reserve(request(1));
  assert.equal(r.execute, true);
  assert.equal(r.projectedUpperMicroUSD, 4244956);
  assert.equal(
    f.data.get("monthly-backup-budget/2026-12/request/financial-fixed-2026-12")
      .microUSD,
    4200000,
  );
});

test("duplicate operation cannot consume, execute or refund a second time", async () => {
  const f = fixture();
  await f.controller.reserve(request(1));
  const before = structuredClone([...f.data]);
  assert.equal((await f.controller.reserve(request(1))).execute, false);
  assert.deepEqual([...f.data], before);
  await assert.rejects(
    f.controller.reserve(request(1, "staging")),
    /financial_capture_conflict/,
  );
});

test("other consumers use the same ledger and block captures when the balance is reserved", async () => {
  const f = fixture();
  await reserveMonthlyBackupBudget(
    f.storage,
    {
      requestId: "vault-recovery-reservation",
      participant: "vault",
      source: "account_ledger",
      monthUTC: "2026-12",
      forecastMicroUSD: stop - 210000,
    },
    start,
    { requireAdmission: true },
  );
  const r = await f.controller.reserve(request(1));
  assert.equal(r.execute, false);
  assert.equal(r.status, "blocked_before_ceiling");
  assert.equal(
    f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD,
    stop - 10000,
  );
});

test("protected pricing cannot silently replace a funded paid profile", async () => {
  const f = fixture({ mode: "paid-upper" });
  await f.controller.reserve(request(1));
  const other = createFinancialCaptureBudget(f.storage, profile, policy, {
    mode: "spend-cap-protected",
    sourceProtection: protection,
    now: f.now,
  });
  await assert.rejects(
    other.reserve(request(2)),
    /financial_policy_change_requires_review/,
  );
});

for (
  const [name, edit] of [
    ["missing review", () => null],
    ["disabled cap", (p) => ({ ...p, spendCapEnabled: false })],
    ["missing approval", (p) => ({ ...p, approvalReference: "" })],
    [
      "future observation",
      (p) => ({ ...p, observedAtUTC: "2027-01-01T00:00:00Z" }),
    ],
    [
      "expired review",
      (p) => ({ ...p, validUntilUTC: "2026-12-03T18:59:59Z" }),
    ],
    ["beyond cycle", (p) => ({ ...p, validUntilUTC: "2026-12-23T00:00:00Z" })],
  ]
) {
  test(
    name + " prevents conditional zero-cost treatment without ledger mutation",
    async () => {
      const f = fixture({ review: edit(protection) });
      const before = structuredClone([...f.data]);
      await assert.rejects(
        f.controller.reserve(request(1)),
        /financial_source_protection_review_required/,
      );
      assert.deepEqual([...f.data], before);
    },
  );
}

test("review/cycle expiration blocks the next operation without releasing old reservations", async () => {
  const f = fixture();
  await f.controller.reserve(request(1));
  const before = structuredClone([...f.data]);
  f.setTime(Date.parse(protection.validUntilUTC));
  await assert.rejects(
    f.controller.reserve(request(2)),
    /financial_source_protection_review_required/,
  );
  assert.deepEqual([...f.data], before);
});

test("expired monthly admission blocks even with a valid protection review", async () => {
  const f = fixture();
  f.data.delete("monthly-backup-admission/2026-12");
  const r = await f.controller.reserve(request(1));
  assert.equal(r.status, "monthly_admission_required");
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservedMicroUSD, 0);
});

test("runner cannot supply costs, reported spend, mode or unbounded bytes", async () => {
  const f = fixture();
  for (
    const key of [
      "forecastMicroUSD",
      "reportedMonthSpendUpperMicroUSD",
      "mode",
      "maxUploadBytes",
    ]
  ) {
    await assert.rejects(
      f.controller.reserve({ ...request(1), [key]: 0 }),
      /financial_capture_scope_rejected/,
    );
  }
  assert.equal(f.data.get("monthly-backup-budget/2026-12").reservationCount, 0);
});

test("profile underestimates, excessive volumes and unsafe integers are rejected", () => {
  for (
    const edit of [
      { otherMicroUSDPerAttempt: 1 },
      { uploadBytesPerAttempt: 65 * 1048576 },
      { sourceReadBytesPerAttempt: 129 * 1048576 },
      { b2ReadBytesPerAttempt: Number.MAX_SAFE_INTEGER },
      { productionAttempts: 63 },
      { controlReserveMicroUSD: 0 },
      { allParticipantsIncluded: false },
      { sourceReadBytesPerAttempt: NaN },
    ]
  ) {
    assert.throws(() =>
      calculateFinancialEnvelope({ ...profile, ...edit }, policy)
    );
  }
});
