import { randomUUID } from "node:crypto";
import { assessProductionBackupHealth } from "./recurring-readiness.mjs";
import { requireSafe as check } from "./http.mjs";
export async function runProductionBackupMonitor(
  {
    coordinator,
    outbox = coordinator,
    readHealth,
    deliverAlert,
    projectRef,
    deliveryEnabled = true,
    now = Date.now,
  },
) {
  check(
    coordinator?.call && typeof readHealth === "function" &&
      typeof deliverAlert === "function",
    "monitor_dependencies_required",
  );
  const at = now();
  let state = "coordinator_unavailable", assessment;
  try {
    const reservation = await coordinator.call("/reserve-monitor", {
      requestId: randomUUID(),
      monthUTC: new Date(at).toISOString().slice(0, 7),
      observedAtUTC: new Date(at).toISOString(),
      reportedMonthSpendUpperMicroUSD: 0,
    });
    state = "budget_blocked";
    if (reservation.execute) {
      try {
        assessment = assessProductionBackupHealth(
          await readHealth(),
          at,
          projectRef,
        );
        state = assessment.state;
      } catch {
        state = "health_unavailable";
      }
    }
    const control = await coordinator.call("/monitor-state", {});
    if (
      reservation.execute &&
      (control.leaseExpired || control.attempt?.phase === "failed")
    ) state = "backup_failed";
    if (control.budget?.month === new Date(at).toISOString().slice(0, 7)) {
      if (control.budget.status === "blocked_before_ceiling") {
        state = "budget_blocked";
      } else if (control.budget.earlyAlertRequired && state === "healthy") {
        state = "budget_attention";
      }
    }
  } catch {
    state = "coordinator_unavailable";
  }
  if (!deliveryEnabled) {
    return {
      status: "monitor_inspected",
      state,
      assessment,
      alertDelivered: false,
      scheduleEnabled: false,
      restorationCertifiedByHealth: false,
    };
  }
  const event = await outbox.call("/prepare-alert", { state });
  if (event) {
    const claim = await outbox.call("/claim-alert", { eventId: event.id });
    if (!claim.execute) {
      return {
        status: "monitor_delivery_confirmation_pending",
        state,
        alertDelivered: false,
        scheduleEnabled: false,
      };
    }
    const receipt = await deliverAlert(event, { idempotencyKey: event.id });
    check(receipt?.accepted === true, "monitor_delivery_not_confirmed");
    await outbox.call("/ack-alert", { eventId: event.id, accepted: true });
  }
  return {
    status: "monitor_checked",
    state,
    assessment,
    alertDelivered: Boolean(event),
    scheduleEnabled: false,
    restorationCertifiedByHealth: false,
  };
}
