import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  emptyReviewScopeBindings,
  readReviewScope,
  reviewScopeBindingPatch,
  validateReviewPlainTextBindings,
} from "../automatic-review-scope-transport.mjs";
import { automaticFailureReviewScope } from "../automatic-failure-review.mjs";
import { approvedHistoryDigest } from "../native-dump-approved-history.mjs";
import { NATIVE_DUMP_TELEMETRY_FILES } from "../native-dump-diagnostic-review.mjs";
test("documented Free/Paid limits stay separate and reject unknown tiers", () => {
  const rows = (count) =>
    Array.from({ length: count }, (_, i) => ({
      name: "slot" + i,
      type: "secret_text",
      get text() {
        throw Error("secret value read");
      },
    }));
  assert.equal(validateReviewPlainTextBindings(rows(64)).variables, 64);
  assert.throws(() => validateReviewPlainTextBindings(rows(65)), /count_limit/);
  assert.equal(
    validateReviewPlainTextBindings(rows(128), { workersPlan: "paid" })
      .variables,
    128,
  );
  assert.throws(
    () => validateReviewPlainTextBindings(rows(129), { workersPlan: "paid" }),
    /count_limit/,
  );
  assert.throws(
    () => validateReviewPlainTextBindings(rows(1), { workersPlan: "unknown" }),
    /plan_required/,
  );
});

// Generic CI fixture. Real receipt replay remains in private local tests only.
const sha = (value) => createHash("sha1").update(value).digest("hex");
const steps = [];
let parent = "b".repeat(40);
for (let i = 0; i < 7; i++) {
  const row = {
    sha: sha("synthetic-commit-" + i),
    parent,
    tree: sha("synthetic-tree-" + i),
  };
  steps.push(row);
  parent = row.sha;
}
const original = {
  version: 1,
  reviewId: "11111111-1111-4111-8111-111111111111",
  dispatchId: "22222222-2222-4222-8222-222222222222",
  operationId: "gha-123-1-capture",
  runId: "123",
  jobId: "456",
  workflowId: "789",
  repository: "example/backup-production",
  projectRef: "p".repeat(20),
  failedHead: "a".repeat(40),
  fixedHead: parent,
  evidenceCommit: "b".repeat(40),
  reason: "native_dump_deadline",
  fromUTC: "2026-12-11T10:00:00.000Z",
  untilUTC: "2026-12-11T10:20:00.000Z",
  diagnosticRetry: {
    format: "native-dump-instrumented-retry-v2",
    telemetryCommit: "b".repeat(40),
    telemetryPublishedAtUTC: "2026-12-11T09:00:00.000Z",
    failureRecordedAtUTC: "2026-12-11T08:00:00.000Z",
    deadlineMs: 600000,
    progressIntervalMs: 30000,
    maxEvents: 64,
    maxEventBytes: 1024,
    automaticAttempts: 1,
    timeoutCauseKnown: false,
    approvedHistory: {
      format: "native-dump-approved-history-v1",
      failedTree: "1".repeat(40),
      telemetryTree: "2".repeat(40),
      telemetryFiles: NATIVE_DUMP_TELEMETRY_FILES.map((filename) => ({
        filename,
        status:
          /\/(?:native-dump-telemetry\.mjs|native-dump-telemetry(?:-integration|-closure)?\.test\.mjs)$/
              .test(filename)
            ? "added"
            : "modified",
        sha: sha(filename),
      })),
      steps,
      netFiles: Array.from(
        { length: 12 },
        (_, i) => ({
          filename: "scripts/backup/production-candidate/synthetic-file-" + i +
            ".mjs",
          status: "added",
          sha: sha("synthetic-blob-" + i),
        }),
      ),
    },
  },
};
let padding = 5413 - Buffer.byteLength(JSON.stringify(original));
assert(padding >= 0);
for (const row of original.diagnosticRetry.approvedHistory.netFiles) {
  const n = Math.min(padding, 240 - row.filename.length);
  row.filename = row.filename.replace(/\.mjs$/, "_".repeat(n) + ".mjs");
  padding -= n;
}
assert.equal(padding, 0);
const root = "AUTOMATIC_FAILURE_REVIEW_JSON";
const size = (v) => new TextEncoder().encode(v).length;
const vars = (patch) =>
  Object.entries(patch).map(([name, text]) => ({
    name,
    type: "plain_text",
    text,
  }));
