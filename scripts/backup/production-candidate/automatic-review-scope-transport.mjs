import { createHash } from "node:crypto";
import { requireSafe as check } from "./http.mjs";

// Transport only. The reconstructed scope still passes every existing proof,
// identity, reason, window and closed-control validator in the reviewer.
export const REVIEW_SCOPE_ROOT = "AUTOMATIC_FAILURE_REVIEW_JSON";
export const REVIEW_SCOPE_PART_BYTES = 4096;
export const REVIEW_SCOPE_MAX_PARTS = 4;
// Conservative decimal interpretation of the documented 5 KB variable limit.
export const REVIEW_VARIABLE_MAX_BYTES = 5000;
export const REVIEW_SCOPE_FORMAT = "automatic-review-scope-parts-v1";
const prefix = REVIEW_SCOPE_ROOT + "_PART_";
const names = Object.freeze(
  Array.from({ length: REVIEW_SCOPE_MAX_PARTS }, (_, i) => prefix + (i + 1)),
);
const bytes = (s) => new TextEncoder().encode(s).byteLength;
const digest = (s) => createHash("sha256").update(s, "utf8").digest("hex");
const invalid = () => check(false, "automatic_review_scope_transport_rejected");
const exact = (v, fields) =>
  v && typeof v === "object" && !Array.isArray(v) &&
  Object.keys(v).length === fields.length &&
  fields.every((k) => Object.hasOwn(v, k));

export function emptyReviewScopeBindings() {
  return Object.fromEntries([REVIEW_SCOPE_ROOT, ...names].map((k) => [k, ""]));
}

export function validateReviewPlainTextBindings(
  bindings,
  { workersPlan = "free" } = {},
) {
  check(
    ["free", "paid"].includes(workersPlan),
    "review_variable_plan_required",
  );
  check(Array.isArray(bindings), "review_bindings_required");
  check(
    new Set(bindings.map((b) => b.name)).size === bindings.length,
    "review_binding_names_duplicated",
  );
  const vars = bindings.filter((b) =>
    ["plain_text", "secret_text", "json"].includes(b.type)
  );
  const maximumVariables = workersPlan === "paid" ? 128 : 64;
  const diagnostic = {
    workersPlan,
    maximumVariables,
    variables: vars.length,
    plainText: vars.filter((b) => b.type === "plain_text").length,
    secretSlots: vars.filter((b) => b.type === "secret_text").length,
    json: vars.filter((b) => b.type === "json").length,
    maximumVariableBytes: REVIEW_VARIABLE_MAX_BYTES,
  };
  if (vars.length > maximumVariables) {
    throw Object.assign(Error("review_variable_count_limit"), {
      safeCode: "review_variable_count_limit",
      bindingDiagnostic: diagnostic,
    });
  }
  for (const b of vars) {
    // Secrets are inherited. Never read, serialize or derive their values.
    if (b.type === "secret_text") continue;
    const value = b.type === "json" ? JSON.stringify(b.json) : b.text;
    check(
      typeof value === "string" && bytes(value) <= REVIEW_VARIABLE_MAX_BYTES,
      "review_variable_size_limit",
    );
  }
  return diagnostic;
}

// The input contains provider metadata only. An unknown plan remains Free.
// Retain secret binding objects by reference; never clone or inspect their values.
export function preflightReviewBindingPatches(bindings, patches, options = {}) {
  check(Array.isArray(bindings), "review_bindings_required");
  check(
    new Set(bindings.map((b) => b.name)).size === bindings.length,
    "review_binding_names_duplicated",
  );
  check(
    Array.isArray(patches) && patches.length > 0,
    "review_binding_patches_required",
  );
  return patches.map((patch) => {
    check(
      patch && typeof patch === "object" && !Array.isArray(patch),
      "review_binding_patch_required",
    );
    const next = new Map(bindings.map((b) => [b.name, b]));
    for (const [name, text] of Object.entries(patch)) {
      check(typeof text === "string", "review_variable_size_limit");
      check(
        next.get(name)?.type !== "secret_text",
        "review_secret_binding_override_denied",
      );
      next.set(name, { name, type: "plain_text", text });
    }
    return validateReviewPlainTextBindings([...next.values()], options);
  });
}

export function reviewScopeBindingPatch(scope) {
  const raw = JSON.stringify(scope);
  check(typeof raw === "string", "automatic_review_scope_required");
  const size = bytes(raw), patch = emptyReviewScopeBindings();
  check(
    size <= REVIEW_SCOPE_MAX_PARTS * REVIEW_SCOPE_PART_BYTES,
    "automatic_review_scope_transport_size_limit",
  );
  if (size <= REVIEW_SCOPE_PART_BYTES) {
    patch[REVIEW_SCOPE_ROOT] = raw;
    return patch;
  }
  const parts = [];
  let part = "", length = 0;
  // Split code points, never bytes or UTF-16 surrogate pairs.
  for (const point of raw) {
    const n = bytes(point);
    if (length + n > REVIEW_SCOPE_PART_BYTES) {
      parts.push(part);
      part = "";
      length = 0;
    }
    part += point;
    length += n;
  }
  if (part) parts.push(part);
  check(
    parts.length <= REVIEW_SCOPE_MAX_PARTS,
    "automatic_review_scope_transport_size_limit",
  );
  patch[REVIEW_SCOPE_ROOT] = JSON.stringify({
    format: REVIEW_SCOPE_FORMAT,
    parts: parts.length,
    bytes: size,
    sha256: digest(raw),
  });
  parts.forEach((p, i) => patch[names[i]] = p);
  return patch;
}

export function readReviewScope(env) {
  const raw = env[REVIEW_SCOPE_ROOT];
  check(
    typeof raw === "string" && raw.length > 0,
    "automatic_review_scope_required",
  );
  check(bytes(raw) <= REVIEW_VARIABLE_MAX_BYTES, "review_variable_size_limit");
  if (
    Object.keys(env).some((k) => k.startsWith(prefix) && !names.includes(k))
  ) invalid();
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    check(false, "automatic_review_scope_required");
  }
  if (value?.format !== REVIEW_SCOPE_FORMAT) {
    if (names.some((k) => env[k] !== undefined && env[k] !== "")) invalid();
    return value;
  }
  if (
    !exact(value, ["format", "parts", "bytes", "sha256"]) ||
    !Number.isInteger(value.parts) || value.parts < 2 ||
    value.parts > REVIEW_SCOPE_MAX_PARTS ||
    !Number.isInteger(value.bytes) || value.bytes <= REVIEW_SCOPE_PART_BYTES ||
    value.bytes > REVIEW_SCOPE_MAX_PARTS * REVIEW_SCOPE_PART_BYTES ||
    !/^[a-f0-9]{64}$/.test(value.sha256 ?? "")
  ) invalid();
  const parts = names.slice(0, value.parts).map((name) => env[name]);
  if (
    parts.some((p) =>
      typeof p !== "string" || !p.length || bytes(p) > REVIEW_SCOPE_PART_BYTES
    ) ||
    names.slice(value.parts).some((k) => env[k] !== undefined && env[k] !== "")
  ) invalid();
  const full = parts.join("");
  if (bytes(full) !== value.bytes || digest(full) !== value.sha256) invalid();
  try {
    return JSON.parse(full);
  } catch {
    invalid();
  }
}
