// Provider fixtures keep asynchronous interfaces without real IO.
// deno-lint-ignore-file require-await
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRuntimeCapacitySources } from "../runtime-capacity-sources.mjs";
const at = Date.parse("2026-11-30T14:00:00Z"),
  stamp = new Date(at).toISOString();
const panel = () => ({
  verified: true,
  allParticipantsIncluded: true,
  observedAt: stamp,
  panel: { observedAt: stamp },
});
test("Cloudflare adapter requires installed nonexpired reader and supported policy source", async () => {
  let calls = 0;
  const env = {
    CLOUDFLARE_CAPACITY_READER: "synthetic-only-reader",
    CAPACITY_READER_EXPIRES_AT: new Date(at + 60000).toISOString(),
  };
  const sources = createRuntimeCapacitySources(env, {
    now: () => at,
    providers: {
      cloudflarePolicy: {
        supported: true,
        collect: async () => {
          calls++;
          return panel();
        },
      },
    },
  });
  assert.equal(sources.cloudflare.supported, true);
  assert.equal(
    (await sources.cloudflare.collect({ operationId: "test" })).observedAt,
    stamp,
  );
  assert.equal(calls, 1);
  env.CAPACITY_READER_EXPIRES_AT = stamp;
  assert.equal(sources.cloudflare.supported, false);
  await assert.rejects(sources.cloudflare.collect({ operationId: "test" }));
  assert.equal(calls, 1);
});
test("Supabase cached panel or credential cannot replace supported adapter", async () => {
  const sources = createRuntimeCapacitySources({
    SUPABASE_TOKEN: "synthetic-value",
    CAPACITY_PANELS_JSON: JSON.stringify(panel()),
  }, { now: () => at });
  assert.equal(sources.supabase.supported, false);
  await assert.rejects(sources.supabase.collect({ operationId: "test" }));
});
test("GitHub adapter requires original fresh policy and workflow timestamps", async () => {
  let value = {
    ...panel(),
    github: { observedAt: new Date(at - 1800001).toISOString() },
  };
  const sources = createRuntimeCapacitySources({}, {
    now: () => at,
    providers: { github: { supported: true, collect: async () => value } },
  });
  await assert.rejects(sources.github.collect({ operationId: "test" }));
  value = { ...panel(), github: { observedAt: stamp } };
  assert.deepEqual(
    await sources.github.collect({ operationId: "test" }),
    value,
  );
});
test("fresh provider envelope cannot redate stale panel", async () => {
  const sources = createRuntimeCapacitySources({}, {
    now: () => at,
    providers: {
      supabase: {
        supported: true,
        collect: async () => ({
          ...panel(),
          panel: { observedAt: new Date(at - 1800001).toISOString() },
        }),
      },
    },
  });
  await assert.rejects(sources.supabase.collect({ operationId: "test" }));
});
