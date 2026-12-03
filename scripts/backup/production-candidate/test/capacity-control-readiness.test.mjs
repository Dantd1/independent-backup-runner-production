import { test } from "node:test";
import assert from "node:assert/strict";
import { waitCapacityControl } from "../capacity-control-readiness.mjs";

test("runtime readback waits for the complete expected state without writes or provider probes", async () => {
  const responses = [
    { readerInstalled: false, feedEnabled: false },
    { readerInstalled: true, feedEnabled: false },
    { readerInstalled: true, feedEnabled: true },
  ];
  let calls = 0, waits = 0;
  const result = await waitCapacityControl(
    {
      call(path, input) {
        assert.equal(path, "/consumer/recovery/capacity/status");
        assert.deepEqual(input, {});
        return responses[calls++];
      },
    },
    { readerInstalled: true, feedEnabled: true },
    {
      sleep: () => {
        waits++;
        return Promise.resolve();
      },
    },
  );
  assert.equal(result.reads, 3);
  assert.equal(calls, 3);
  assert.equal(waits, 2);
});

test("missing runtime propagation ends within the read bound and never repeats the mutation", async () => {
  let calls = 0;
  await assert.rejects(
    waitCapacityControl(
      {
        call(path) {
          assert.equal(path, "/consumer/recovery/capacity/status");
          calls++;
          return { probeEnabled: false };
        },
      },
      { probeEnabled: true },
      {
        maxReads: 3,
        sleep: () => Promise.resolve(),
      },
    ),
    (e) => e.safeCode === "capacity_configuration_not_propagated",
  );
  assert.equal(calls, 3);
});

test("deferred deployment can remain old for five minutes without repeating an installation", async () => {
  let elapsed = 0, reads = 0;
  const result = await waitCapacityControl(
    {
      call(path) {
        assert.equal(path, "/consumer/recovery/capacity/status");
        reads++;
        return { readerInstalled: elapsed >= 300000 };
      },
    },
    { readerInstalled: true },
    {
      maxReads: 24,
      delayMs: 15000,
      sleep: (ms) => {
        elapsed += ms;
        return Promise.resolve();
      },
    },
  );
  assert.equal(result.reads, 21);
  assert.equal(reads, 21);
  assert.equal(elapsed, 300000);
});
