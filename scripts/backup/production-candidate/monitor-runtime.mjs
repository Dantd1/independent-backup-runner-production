import { createCoordinatorClient } from "./coordinator-client.mjs";
import { Buffer } from "node:buffer";
import { createB2ProductionHealthReader } from "./b2.mjs";
import { runProductionBackupMonitor } from "./recurring-monitor.mjs";
import { requireSafe as check } from "./http.mjs";
import { MONITOR_STATES } from "./monitor-outbox.mjs";

export function createProductionAlertDelivery(
  env,
  { controlledTest = false } = {},
) {
  check(
    env.ALERTS_ENABLED === "true" &&
      typeof env.BACKUP_ALERT_EMAIL?.send === "function",
    "production_alerts_disabled",
  );
  return async (event) => {
    check(
      env.ALERTS_ENABLED === "true" &&
        typeof env.BACKUP_ALERT_EMAIL?.send === "function",
      "production_alerts_disabled",
    );
    check(
      MONITOR_STATES.includes(event.state) &&
        /^[a-f0-9-]{36}$/.test(event.id) &&
        Number.isFinite(Date.parse(event.observedAt)),
      "production_alert_event_rejected",
    );
    const subject = controlledTest
      ? event.state === "healthy"
        ? "XFinder producao — teste controlado de recuperacao do backup"
        : "XFinder producao — teste controlado de atraso do backup"
      : event.state === "healthy"
      ? "XFinder producao — backup recuperado"
      : "XFinder producao — backup requer atencao";
    const text =
      (controlledTest
        ? "Ensaio controlado de comissionamento. Nenhum incidente real foi provocado; a aplicação de produção não foi alterada.\n"
        : "") +
      `Monitor independente de producao. Estado: ${event.state}. Verificacao UTC: ${event.observedAt}. Evento: ${event.id}.\nConfira o executor e o destino privado. Nao envie senhas. RTO de quatro horas permanece meta nao certificada.`;
    const result = await env.BACKUP_ALERT_EMAIL.send({
      from: "monitor@xfindersites.fun",
      to: "abuse@xfindersites.fun",
      subject,
      text,
      html: "<p>" + text.replaceAll("\n", "<br>") + "</p>",
    });
    check(
      typeof result?.messageId === "string" && result.messageId.length > 0,
      "production_alert_delivery_not_confirmed",
    );
    return { accepted: true };
  };
}

export async function runProductionMonitorTick(
  env,
  { fetcher = fetch, now = Date.now, outbox, inspectOnly = false } = {},
) {
  if (env.MONITOR_ENABLED !== "true") {
    return { status: "production_monitor_disabled", scheduleEnabled: false };
  }
  let coordinator, reader, key, healthKey;
  try {
    const { config, healthReader } = JSON.parse(env.BACKUP_MONITOR_CONFIG);
    check(outbox?.call, "independent_monitor_outbox_required");
    check(
      env.COORDINATOR_URL === config.observed.leaseAuthorityOrigin,
      "monitor_coordinator_binding_rejected",
    );
    key = Buffer.from(env.COORDINATOR_MONITOR_KEY || "");
    healthKey = Buffer.from(env.PRODUCTION_HEALTH_B2_READER || "");
    coordinator = createCoordinatorClient({
      url: env.COORDINATOR_URL,
      key,
      fetcher,
      now,
    });
    return await runProductionBackupMonitor({
      coordinator,
      outbox,
      projectRef: config.anchors.production.projectRef,
      readHealth: () => {
        reader ??= createB2ProductionHealthReader(config, healthReader, {
          keys: { Reader: healthKey },
          fetcher,
          now,
          timeoutMs: 15000,
        });
        return reader.readHealth();
      },
      deliverAlert: inspectOnly || env.ALERTS_ENABLED !== "true"
        ? () => {
          throw Error("production_alerts_disabled");
        }
        : createProductionAlertDelivery(env),
      deliveryEnabled: !inspectOnly && env.ALERTS_ENABLED === "true",
      now,
    });
  } finally {
    key?.fill(0);
    healthKey?.fill(0);
    reader?.close();
    coordinator?.close();
  }
}