const environment = (scope, encoded = true) => ({
  BACKUP_REPOSITORY: scope.repository,
  PROJECT_REF: scope.projectRef,
  CAPTURE_ENABLED: "false",
  AUTOMATIC_DISPATCH_ENABLED: "false",
  AUTOMATIC_CAPACITY_RENEWAL_ENABLED: "false",
  CAPACITY_VALIDATION_ENABLED: "false",
  AUTOMATIC_FAILURE_REVIEW_ENABLED: "true",
  ...(encoded
    ? reviewScopeBindingPatch(scope)
    : { [root]: JSON.stringify(scope) }),
});

test("5413-byte regression scope fails the variable bound; split scope is byte-exact", () => {
  assert.equal(size(JSON.stringify(original)), 5413);
  assert.throws(
    () =>
      validateReviewPlainTextBindings(
        vars({ [root]: JSON.stringify(original) }),
      ),
    /review_variable_size_limit/,
  );
  const patch = reviewScopeBindingPatch(original);
  validateReviewPlainTextBindings(vars(patch));
  assert.equal(JSON.parse(patch[root]).parts, 2);
  assert.equal(size(patch[root + "_PART_1"]), 4096);
  assert.equal(size(patch[root + "_PART_2"]), 1317);
  assert.equal(
    patch[root + "_PART_1"] + patch[root + "_PART_2"],
    JSON.stringify(original),
  );
  assert.deepEqual(readReviewScope(patch), original);
  assert.equal(
    approvedHistoryDigest(readReviewScope(patch)),
    approvedHistoryDigest(original),
  );
  assert.deepEqual(
    automaticFailureReviewScope(
      environment(original),
      Date.parse(original.fromUTC) + 1,
    ),
    original,
  );
});

