// Observability only: no network, process, SQL, retry, credential or timer policy.
const phases = new Set([
  "starting_process",
  "waiting_for_output",
  "stdout_started",
  "reading_extensions",
  "reading_schemas",
  "reading_tables",
  "reading_functions",
  "reading_indexes",
  "reading_constraints",
  "reading_triggers",
  "reading_large_objects",
  "dumping_table_data",
  "dumping_large_objects",
  "sequence_values",
]);
const reasons = new Set([
  "native_dump_complete",
  "native_dump_deadline",
  "native_dump_aborted",
  "native_dump_start_failed",
  "native_dump_process_failed",
  "native_dump_size_limit",
  "native_dump_failed",
  "native_dump_format_rejected",
]);
const rules = [
  [/^pg_dump: reading extensions\b/, "reading_extensions"],
  [/^pg_dump: reading schemas\b/, "reading_schemas"],
  [/^pg_dump: reading user-defined tables\b/, "reading_tables"],
  [/^pg_dump: reading user-defined functions\b/, "reading_functions"],
  [/^pg_dump: reading indexes\b/, "reading_indexes"],
  [
    /^pg_dump: reading (?:constraints|check constraints|foreign key constraints)\b/,
    "reading_constraints",
  ],
  [/^pg_dump: reading triggers\b/, "reading_triggers"],
  [/^pg_dump: reading large objects\b/, "reading_large_objects"],
  [/^pg_dump: dumping contents of table /, "dumping_table_data"],
  [
    /^pg_dump: (?:dumping|writing) (?:large objects|BLOBS)\b/,
    "dumping_large_objects",
  ],
  [/^pg_dump: executing SEQUENCE SET /, "sequence_values"],
];
const num = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
const iso = (v) =>
  typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
    Number.isFinite(Date.parse(v))
    ? v
    : null;
const signal = (v) =>
  ["SIGKILL", "SIGTERM", "SIGINT", "SIGPIPE", "SIGABRT"].includes(v) ? v : null;
export const NATIVE_DUMP_TELEMETRY_LIMITS = Object.freeze({
  maxEvents: 64,
  maxEventBytes: 1024,
  stderrPrefixBytes: 192,
  progressIntervalMs: 30000,
});

// Reconstruct the allowlist at every persistence boundary. Never spread errors.
export function sanitizeNativeDumpTelemetry(value) {
  if (
    !value || value.format !== "xfinder-native-dump-telemetry-v1" ||
    !phases.has(value.phase) ||
    !["start", "phase", "progress", "finish"].includes(value.event)
  ) return null;
  return {
    format: "xfinder-native-dump-telemetry-v1",
    event: value.event,
    phase: value.phase,
    phaseSource: ["process_event", "stdout_event", "stderr_category"].includes(
        value.phaseSource,
      )
      ? value.phaseSource
      : null,
    outcome: ["running", "succeeded", "failed"].includes(value.outcome)
      ? value.outcome
      : null,
    reason: reasons.has(value.reason) ? value.reason : null,
    startedAtUTC: iso(value.startedAtUTC),
    observedAtUTC: iso(value.observedAtUTC),
    elapsedMs: num(value.elapsedMs),
    deadlineMs: num(value.deadlineMs),
    stdoutBytes: num(value.stdoutBytes),
    firstStdoutAfterMs: num(value.firstStdoutAfterMs),
    lastStdoutAfterMs: num(value.lastStdoutAfterMs),
    stdoutIdleMs: num(value.stdoutIdleMs),
    lastPhaseAfterMs: num(value.lastPhaseAfterMs),
    phaseAgeMs: num(value.phaseAgeMs),
    exitCode: Number.isInteger(value.exitCode) && value.exitCode >= 0 &&
        value.exitCode <= 255
      ? value.exitCode
      : null,
    signal: signal(value.signal),
    clockValid: value.clockValid === true,
    droppedEvents: num(value.droppedEvents),
    observerFailures: num(value.observerFailures),
  };
}

