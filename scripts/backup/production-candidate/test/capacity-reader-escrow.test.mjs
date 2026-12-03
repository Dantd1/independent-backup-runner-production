import { test } from "node:test";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import * as age from "age-encryption";
import { networkFixture } from "./network-fixture.mjs";
import { escrowCapacityReader } from "../capacity-reader-escrow.mjs";

for (const credential of ["capacity-reader", "github-dispatch"]) {
  for (const fail of [false, true]) {
    test(
      "reader escrow verifies pinned ciphertext/retention and closes ledger: corrupt=" +
        fail + ":" + credential,
      async () => {
        const f = await networkFixture();
        let closed = 0, reserved = 0;
        const identity = await age.generateX25519Identity(),
          enc = new age.Encrypter();
        enc.addRecipient(await age.identityToRecipient(identity));
        const cipher = Buffer.from(
          await enc.encrypt("synthetic reader capsule"),
        );
        const authority = {
          reserve: (input) => {
            reserved++;
            return {
              execute: true,
              grant: { ...input, issuedAt: f.now, expiresAt: f.now + 600000 },
            };
          },
          assertLive: () => ({ live: true }),
          close: () => {
            closed++;
            return { closed: true };
          },
        };
        try {
          const action = escrowCapacityReader({
            config: f.config,
            keys: f.keys,
            cipher,
            operationId: "synthetic-reader-escrow",
            accountReference: "synthetic",
            credential,
          }, {
            authority,
            fetcher: f.fetcher,
            now: () => f.now,
            onUploaded: () => {
              if (fail) f.state.mode = "corrupt";
            },
            verifyRecovered: async (bytes) => {
              const dec = new age.Decrypter();
              dec.addIdentity(identity);
              assert.equal(
                await dec.decrypt(bytes, "text"),
                "synthetic reader capsule",
              );
              return { verified: true };
            },
          });
          if (fail) await assert.rejects(action);
          else {
            const r = await action;
            assert.equal(r.executed, true);
            assert.equal(r.value.independentReaderUsed, true);
            assert.equal(r.value.retentionVerified, true);
            assert.equal(
              r.value.target.name,
              credential === "github-dispatch"
                ? "production/recovery/dispatch-pat-20261129/github-dispatch.age"
                : "production/recovery/capacity-reader-20261129/cloudflare-capacity-reader.age",
            );
            assert(!Object.hasOwn(r.value.target, "sha1"));
          }
          assert.equal(reserved, 1);
          assert.equal(closed, 1);
          assert.equal(f.state.sourceRequests, 0);
          assert.equal(f.state.uploads, 1);
        } finally {
          cipher.fill(0);
          await f.close();
        }
      },
    );
  }
}

test("budget refusal prevents escrow network and uploads", async () => {
  let calls = 0;
  const result = await escrowCapacityReader({
    config: {},
    keys: {},
    cipher: Buffer.from("age-encryption.org/v1\nsynthetic"),
    operationId: "synthetic-reader-denied",
    accountReference: "synthetic",
  }, {
    authority: {
      reserve: () => ({ execute: false, status: "blocked_before_ceiling" }),
      assertLive: () => ({ live: false }),
      close: () => ({ closed: true }),
    },
    fetcher: () => {
      calls++;
    },
    verifyRecovered: () => ({ verified: true }),
  });
  assert.equal(result.executed, false);
  assert.equal(calls, 0);
});

test("escrow rejects an unapproved destination before ledger or network", async () => {
  let called = false;
  await assert.rejects(
    escrowCapacityReader({
      cipher: Buffer.from("synthetic ciphertext"),
      credential: "../../unapproved",
    }, {
      authority: {
        reserve: () => {
          called = true;
        },
      },
      fetcher: () => {
        called = true;
      },
      verifyRecovered: () => ({ verified: true }),
    }),
    /credential_escrow_target_rejected/,
  );
  assert.equal(called, false);
});
