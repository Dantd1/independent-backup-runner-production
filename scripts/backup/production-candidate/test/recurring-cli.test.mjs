import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
const cli = fileURLToPath(new URL("../recurring-run.mjs", import.meta.url));
test("monitor CLI is closed without an approved commissioning input", () => {
  const r = spawnSync(process.execPath, [
    fileURLToPath(new URL("../monitor-commission-run.mjs", import.meta.url)),
  ], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).status, "monitor_commission_blocked");
  assert.equal(r.stderr, "");
});
test("leased CLI plan is non-executing and reports closed activation", () => {
  const r = spawnSync(process.execPath, [cli, "plan"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  const result = JSON.parse(r.stdout);
  assert.equal(result.activationAuthorized, false);
  assert.equal(result.scheduleEnabled, false);
});
test("capture flag closed refuses before reading a private input", () => {
  const r = spawnSync(process.execPath, [
    cli,
    "capture",
    "nonexistent",
    "nonexistent-receipt",
  ], {
    encoding: "utf8",
    env: { ...process.env, PRODUCTION_RECURRING_ENABLED: "false" },
  });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).status, "recurring_capture_blocked");
  assert.equal(r.stderr, "");
});

test("automatic execution cannot use the manual E1 flag as authorization", () => {
  const r = spawnSync(process.execPath, [
    cli,
    "automatic",
    "nonexistent",
    "nonexistent-receipt",
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      PRODUCTION_RECURRING_ENABLED: "true",
      PRODUCTION_AUTOMATIC_ENABLED: "false",
    },
  });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).status, "recurring_capture_blocked");
  assert.equal(r.stderr, "");
});
test("failed CLI input leaves started and failed durable receipts without echoing input", async () => {
  await mkdir(path.resolve("scratch"), { recursive: true });
  const dir = await mkdtemp(path.resolve("scratch", "leased-cli-"));
  const input = path.join(dir, "input.json"),
    receipt = path.join(dir, "receipt.jsonl");
  await writeFile(input, "SYNTHETIC-INPUT-MUST-NOT-BE-ECHOED");
  const r = spawnSync(process.execPath, [cli, "capture", input, receipt], {
    encoding: "utf8",
    env: { ...process.env, PRODUCTION_RECURRING_ENABLED: "true" },
  });
  assert.equal(r.status, 1);
  assert(!r.stdout.includes("SYNTHETIC-INPUT"));
  assert.equal(r.stderr, "");
  assert.deepEqual(
    (await readFile(receipt, "utf8")).trim().split("\n").map((s) =>
      JSON.parse(s).status
    ),
    ["leased_capture_started", "leased_capture_failed"],
  );
});