for (const length of [4096, 4097, 5000, 5001, 16384]) {
  test("UTF-8 envelope exact boundary " + length, () => {
    const scope = { text: "x".repeat(length - 11) };
    assert.equal(size(JSON.stringify(scope)), length);
    const patch = reviewScopeBindingPatch(scope);
    assert(Object.values(patch).every((s) => size(s) <= 4096));
    assert.deepEqual(readReviewScope(patch), scope);
  });
}
test("aggregate transport bound rejects 16385 bytes rather than truncating", () => {
  assert.throws(
    () => reviewScopeBindingPatch({ text: "x".repeat(16385 - 11) }),
    /transport_size_limit/,
  );
});
test("Unicode codepoints and escaped lone surrogates round trip with UTF-8 accounting", () => {
  const scope = { text: "á😀漢".repeat(700) + "\ud800" };
  const patch = reviewScopeBindingPatch(scope);
  assert.deepEqual(readReviewScope(patch), scope);
  assert(Object.values(patch).every((s) => size(s) <= 4096));
});
test("legacy raw JSON within 5 KB remains compatible; stale parts fail closed", () => {
  const raw = { [root]: JSON.stringify({ text: "x".repeat(4989) }) };
  assert.equal(size(raw[root]), 5000);
  assert.equal(readReviewScope(raw).text.length, 4989);
  assert.throws(
    () => readReviewScope({ ...raw, [root + "_PART_1"]: "stale" }),
    /transport_rejected/,
  );
});
const mutations = {
  missing: (p) => delete p[root + "_PART_2"],
  swapped: (p) =>
    [p[root + "_PART_1"], p[root + "_PART_2"]] = [
      p[root + "_PART_2"],
      p[root + "_PART_1"],
    ],
  altered: (p) =>
    p[root + "_PART_1"] = p[root + "_PART_1"].replace(
      "native_dump_deadline",
      "native_dump_deadlinf",
    ),
  empty: (p) => p[root + "_PART_2"] = "",
  extra: (p) => p[root + "_PART_3"] = "extra",
  unknownPart: (p) => p[root + "_PART_5"] = "extra",
  oversizedPart: (p) => p[root + "_PART_1"] = "x".repeat(4097),
  count: (p) => {
    const h = JSON.parse(p[root]);
    h.parts = 5;
    p[root] = JSON.stringify(h);
  },
  bytes: (p) => {
    const h = JSON.parse(p[root]);
    h.bytes++;
    p[root] = JSON.stringify(h);
  },
  digest: (p) => {
    const h = JSON.parse(p[root]);
    h.sha256 = "0".repeat(64);
    p[root] = JSON.stringify(h);
  },
  headerFields: (p) => {
    const h = JSON.parse(p[root]);
    h.extra = true;
    p[root] = JSON.stringify(h);
  },
};
for (const [name, mutate] of Object.entries(mutations)) {
  test("parts are rejected without accepting partial proof: " + name, () => {
    const patch = reviewScopeBindingPatch(original);
    mutate(patch);
    assert.throws(() => readReviewScope(patch), /scope_transport_rejected/);
  });
}
test("checksum cannot replace scope/proof/window/control validation", () => {
  const scope = structuredClone(original);
  scope.diagnosticRetry.approvedHistory.steps[2].tree = "f".repeat(40);
  const patch = reviewScopeBindingPatch(scope);
  assert.notEqual(
    approvedHistoryDigest(readReviewScope(patch)),
    approvedHistoryDigest(original),
  );
  const env = environment(original);
  assert.throws(
    () =>
      automaticFailureReviewScope(
        { ...env, CAPTURE_ENABLED: "true" },
        Date.parse(original.fromUTC) + 1,
      ),
    /requires_closed_dispatch/,
  );
  assert.throws(
    () => automaticFailureReviewScope(env, Date.parse(original.untilUTC)),
    /window_expired/,
  );
  assert.throws(
    () =>
      automaticFailureReviewScope({
        ...env,
        AUTOMATIC_FAILURE_REVIEW_ENABLED: "false",
      }),
    /review_disabled/,
  );
  const bad = structuredClone(original);
  bad.diagnosticRetry.approvedHistory.steps[2].parent = "f".repeat(40);
  assert.throws(
    () =>
      automaticFailureReviewScope(
        environment(bad),
        Date.parse(original.fromUTC) + 1,
      ),
    /scope_rejected/,
  );
});
test("closing clears all fragments; shorter legacy scope cannot inherit old fragments", () => {
  const patch = reviewScopeBindingPatch(original),
    empty = emptyReviewScopeBindings();
  assert(Object.values({ ...patch, ...empty }).every((s) => s === ""));
  assert.throws(
    () => readReviewScope({ ...patch, ...empty }),
    /scope_required/,
  );
  const small = reviewScopeBindingPatch({ version: 1 });
  assert.deepEqual(readReviewScope({ ...patch, ...small }), { version: 1 });
});
test("variable boundary counts bytes and all variable slots, never secret values", () => {
  validateReviewPlainTextBindings([{
    name: "unicode",
    type: "plain_text",
    text: "é".repeat(2500),
  }]);
  assert.throws(
    () =>
      validateReviewPlainTextBindings([{
        name: "unicode",
        type: "plain_text",
        text: "é".repeat(2501),
      }]),
    /size_limit/,
  );
  const secrets = Array.from(
    { length: 64 },
    (_, i) => ({
      name: "secret" + i,
      type: "secret_text",
      get text() {
        throw Error("must not read secret");
      },
    }),
  );
  validateReviewPlainTextBindings(secrets);
  assert.throws(
    () =>
      validateReviewPlainTextBindings([...secrets, {
        name: "extra",
        type: "plain_text",
        text: "",
      }]),
    /count_limit/,
  );
  assert.throws(
    () =>
      validateReviewPlainTextBindings([
        vars({ a: "x" })[0],
        vars({ a: "x" })[0],
      ]),
    /duplicated/,
  );
});
test("scope digest covers the complete string, including a syntactically valid altered fragment", () => {
  const p = reviewScopeBindingPatch(original), header = JSON.parse(p[root]);
  const value = p[root + "_PART_1"] + p[root + "_PART_2"];
  assert.equal(header.sha256, createHash("sha256").update(value).digest("hex"));
});
