import { requireSafe as check } from "./http.mjs";
const names = [
  "public.get_rum_dashboard_stats()",
  "public.td_sync_reports_after_establishment_moderation()",
];
const fields = [
  "format",
  "secretName",
  "environment",
  "updatedAtUTC",
  "beforeCount",
  "afterCount",
  "removedDefiners",
];
export function nativeProfileFailureEvidence(scope) {
  const p = scope.configurationFix;
  const stamp = Date.parse(p?.updatedAtUTC), from = Date.parse(scope.fromUTC);
  check(
    p && Object.keys(p).length === fields.length &&
      Object.keys(p).every((k) => fields.includes(k)) &&
      p.format === "native-profile-reduction-v1" &&
      p.secretName === "PRODUCTION_BACKUP_INPUT" &&
      p.environment === "backup-production" &&
      p.beforeCount === 14 && p.afterCount === 12 &&
      Array.isArray(p.removedDefiners) && p.removedDefiners.length === 2 &&
      new Set(p.removedDefiners).size === 2 &&
      p.removedDefiners.every((n) => names.includes(n)) &&
      Number.isFinite(stamp) && Number.isFinite(from) && stamp <= from &&
      scope.evidenceCommit === scope.fixedHead,
    "automatic_review_native_configuration_evidence_rejected",
  );
  return structuredClone(p);
}
