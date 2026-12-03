import { requireMetadata as check } from "./r2-metadata-protocol.mjs";

const reviewed = new WeakSet();
const metadataNames = {
  coordinator: [
    "R2_METADATA_COORDINATION_ENABLED",
    "R2_METADATA_RESOURCES_JSON",
  ],
  production: ["R2_METADATA_ENABLED", "R2_METADATA_ORIGIN"],
  staging: [
    "R2_METADATA_ENABLED",
    "R2_METADATA_ORIGIN",
    "BACKUP_METADATA_AUTHORITY_URL",
    "BACKUP_METADATA_AUTHORITY_EXPIRES_AT",
  ],
};
const stable = (value) => {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((k) => [k, stable(value[k])]),
    );
  }
  return value;
};
const equal = (a, b) => JSON.stringify(stable(a)) === JSON.stringify(stable(b));
function bindingsMap(bindings) {
  check(Array.isArray(bindings), "r2_version_bindings_required");
  const map = new Map();
  for (const b of bindings) {
    check(
      /^[A-Z][A-Z0-9_]{0,100}$/.test(b?.name ?? "") && !map.has(b.name) &&
        [
          "plain_text",
          "secret_text",
          "r2_bucket",
          "kv_namespace",
          "durable_object_namespace",
          "service",
        ].includes(b.type),
      "r2_version_binding_rejected",
    );
    // Version metadata must never export a secret value, even into a receipt.
    check(
      b.type !== "secret_text" ||
        Object.keys(b).every((k) => k === "name" || k === "type"),
      "r2_version_secret_value_rejected",
    );
    map.set(b.name, b);
  }
  return map;
}

export function auditR2VersionBindings({
  role,
  activeVersionId,
  latestVersionId,
  activeBindings,
  latestBindings,
}) {
  check(
    Object.hasOwn(metadataNames, role) &&
      [activeVersionId, latestVersionId].every((id) =>
        /^[a-f0-9-]{36}$/.test(id ?? "")
      ),
    "r2_version_identity_required",
  );
  const active = bindingsMap(activeBindings),
    latest = bindingsMap(latestBindings);
  const changedMetadataNames = [];
  for (const name of new Set([...active.keys(), ...latest.keys()])) {
    const a = active.get(name), b = latest.get(name);
    if (equal(a, b)) continue;
    check(
      metadataNames[role].includes(name) &&
        (!a || a.type === "plain_text") && (!b || b.type === "plain_text"),
      "r2_version_unreviewed_binding_drift",
    );
    changedMetadataNames.push(name);
  }
  for (const map of [active, latest]) {
    for (
      const name of metadataNames[role].filter((n) => n.endsWith("ENABLED"))
    ) {
      check(
        !map.has(name) || map.get(name).text === "false",
        "r2_version_metadata_gate_open",
      );
    }
    if (role === "staging") {
      check(
        map.get("BACKUP_READER_KEYS")?.type === "secret_text" &&
          !map.has("BACKUP_METADATA_AUTHORITY_KEY"),
        "r2_version_staging_keyring_or_consumer_changed",
      );
    }
  }
  const proof = Object.freeze({
    format: "r2-version-bindings-audit-v1",
    role,
    activeVersionId,
    latestVersionId,
    strategy: "active-config-and-strict-latest-secrets",
    changedMetadataNames: Object.freeze(changedMetadataNames.sort()),
    // Only provider names, never secret values or hashes/fingerprints.
    secretBindingNames: Object.freeze(
      activeBindings.filter((b) => b.type === "secret_text").map((b) => b.name)
        .sort(),
    ),
  });
  reviewed.add(proof);
  return proof;
}

export function isReviewedR2VersionAudit(proof, role, activeId, latestId) {
  return reviewed.has(proof) && proof.role === role &&
    proof.activeVersionId === activeId && proof.latestVersionId === latestId;
}

export function renderR2VersionBindings(input, overrides) {
  auditR2VersionBindings(input);
  check(
    overrides &&
      Object.entries(overrides).every(([name, text]) =>
        metadataNames[input.role].includes(name) && typeof text === "string"
      ),
    "r2_version_override_scope_rejected",
  );
  return [
    ...input.activeBindings.filter((b) => !Object.hasOwn(overrides, b.name))
      .map((b) =>
        b.type === "secret_text"
          ? { name: b.name, type: "inherit" }
          : structuredClone(b)
      ),
    ...Object.entries(overrides).map(([name, text]) => ({
      name,
      type: "plain_text",
      text,
    })),
  ];
}
