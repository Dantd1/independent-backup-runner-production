import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import { reserveLocalBackupBudget as reserve } from "../local-budget-ledger.mjs";

const scratch = fileURLToPath(
  new URL("../../../../../scratch/budget-tests/", import.meta.url),
);
const at = Date.parse("2026-11-27T12:00:00Z");
const amounts = (n) => ({
  downloadBytes: n,
  classB: n,
  classC: n,
  storageBytes: n,
});
const observation = {
  observedAtUTC: new Date(at).toISOString(),
  zeroSpendCapsVerified: true,
  remaining: amounts(100),
};
async function setup(fn) {
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, "ledger-"));
  try {
    await fn(
      directory,
      (requestId, n = 60, extra = {}) =>
        reserve({
          directory,
          observation,
          requestId,
          amounts: amounts(n),
          now: at,
          ...extra,
        }),
    );
  } finally {
    assert(resolve(directory).startsWith(resolve(scratch) + sep));
    await rm(directory, { recursive: true, force: true });
  }
}
test("durable reservations prevent reuse of the same balance and replay never authorizes I/O", () =>
  setup(async (dir, run) => {
    assert.equal((await run("first")).execute, true);
    assert.equal((await run("first")).execute, false);
    await assert.rejects(run("first", 20), /local_budget_request_conflict/);
    await assert.rejects(run("second"), /local_budget_exhausted/);
    assert.equal((await run("third", 40)).remaining.downloadBytes, 0);
    assert.equal(
      (await readFile(join(dir, "reservations.jsonl"), "utf8")).trimEnd().split(
        "\n",
      ).length,
      2,
    );
  }));
test("fresh observation never resets reservations or widens the initial baseline", () =>
  setup(async (_dir, run) => {
    await run("first");
    const newer = { ...observation, remaining: amounts(1000) };
    await assert.rejects(
      run("second", 41, { observation: newer }),
      /local_budget_exhausted/,
    );
    await assert.rejects(
      run("second", 1, {
        observation: { ...observation, remaining: amounts(50) },
      }),
      /local_budget_exhausted/,
    );
  }));
test("stale caps, next-day journals, partial writes and abandoned locks fail closed", () =>
  setup(async (dir, run) => {
    await assert.rejects(
      run("old", 1, { now: at + 1800001 }),
      /local_budget_input_rejected/,
    );
    await run("first");
    const tomorrow = at + 86400000;
    await assert.rejects(
      run("next", 1, {
        now: tomorrow,
        observation: {
          ...observation,
          observedAtUTC: new Date(tomorrow).toISOString(),
        },
      }),
      /local_budget_reconciliation_required/,
    );
    await writeFile(join(dir, "reservation.lock"), "");
    await assert.rejects(
      run("locked", 1),
      /local_budget_locked_or_unavailable/,
    );
    await rm(join(dir, "reservation.lock"));
    await writeFile(join(dir, "reservations.jsonl"), '{"version":');
    await assert.rejects(run("partial", 1), /local_budget_ledger_incomplete/);
  }));
test("independent processes cannot both reserve more than the shared local allowance", () =>
  setup(async (directory) => {
    const moduleUrl =
      new URL("../local-budget-ledger.mjs", import.meta.url).href;
    function child(requestId) {
      return new Promise((resolveChild, reject) => {
        const config = {
          directory,
          observation,
          requestId,
          amounts: amounts(80),
          now: at,
        };
        const code = `import { reserveLocalBackupBudget as reserve } from ${
          JSON.stringify(moduleUrl)
        }; try { await reserve(JSON.parse(process.argv[1])); process.exitCode=0; } catch { process.exitCode=2; }`;
        const p = spawn(process.execPath, [
          "--input-type=module",
          "-e",
          code,
          JSON.stringify(config),
        ], { stdio: "ignore", windowsHide: true });
        p.on("error", reject);
        p.on("exit", resolveChild);
      });
    }
    assert.deepEqual((await Promise.all([child("a"), child("b")])).sort(), [
      0,
      2,
    ]);
    const lines =
      (await readFile(join(directory, "reservations.jsonl"), "utf8")).trimEnd()
        .split("\n");
    assert.equal(lines.length, 1);
  }));
