import test from "node:test";
import assert from "node:assert/strict";
import {
  auditR2VersionBindings,
  renderR2VersionBindings,
} from "../r2-version-bindings.mjs";
const fixture = (role = "production") => {
  const activeBindings = [
    {
      name: role === "staging" ? "BACKUP_READER_KEYS" : "BACKUP_EXPORT_CONFIG",
      type: "secret_text",
    },
    { name: "BACKUP_EXPORT_ENABLED", type: "plain_text", text: "false" },
    { name: "FILES", type: "r2_bucket", bucket_name: "synthetic-bucket" },
    { name: "INDEX", type: "kv_namespace", namespace_id: "synthetic-kv" },
  ];
  return {
    role,
    activeVersionId: "11111111-1111-4111-8111-111111111111",
    latestVersionId: "22222222-2222-4222-8222-222222222222",
    activeBindings,
    latestBindings: [...structuredClone(activeBindings), {
      name: "R2_METADATA_ENABLED",
      type: "plain_text",
      text: "false",
    }],
  };
};
test("rollback drift uses explicit active configuration and only strict secret inheritance", () => {
  const input = fixture();
  input.latestBindings.push({
    name: "R2_METADATA_ORIGIN",
    type: "plain_text",
    text: "https://old.invalid",
  });
  const rendered = renderR2VersionBindings(input, {
    R2_METADATA_ENABLED: "false",
    R2_METADATA_ORIGIN: "https://new.invalid",
  });
  assert.deepEqual(rendered.find((b) => b.name === "BACKUP_EXPORT_CONFIG"), {
    name: "BACKUP_EXPORT_CONFIG",
    type: "inherit",
  });
  assert.deepEqual(
    rendered.find((b) => b.name === "FILES"),
    input.activeBindings[2],
  );
  assert.equal(
    rendered.find((b) => b.name === "R2_METADATA_ORIGIN").text,
    "https://new.invalid",
  );
  assert.equal(auditR2VersionBindings(input).changedMetadataNames.length, 2);
});
for (
  const [name, mutate] of [
    ["legacy capture flag", (i) => i.latestBindings[1].text = "true"],
    ["bucket", (i) => i.latestBindings[2].bucket_name = "another-bucket"],
    ["KV namespace", (i) => i.latestBindings[3].namespace_id = "another-kv"],
    [
      "new secret",
      (i) =>
        i.latestBindings.push({ name: "UNEXPECTED_KEY", type: "secret_text" }),
    ],
    ["missing secret", (i) => i.latestBindings.shift()],
    [
      "secret value",
      (i) =>
        i.latestBindings[0].text = "synthetic-secret-must-not-leave-memory",
    ],
    ["open metadata", (i) => i.latestBindings.at(-1).text = "true"],
    [
      "duplicate binding",
      (i) => i.latestBindings.push(structuredClone(i.latestBindings[0])),
    ],
  ]
) {
  test("rejects unreviewed " + name, () => {
    const i = fixture();
    mutate(i);
    assert.throws(() => auditR2VersionBindings(i));
  });
}
test("staging requires unchanged legacy keyring and no installed metadata consumer", () => {
  const i = fixture("staging");
  assert(auditR2VersionBindings(i));
  i.activeBindings.push({
    name: "BACKUP_METADATA_AUTHORITY_KEY",
    type: "secret_text",
  });
  i.latestBindings.push({
    name: "BACKUP_METADATA_AUTHORITY_KEY",
    type: "secret_text",
  });
  assert.throws(() => auditR2VersionBindings(i));
});
test("overrides cannot change capture, source bindings or install secrets", () => {
  for (
    const override of [{ BACKUP_EXPORT_ENABLED: "true" }, {
      FILES: "different",
    }, { BACKUP_EXPORT_CONFIG: "secret" }]
  ) {
    assert.throws(() => renderR2VersionBindings(fixture(), override));
  }
});
