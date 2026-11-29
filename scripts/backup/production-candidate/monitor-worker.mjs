import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createMonitorOutbox } from "./monitor-outbox.mjs";
import { runProductionMonitorTick } from "./monitor-runtime.mjs";
import {
  createMonitorTestOutbox,
  runMonitorCommission,
  validateMonitorCommission,
} from "./monitor-commissioning.mjs";
export class BackupMonitorState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.outbox = createMonitorOutbox(ctx.storage);
    this.testOutbox = createMonitorTestOutbox(ctx.storage);
  }
  prepareAlert(input) {
    return this.outbox.prepareAlert(input);
  }
  claimAlert(input) {
    return this.outbox.claimAlert(input);
  }
  ackAlert(input) {
    return this.outbox.ackAlert(input);
  }
  prepareTestAlert(input) {
    return this.testOutbox.prepareAlert(input);
  }
  claimTestAlert(input) {
    return this.testOutbox.claimAlert(input);
  }
  ackTestAlert(input) {
    return this.testOutbox.ackAlert(input);
  }
}
// Service-binding RPC only. The default HTTP handler remains 404.
export class MonitorCommissioning extends WorkerEntrypoint {
  check(input) {
    validateMonitorCommission(this.env, input);
    const live = this.env.MONITOR_DELIVERY.getByName(
      "production-backup-alerts",
    );
    const test = this.env.MONITOR_DELIVERY.getByName(
      "controlled-test-" + input.operationId,
    );
    const methods = {
      "/prepare-alert": "prepareAlert",
      "/claim-alert": "claimAlert",
      "/ack-alert": "ackAlert",
    };
    return runMonitorCommission(this.env, input, {
      outbox: { call: (route, value) => live[methods[route]](value) },
      testOutbox: {
        prepareAlert: (value) => test.prepareTestAlert(value),
        claimAlert: (value) => test.claimTestAlert(value),
        ackAlert: (value) => test.ackTestAlert(value),
      },
    });
  }
}
export default {
  fetch() {
    return new Response("No public monitor control endpoint", { status: 404 });
  },
  async scheduled(_event, env) {
    if (env.MONITOR_ENABLED !== "true") {
      return { status: "production_monitor_disabled" };
    }
    const stub = env.MONITOR_DELIVERY.getByName("production-backup-alerts");
    const methods = {
      "/prepare-alert": "prepareAlert",
      "/claim-alert": "claimAlert",
      "/ack-alert": "ackAlert",
    };
    const result = await runProductionMonitorTick(env, {
      outbox: { call: (path, input) => stub[methods[path]](input) },
    });
    // Scheduled return values are not an operator-facing delivery receipt.
    console.info(
      JSON.stringify({
        event: "production_backup_monitor",
        status: result.status,
        state: result.state,
      }),
    );
    if (result.status === "monitor_delivery_confirmation_pending") {
      throw Error("monitor_delivery_confirmation_pending");
    }
    return result;
  },
};
