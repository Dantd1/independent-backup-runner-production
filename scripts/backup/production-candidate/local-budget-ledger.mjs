import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { requireSafe as check } from "./http.mjs";

const fields = ["downloadBytes", "classB", "classC", "storageBytes"];
const validAmounts = (v) =>
  v && Object.keys(v).length === fields.length &&
  fields.every((key) => Number.isSafeInteger(v[key]) && v[key] >= 0);

// Local coordination only: every participant must use the same directory.
// Committed reservations are never refunded after a crash or partial transfer.
export async function reserveLocalBackupBudget({
  directory,
  observation,
  requestId,
  amounts,
  now = Date.now(),
}) {
  const observed = Date.parse(observation?.observedAtUTC);
  check(
    Number.isFinite(now) && Number.isFinite(observed) && observed <= now &&
      now - observed <= 1800000 && observation.zeroSpendCapsVerified === true &&
      new Date(now).toISOString().slice(0, 10) ===
        new Date(observed).toISOString().slice(0, 10) &&
      validAmounts(observation.remaining) && validAmounts(amounts) &&
      typeof requestId === "string" && /^[a-z0-9-]{1,80}$/.test(requestId) &&
      typeof directory === "string" && directory.length > 0,
    "local_budget_input_rejected",
  );
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  check(!(await lstat(root)).isSymbolicLink(), "local_budget_path_rejected");
  const lockPath = join(root, "reservation.lock");
  let lock;
  try {
    lock = await open(lockPath, "wx", 0o600);
  } catch {
    check(false, "local_budget_locked_or_unavailable");
  }
  try {
    const path = join(root, "reservations.jsonl");
    let content = "";
    try {
      const stat = await lstat(path);
      check(!stat.isSymbolicLink(), "local_budget_path_rejected");
      check(stat.size <= 1024 * 1024, "local_budget_ledger_too_large");
      content = await readFile(path, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    check(content.length <= 1024 * 1024, "local_budget_ledger_too_large");
    check(!content || content.endsWith("\n"), "local_budget_ledger_incomplete");
    let entries;
    try {
      entries = content ? content.trimEnd().split("\n").map(JSON.parse) : [];
    } catch {
      check(false, "local_budget_ledger_invalid");
    }
    const day = new Date(now).toISOString().slice(0, 10);
    const reserved = Object.fromEntries(fields.map((f) => [f, 0]));
    const seen = new Set();
    for (const entry of entries) {
      check(
        entry.version === 1 && entry.day === day &&
          validAmounts(entry.amounts) && validAmounts(entry.baseline) &&
          typeof entry.requestId === "string" && !seen.has(entry.requestId),
        "local_budget_reconciliation_required",
      );
      seen.add(entry.requestId);
      for (const field of fields) {
        reserved[field] += entry.amounts[field];
        check(Number.isSafeInteger(reserved[field]), "local_budget_overflow");
      }
    }
    const baseline = entries[0]?.baseline ?? observation.remaining;
    const prior = entries.find((entry) => entry.requestId === requestId);
    if (prior) {
      check(
        fields.every((f) => prior.amounts[f] === amounts[f]),
        "local_budget_request_conflict",
      );
      // An idempotent receipt is not permission to repeat network operations.
      return { status: "already_reserved", execute: false, requestId };
    }
    const remaining = {};
    for (const field of fields) {
      const capacity = Math.min(baseline[field], observation.remaining[field]);
      check(
        reserved[field] <= capacity &&
          amounts[field] <= capacity - reserved[field],
        "local_budget_exhausted",
      );
      remaining[field] = capacity - reserved[field] - amounts[field];
    }
    const entry = {
      version: 1,
      day,
      requestId,
      baseline,
      amounts,
      observedAtUTC: observation.observedAtUTC,
    };
    const journal = await open(path, "a", 0o600);
    try {
      await journal.writeFile(JSON.stringify(entry) + "\n", "utf8");
      await journal.sync();
    } finally {
      await journal.close();
    }
    return { status: "reserved", execute: true, requestId, remaining };
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
