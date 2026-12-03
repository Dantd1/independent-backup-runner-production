import { test } from "node:test";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { createCoordinatorClient } from "../coordinator-client.mjs";

for (
  const code of [
    "b2_capacity_input_scope_rejected",
    "b2_capacity_probe_disabled",
    "b2_capacity_operation_already_recorded",
    "shared_consumption_lease_expired",
  ]
) {
  test("coordinator preserves bounded safe code " + code, async () => {
    const client = createCoordinatorClient({
      url: "https://synthetic.invalid",
      key: Buffer.from("synthetic-hmac-for-local-test-only"),
      fetcher: () =>
        Promise.resolve(
          Response.json({ status: "capacity_operation_blocked", code }, {
            status: 409,
          }),
        ),
    });
    try {
      await assert.rejects(
        client.call("/consumer/recovery/capacity/b2/probe"),
        (e) => e.remoteStatus === 409 && e.remoteCode === code,
      );
    } finally {
      client.close();
    }
  });
}
for (
  const code of [
    "provider response contains private material",
    "https://invalid/",
    "x".repeat(101),
  ]
) {
  test("coordinator suppresses unsafe remote code", async () => {
    const client = createCoordinatorClient({
      url: "https://synthetic.invalid",
      key: Buffer.from("synthetic-hmac-for-local-test-only"),
      fetcher: () => Promise.resolve(Response.json({ code }, { status: 409 })),
    });
    try {
      await assert.rejects(
        client.call("/consumer/recovery/capacity/b2/probe"),
        (e) => e.remoteStatus === 409 && e.remoteCode === undefined,
      );
    } finally {
      client.close();
    }
  });
}
