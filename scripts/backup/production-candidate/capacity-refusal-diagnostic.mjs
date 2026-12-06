import { safeGitHubResponseDiagnostic } from "./github-response-diagnostic.mjs";
// Operational metadata only. Never returns raw storage records or error bodies.
const code = (v) =>
  typeof v === "string" && /^[a-z][a-z0-9_]{0,99}$/.test(v)
    ? v
    : "unrecognized";
const operation = (v) =>
  typeof v === "string" && /^capacity-auto-[0-9]{7,13}$/.test(v) ? v : null;
const stamp = (v, at) =>
  Number.isSafeInteger(v) && v >= 0 && v <= at
    ? new Date(v).toISOString()
    : null;
const source = (v) =>
  ["b2", "supabase", "github", "cloudflare"].includes(v) ? v : null;
function refusal(v, at) {
  if (!v) return { present: false };
  const d = v.sourceDiagnostic;
  return {
    present: true,
    code: code(v.code),
    operationId: operation(v.operationId),
    atUTC: stamp(v.at, at),
    source: source(d?.source),
    ...(d?.source === "github" && safeGitHubResponseDiagnostic(d.github)
      ? { github: safeGitHubResponseDiagnostic(d.github) }
      : {}),
    httpStatus: Number.isInteger(d?.httpStatus) && d.httpStatus >= 100 &&
        d.httpStatus <= 599
      ? d.httpStatus
      : null,
  };
}
export async function readCapacityRefusalDiagnostic(
  storage,
  validationCode,
  at,
) {
  const [block, lastRefusal, problem, active] = await Promise.all([
    storage.get("capacity/blocked"),
    storage.get("automatic-renewal/last-refusal"),
    storage.get("automatic/problem"),
    storage.get("automatic-renewal/active"),
  ]);
  const activeId = operation(active);
  const record = activeId
    ? await storage.get("automatic-renewal/operation/" + activeId)
    : undefined;
  return {
    observedAtUTC: new Date(at).toISOString(),
    validationCode: validationCode === null ? null : code(validationCode),
    block: refusal(block, at),
    lastRefusal: refusal(lastRefusal, at),
    automaticProblem: refusal(problem, at),
    activeRenewal: {
      present: active !== undefined && active !== null,
      operationId: activeId,
      phase: ["running", "failed", "complete"].includes(record?.phase)
        ? record.phase
        : null,
      source: source(record?.source),
      failure: refusal(record, at),
    },
    stateChanged: false,
    renewed: false,
    captureTriggered: false,
  };
}
