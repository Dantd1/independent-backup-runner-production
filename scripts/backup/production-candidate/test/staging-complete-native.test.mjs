import { test } from "node:test";
import assert from "node:assert/strict";
import { restoreCompleteStagingNative } from "../staging-complete-native.mjs";
import { STAGING_REHEARSAL as s } from "../staging-rehearsal.mjs";

test("complete native consumer rejects foreign environments and callbacks before any Docker work", async () => {
  for (
    const context of [{ environment: "production", projectRef: s.projectRef }, {
      environment: "staging",
      projectRef: "other",
    }]
  ) {
    await assert.rejects(
      restoreCompleteStagingNative(Buffer.alloc(0), context, async () => {}),
      /scope_rejected/,
    );
  }
  await assert.rejects(
    restoreCompleteStagingNative(Buffer.alloc(0), {
      environment: "staging",
      projectRef: s.projectRef,
    }, null),
    /scope_rejected/,
  );
});
test("complete native consumer rejects Docker environment overrides before invoking the CLI", async () => {
  const previous = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = "ssh://synthetic.invalid";
  try {
    await assert.rejects(
      restoreCompleteStagingNative(Buffer.alloc(0), {
        environment: "staging",
        projectRef: s.projectRef,
      }, async () => {}),
      /remote_environment_denied/,
    );
  } finally {
    if (previous === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = previous;
  }
});