export function createNativeDumpTelemetry(
  {
    deadlineMs,
    onEvent,
    monotonicNow = () => performance.now(),
    wallNow = Date.now,
  } = {},
) {
  let clockValid = true, started = 0, lastElapsed = 0;
  const readMono = () => {
    try {
      const v = monotonicNow();
      if (Number.isFinite(v) && v >= 0) return v;
    } catch {
      /* A diagnostic clock must never control the process deadline. */
    }
    clockValid = false;
    return started + lastElapsed;
  };
  started = readMono();
  const wall = () => {
    try {
      const v = wallNow();
      if (Number.isFinite(v)) return new Date(v).toISOString();
    } catch { /* Omit an unavailable wall-clock timestamp. */ }
    return null;
  };
  const startedAtUTC = wall();
  let phase = "starting_process",
    phaseSource = "process_event",
    lastPhase = 0,
    bytes = 0,
    first = null,
    last = null,
    outcome = "running",
    reason = null,
    exitCode = null,
    exitSignal = null,
    emitted = 0,
    dropped = 0,
    observerFailures = 0,
    done = false;
  const prefix = new Uint8Array(NATIVE_DUMP_TELEMETRY_LIMITS.stderrPrefixBytes);
  let prefixLength = 0, terminal = null;
  const elapsed = () => {
    const n = Math.round(readMono() - started);
    if (!Number.isSafeInteger(n) || n < lastElapsed) {
      clockValid = false;
      return lastElapsed;
    }
    lastElapsed = n;
    return n;
  };
  const snapshot = (event) => {
    const at = elapsed();
    return sanitizeNativeDumpTelemetry({
      format: "xfinder-native-dump-telemetry-v1",
      event,
      phase,
      phaseSource,
      outcome,
      reason,
      startedAtUTC,
      observedAtUTC: wall(),
      elapsedMs: at,
      deadlineMs: num(deadlineMs),
      stdoutBytes: bytes,
      firstStdoutAfterMs: first,
      lastStdoutAfterMs: last,
      stdoutIdleMs: last === null ? null : Math.max(0, at - last),
      lastPhaseAfterMs: lastPhase,
      phaseAgeMs: Math.max(0, at - lastPhase),
      exitCode,
      signal: exitSignal,
      clockValid,
      droppedEvents: dropped,
      observerFailures,
    });
  };
  const emit = (event) => {
    if (
      event !== "finish" &&
      emitted >= NATIVE_DUMP_TELEMETRY_LIMITS.maxEvents - 1
    ) {
      dropped++;
      return;
    }
    const safe = snapshot(event);
    if (
      JSON.stringify(safe).length > NATIVE_DUMP_TELEMETRY_LIMITS.maxEventBytes
    ) {
      dropped++;
      return;
    }
    emitted++;
    if (typeof onEvent === "function") {
      try {
        const r = onEvent(Object.freeze(safe));
        if (r && typeof r.then === "function") {
          Promise.resolve(r).catch(() => {
            observerFailures++;
          });
        }
      } catch {
        observerFailures++;
      }
    }
  };
  const change = (next, source) => {
    if (done || phase === next) return;
    phase = next;
    phaseSource = source;
    lastPhase = elapsed();
    emit("phase");
  };
  const line = () => {
    const text = new TextDecoder().decode(prefix.subarray(0, prefixLength));
    const found = rules.find(([re]) => re.test(text));
    if (found) change(found[1], "stderr_category");
    prefix.fill(0);
    prefixLength = 0;
  };
  return {
    start: () => {
      if (!done) emit("start");
    },
    spawned: () => change("waiting_for_output", "process_event"),
    stdout(count) {
      if (done || !Number.isSafeInteger(count) || count <= 0) return;
      const at = elapsed();
      bytes = Math.min(Number.MAX_SAFE_INTEGER, bytes + count);
      if (first === null) {
        first = at;
        last = at;
        if (phaseSource !== "stderr_category") {
          change("stdout_started", "stdout_event");
        } else emit("progress");
      }
      last = at;
    },
    stderr(chunk) {
      if (done || !(chunk instanceof Uint8Array)) return;
      for (const byte of chunk) {
        if (byte === 10) line();
        else if (prefixLength < prefix.length) prefix[prefixLength++] = byte;
      }
    },
    sample: () => {
      if (!done) emit("progress");
    },
    exited(code, sig) {
      exitCode = code;
      exitSignal = signal(sig);
    },
    finish(code) {
      if (!done) {
        line();
        done = true;
        reason = reasons.has(code) ? code : null;
        outcome = code === "native_dump_complete" ? "succeeded" : "failed";
        emit("finish");
        terminal = Object.freeze(snapshot("finish"));
      }
      prefix.fill(0);
      prefixLength = 0;
      return terminal;
    },
    discard() {
      prefix.fill(0);
      prefixLength = 0;
    },
  };
}
