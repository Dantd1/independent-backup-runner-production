import { test } from "node:test";
import assert from "node:assert/strict";
import { installB2CapacityAccess } from "../b2-capacity-access-install.mjs";

for (
  const failure of [
    "none",
    "issuer",
    "inventory",
    "recover",
    "install",
    "record",
    "remove",
    "revoke",
  ]
) {
  test(
    "B2 capacity creation, seal, recovery and rollback: " + failure,
    async () => {
      const calls = [];
      const f = (name, value) => () => {
        calls.push(name);
        if (
          name === failure ||
          (["remove", "revoke"].includes(failure) && name === "install")
        ) throw Error("untrusted secret error");
        return value;
      };
      const a = {
        preflight: f("preflight"),
        issue: f("issue", { keyId: "new-id" }),
        seal: f("seal"),
        validateIssuer: f("issuer"),
        inventory: f("inventory", {
          inventoryComplete: true,
          fileBodiesRead: false,
        }),
        escrowAndRecover: f("recover", { identityVerified: true }),
        assertClosed: f("closed"),
        install: f("install"),
        readBack: f("readback"),
        record: f("record"),
        removeNewConsumer: f("remove"),
        revoke: f("revoke"),
      };
      if (failure === "none") {
        const r = await installB2CapacityAccess(a);
        assert(r.installed && r.recovered && r.inventoryVerified);
        assert(calls.indexOf("seal") < calls.indexOf("issuer"));
        assert(calls.indexOf("recover") < calls.indexOf("install"));
        assert(!calls.includes("revoke"));
      } else {
        await assert.rejects(installB2CapacityAccess(a), (e) => {
          assert(!JSON.stringify(e).includes("untrusted secret"));
          assert.equal(e.proof.newKeyRevoked, failure !== "revoke");
          if (
            ["install", "record", "remove", "revoke"].includes(failure)
          ) assert.equal(e.proof.newConsumerRemoved, failure !== "remove");
          else assert(!calls.includes("install"));
          return true;
        });
        assert.equal(calls.filter((c) => c === "issue").length, 1);
      }
    },
  );
}
