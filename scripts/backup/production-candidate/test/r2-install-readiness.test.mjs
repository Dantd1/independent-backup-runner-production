import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyR2ExporterReadiness,
  readR2ExporterReadiness,
  waitR2InstallReadiness,
} from "../r2-install-readiness.mjs";

test("oversized HTML preserves HTTP and kind without keeping any body", async () => {
  const forbidden = "synthetic-private-value-do-not-record";
  await assert.rejects(
    readR2ExporterReadiness(
      new Response(forbidden.repeat(100), {
        status: 404,
        headers: { "content-type": "text/html" },
      }),
    ),
    (error) => {
      assert.equal(error.safeCode, "r2_exporter_readiness_response_too_large");
      assert.equal(error.remoteStatus, 404);
      assert.equal(error.responseKind, "html");
      assert.equal(error.responseLimitBytes, 1024);
      assert(!JSON.stringify(error).includes(forbidden));
      return true;
    },
  );
});
test("readiness parses known JSON and static disabled bodies only", async () => {
  assert.equal(
    await readR2ExporterReadiness(
      Response.json({ status: "r2_metadata_authentication_denied" }, {
        status: 403,
      }),
    ),
    true,
  );
  assert.equal(
    await readR2ExporterReadiness(
      new Response("Metadata exporter disabled", { status: 503 }),
    ),
    false,
  );
  await assert.rejects(
    readR2ExporterReadiness(
      new Response("<html>untrusted</html>", {
        status: 403,
        headers: { "content-type": "text/html" },
      }),
    ),
    (error) =>
      error.remoteStatus === 403 &&
      error.safeCode === "r2_exporter_readiness_non_json",
  );
});
test("does not start source checks until both authority routes loaded", async () => {
  let rounds = 0, sourceChecks = 0;
  const result = await waitR2InstallReadiness({
    coordinatorReady: (role) => role === "production" || rounds > 1,
    exporterReady: () => {
      assert(rounds > 1);
      sourceChecks++;
      return true;
    },
    pause: () => {
      rounds++;
    },
  });
  assert.equal(result.sourceScans, 0);
  assert.equal(sourceChecks, 2);
});
test("waits for delayed staging source without repeating an already ready handler", async () => {
  const counts = { production: 0, staging: 0 };
  const result = await waitR2InstallReadiness({
    coordinatorReady: () => true,
    exporterReady: (role) => {
      counts[role]++;
      return role === "production" || counts[role] === 12;
    },
    pause: () => Promise.resolve(),
  });
  assert.equal(counts.production, 1);
  assert.equal(counts.staging, 12);
  assert.equal(result.negativeChecks, 15);
});
test("source never becoming ready ends before probe and does not retry forever", async () => {
  let calls = 0;
  await assert.rejects(
    waitR2InstallReadiness({
      coordinatorReady: () => true,
      exporterReady: () => {
        calls++;
        return false;
      },
      pause: () => Promise.resolve(),
    }),
  );
  assert.equal(calls, 24);
});
test("only the expected authentication denial means ready; unknown 403 is rejected", () => {
  assert.equal(
    classifyR2ExporterReadiness(403, "r2_metadata_authentication_denied"),
    true,
  );
  assert.equal(classifyR2ExporterReadiness(503, "r2_metadata_disabled"), false);
  assert.equal(
    classifyR2ExporterReadiness(503, "r2_metadata_unavailable"),
    false,
  );
  for (
    const pair of [
      [403, "r2_metadata_protocol_denied"],
      [403, "untrusted arbitrary message"],
      [200, "ok"],
      [503, "unknown"],
    ]
  ) assert.throws(() => classifyR2ExporterReadiness(...pair));
});
