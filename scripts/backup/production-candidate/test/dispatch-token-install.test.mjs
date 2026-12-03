import assert from "node:assert/strict";
import { test } from "node:test";
import { installRecoveredDispatchToken } from "../dispatch-token-install.mjs";

for (
  const fail of ["none", "local", "remote", "install", "record", "rollback"]
) {
  test(
    "dispatch escrow/install ordering and uncertain-write rollback: " + fail,
    async () => {
      const calls = [];
      const stage = (name, result) => () => {
        calls.push(name);
        if (
          name === fail || (fail === "rollback" && name === "install")
        ) throw Error("secret material must not escape");
        return result;
      };
      const adapters = {
        assertClosed: stage("closed"),
        destinationEmpty: stage("empty", true),
        sealPending: stage("seal"),
        verify: stage("local", { verified: true }),
        escrowAndRecover: stage("remote", { verified: true }),
        install: stage("install"),
        assertInstalled: stage("readback"),
        record: stage("record"),
        rollbackNewConsumer: stage("rollback"),
      };
      if (fail === "none") {
        const result = await installRecoveredDispatchToken({}, adapters);
        assert(result.installed && result.recovered);
        assert.equal(result.workflowDispatched, false);
        assert(calls.indexOf("seal") < calls.indexOf("local"));
        assert(calls.indexOf("remote") < calls.indexOf("install"));
      } else {
        await assert.rejects(
          installRecoveredDispatchToken({}, adapters),
          (e) => {
            assert(!JSON.stringify(e).includes("secret material"));
            assert(!e.message.includes("secret material"));
            if (["install", "record", "rollback"].includes(fail)) {
              assert.equal(e.proof.newConsumerRemoved, fail !== "rollback");
            } else assert(!calls.includes("install"));
            return true;
          },
        );
      }
    },
  );
}

test("unverified recovery or existing consumer blocks installation", async () => {
  for (const exists of [false, true]) {
    let installs = 0;
    await assert.rejects(installRecoveredDispatchToken({}, {
      assertClosed() {},
      destinationEmpty: () => !exists,
      sealPending() {},
      verify: () => ({ verified: true }),
      escrowAndRecover: () => ({ verified: false }),
      install: () => {
        installs++;
      },
    }));
    assert.equal(installs, 0);
  }
});
