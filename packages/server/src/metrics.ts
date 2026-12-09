import type { GarditReceipt } from "gardit";

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

export class ServerMetricsCollector {
  private readonly authDecisions = new Map<string, number>();
  private readonly finalizations = new Map<string, number>();
  private readonly webhookDeliveries = new Map<string, number>();
  private storeErrors = 0;

  recordReceipt(receipt: GarditReceipt): void {
    if (
      receipt.decision === "COMMITTED" ||
      receipt.decision === "RELEASED" ||
      receipt.decision === "AMBIGUOUS"
    ) {
      const outcome = receipt.decision.toLowerCase();
      this.finalizations.set(outcome, (this.finalizations.get(outcome) ?? 0) + 1);
      return;
    }

    const key = `${receipt.decision}|${receipt.rail}`;
    this.authDecisions.set(key, (this.authDecisions.get(key) ?? 0) + 1);
  }

  recordStoreError(): void {
    this.storeErrors += 1;
  }

  recordWebhookDelivery(status: "success" | "failed" | "dropped"): void {
    this.webhookDeliveries.set(status, (this.webhookDeliveries.get(status) ?? 0) + 1);
  }

  renderPrometheus(gauges: { activeKillSwitches: number; pendingApprovals: number }): string {
    const lines: string[] = [
      "# HELP gardit_authorizations_total Authorization, approval-hold, and block decisions by decision and rail.",
      "# TYPE gardit_authorizations_total counter",
    ];
    for (const [key, count] of this.authDecisions) {
      const sep = key.indexOf("|");
      const decision = key.slice(0, sep);
      const rail = key.slice(sep + 1);
      lines.push(
        `gardit_authorizations_total{decision="${escapeLabel(decision)}",rail="${escapeLabel(rail)}"} ${count}`,
      );
    }

    lines.push(
      "# HELP gardit_finalizations_total Reservation finalization outcomes (committed, released, ambiguous).",
      "# TYPE gardit_finalizations_total counter",
    );
    for (const [outcome, count] of this.finalizations) {
      lines.push(`gardit_finalizations_total{outcome="${escapeLabel(outcome)}"} ${count}`);
    }

    lines.push(
      "# HELP gardit_store_errors_total Fail-closed StoreUnavailableError occurrences.",
      "# TYPE gardit_store_errors_total counter",
      `gardit_store_errors_total ${this.storeErrors}`,
      "# HELP gardit_webhook_deliveries_total Outbound webhook delivery outcomes.",
      "# TYPE gardit_webhook_deliveries_total counter",
    );
    for (const [status, count] of this.webhookDeliveries) {
      lines.push(`gardit_webhook_deliveries_total{status="${escapeLabel(status)}"} ${count}`);
    }
    lines.push(
      "# HELP gardit_kill_switch_active Active Emergency Kill Switches count.",
      "# TYPE gardit_kill_switch_active gauge",
      `gardit_kill_switch_active ${gauges.activeKillSwitches}`,
      "# HELP gardit_pending_approvals Pending human approval challenges count.",
      "# TYPE gardit_pending_approvals gauge",
      `gardit_pending_approvals ${gauges.pendingApprovals}`,
    );

    return `${lines.join("\n")}\n`;
  }
}
