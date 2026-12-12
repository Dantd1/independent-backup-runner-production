import { createHash } from "node:crypto";

const sha = (s) => /^[a-f0-9]{40}$/.test(s ?? "");
const exact = (v, keys) =>
  v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const canonical = (v) =>
  JSON.stringify(
    v,
    (_, x) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]]))
        : x,
  );
const safeFile = (f) =>
  exact(f, ["filename", "status", "sha"]) &&
  typeof f.filename === "string" && f.filename.length <= 240 &&
  /^scripts\/backup\/production-candidate\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs$/
    .test(f.filename) &&
  !f.filename.split("/").some((x) => x === "." || x === "..") &&
  ["added", "modified", "removed"].includes(f.status) && sha(f.sha);
const fileList = (rows) =>
  Array.isArray(rows) && rows.length > 0 && rows.length <= 32 &&
  rows.every(safeFile) && new Set(rows.map((x) =>
      x.filename
    )).size === rows.length;

// This is a trusted maintenance binding, never a manifest supplied in request input.
// Every historical SHA and tree is explicit. No wildcard ancestor or allowlisted prefix
// can substitute for an exact approved sequence/content manifest.
export function approvedHistoryEvidence(scope) {
  const p = scope.diagnosticRetry?.approvedHistory;
  const fail = () => {
    throw Object.assign(Error("native_approved_history_scope_rejected"), {
      safeCode: "native_approved_history_scope_rejected",
    });
  };
  if (
    !exact(p, [
      "format",
      "failedTree",
      "telemetryTree",
      "telemetryFiles",
      "steps",
      "netFiles",
    ]) ||
    ![
      "native-dump-approved-history-v1",
      "native-dump-approved-history-v2",
      "native-dump-approved-history-v3",
    ]
      .includes(p.format) ||
    !sha(p.failedTree) ||
    !sha(p.telemetryTree) ||
    !fileList(p.telemetryFiles) || !fileList(p.netFiles) ||
    !Array.isArray(p.steps) || p.steps.length < 1 ||
    p.steps.length > ({
        "native-dump-approved-history-v1": 8,
        "native-dump-approved-history-v2": 9,
        "native-dump-approved-history-v3": 11,
      }[p.format] ?? 0) ||
    !sha(scope.failedHead) || !sha(scope.fixedHead) ||
    !sha(scope.diagnosticRetry.telemetryCommit) ||
    scope.evidenceCommit !== scope.diagnosticRetry.telemetryCommit
  ) fail();
  let parent = scope.diagnosticRetry.telemetryCommit;
  const seen = new Set([scope.failedHead, parent]);
  if (seen.size !== 2) fail();
  for (const row of p.steps) {
    if (
      !exact(row, ["sha", "parent", "tree"]) || !sha(row.sha) ||
      !sha(row.parent) || !sha(row.tree) ||
      row.parent !== parent || seen.has(row.sha)
    ) fail();
    seen.add(row.sha);
    parent = row.sha;
  }
  if (parent !== scope.fixedHead) fail();
  return structuredClone(p);
}

export function approvedHistoryDigest(scope) {
  return createHash("sha256").update(canonical(approvedHistoryEvidence(scope)))
    .digest("hex");
}

function filesMatch(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    new Set(actual.map((x) => x?.filename)).size === actual.length &&
    actual.every((f) =>
      f && f.previous_filename === undefined &&
      expected.some((e) =>
        e.filename === f.filename && e.status === f.status && e.sha === f.sha
      )
    );
}

export function approvedHistoryComparison(comparison, scope, part) {
  let p;
  try {
    p = approvedHistoryEvidence(scope);
  } catch {
    return false;
  }
  if (!["telemetry", "review"].includes(part)) return false;
  const telemetry = part === "telemetry";
  const base = telemetry
    ? scope.failedHead
    : scope.diagnosticRetry.telemetryCommit;
  const expected = telemetry
    ? [{
      sha: scope.diagnosticRetry.telemetryCommit,
      parent: scope.failedHead,
      tree: p.telemetryTree,
    }]
    : p.steps;
  const baseTree = telemetry ? p.failedTree : p.telemetryTree;
  return comparison?.status === "ahead" && comparison.behind_by === 0 &&
    comparison.ahead_by === expected.length &&
    comparison.total_commits === expected.length &&
    comparison.base_commit?.sha === base &&
    comparison.merge_base_commit?.sha === base &&
    comparison.base_commit?.commit?.tree?.sha === baseTree &&
    comparison.merge_base_commit?.commit?.tree?.sha === baseTree &&
    Array.isArray(comparison.commits) &&
    comparison.commits.length === expected.length &&
    comparison.commits.every((c, i) =>
      c?.sha === expected[i].sha &&
      Array.isArray(c.parents) && c.parents.length === 1 &&
      c.parents[0]?.sha === expected[i].parent &&
      c.commit?.tree?.sha === expected[i].tree
    ) &&
    filesMatch(comparison.files, telemetry ? p.telemetryFiles : p.netFiles);
}
