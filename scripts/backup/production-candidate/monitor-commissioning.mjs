import { requireSafe as check } from "./http.mjs";
import {
  createProductionAlertDelivery,
  runProductionMonitorTick,
} from "./monitor-runtime.mjs";

// Fixed two-message sequence, separate from real health and the operational outbox.
export function createMonitorTestOutbox(storage, { now = Date.now } = {}) {
  return {
    prepareAlert: ({ state }) =>
      storage.transaction(async (tx) => {
        check(state === "late" || state === "healthy", "test_state_rejected");
        const record = await tx.get("controlled-test") ?? { stage: "new" };
        if (
          record.stage === "complete" ||
          record.stage === "late_delivered" && state === "late"
        ) return null;
        if (record.event) {
          check(record.event.state === state, "test_previous_delivery_pending");
          return record.event;
        }
        check(
          record.stage === "new" && state === "late" ||
            record.stage === "late_delivered" && state === "healthy",
          "test_sequence_rejected",
        );
        record.event = {
          id: crypto.randomUUID(),
          state,
          observedAt: new Date(now()).toISOString(),
          phase: "pending",
        };
        await tx.put("controlled-test", record);
        return record.event;
      }),
    claimAlert: ({ eventId }) =>
      storage.transaction(async (tx) => {
        const record = await tx.get("controlled-test");
        check(record?.event?.id === eventId, "test_claim_rejected");
        if (record.event.phase !== "pending") return { execute: false };
        record.event.phase = "sending";
        await tx.put("controlled-test", record);
        return { execute: true };
      }),
    ackAlert: ({ eventId, accepted }) =>
      storage.transaction(async (tx) => {
        const record = await tx.get("controlled-test");
        check(
          accepted === true && record?.event?.id === eventId &&
            record.event.phase === "sending",
          "test_ack_rejected",
        );
        record.stage = record.event.state === "late"
          ? "late_delivered"
          : "complete";
        record.event = null;
        await tx.put("controlled-test", record);
        return { acknowledged: true };
      }),
  };
}

export function validateMonitorCommission(env, input, now = Date.now()) {
  check(
    env.MONITOR_MANUAL_ENABLED === "true" &&
      /^[a-f0-9-]{36}$/.test(env.BACKUP_COMMISSIONING_ID ?? "") &&
      input?.operationId === env.BACKUP_COMMISSIONING_ID &&
      Date.parse(env.BACKUP_COMMISSIONING_EXPIRES_AT) > now &&
      Date.parse(env.BACKUP_COMMISSIONING_EXPIRES_AT) <= now + 3600000 &&
      ["inspect", "test"].includes(input.mode),
    "monitor_commissioning_closed",
  );
  if (input.mode === "test") {
    check(
      env.MONITOR_TEST_ENABLED === "true" && env.ALERTS_ENABLED === "true",
      "test_delivery_not_enabled",
    );
  }
}

export async function runMonitorCommission(
  env,
  input,
  { outbox, testOutbox, fetcher, now = Date.now } = {},
) {
  validateMonitorCommission(env, input, now());
  if (input.mode === "inspect") {
    return runProductionMonitorTick(
      { ...env, MONITOR_ENABLED: "true" },
      { outbox, fetcher, now, inspectOnly: true },
    );
  }
  const event = await testOutbox.prepareAlert({ state: input.state });
  if (!event) {
    return { status: "test_already_delivered", alertDelivered: false };
  }
  const claim = await testOutbox.claimAlert({ eventId: event.id });
  if (!claim.execute) {
    return {
      status: "test_delivery_confirmation_pending",
      alertDelivered: false,
    };
  }
  const receipt = await createProductionAlertDelivery(env, {
    controlledTest: true,
  })(event);
  await testOutbox.ackAlert({ eventId: event.id, accepted: receipt.accepted });
  return {
    status: "controlled_test_delivered",
    eventId: event.id,
    alertDelivered: true,
    scheduleEnabled: false,
  };
}
