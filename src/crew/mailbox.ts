import { FileAgentMailboxStore } from "@future-agi/omega-core";
import type { AgentMailboxDelivery, AgentReference } from "@future-agi/omega-core";
import type { DriftCase } from "../domain/types.ts";

export const WATCHMAN: AgentReference = { kind: "agent", id: "watchman" };
export const CASE_WORKER: AgentReference = { kind: "agent", id: "case-worker" };

const objectiveOf = (night: string): string => `Night shift ${night}: settle config drift`;

/** Retcon's view of the Omega agent mailbox: one session per night, one delegation per drift case. */
export class CaseMailbox {
  private readonly store: FileAgentMailboxStore;
  private readonly clock: () => Date;

  constructor(file: string, clock: () => Date = () => new Date()) {
    this.store = new FileAgentMailboxStore(file);
    this.clock = clock;
  }

  async open(night: string): Promise<string> {
    const objective = objectiveOf(night);
    const open = await this.store.listSessions({ status: "open" });
    const existing = open.find((s) => s.objective === objective);
    if (existing) return existing.id;
    const session = await this.store.saveSession({
      objective,
      createdAt: this.clock().toISOString(),
      participants: [
        { endpoint: WATCHMAN, role: "main" },
        { endpoint: CASE_WORKER, role: "worker" },
      ],
    });
    return session.id;
  }

  async deliver(sessionId: string, c: DriftCase): Promise<{ deliveryId: string; duplicate: boolean }> {
    const found = await this.store.listDeliveries({ sessionId, threadId: c.caseId, includeExpired: true });
    if (found.length > 0) return { deliveryId: found[0].id, duplicate: true };
    const delivery = await this.store.appendDelivery({
      sessionId,
      threadId: c.caseId,
      createdAt: this.clock().toISOString(),
      message: {
        from: WATCHMAN,
        to: CASE_WORKER,
        intent: "delegation",
        content: JSON.stringify(c),
        contentSummary: `${c.kind} ${c.ref.kind}/${c.ref.name} (${c.caseId})`,
        timestamp: this.clock().toISOString(),
      },
    });
    return { deliveryId: delivery.id, duplicate: false };
  }

  async claim(sessionId: string, workerId: string, leaseMs: number): Promise<{ deliveryId: string; c: DriftCase } | null> {
    const filter = { sessionId, toId: CASE_WORKER.id, intent: "delegation" as const };
    const claimer = { id: workerId, kind: "agent" as const };
    const delivery = await this.store.claimNextDelivery(filter, claimer, { leaseMs, now: this.clock().toISOString() });
    if (!delivery) return null;
    return { deliveryId: delivery.id, c: JSON.parse(delivery.message.content as string) as DriftCase };
  }

  async ack(deliveryId: string, outcome: { status: "handled" | "failed"; summary: string; evidenceRefs: string[] }): Promise<void> {
    const delivery: AgentMailboxDelivery | undefined = await this.store.getDelivery(deliveryId);
    if (!delivery) throw new Error(`unknown delivery ${deliveryId}`);
    await this.store.acknowledgeDelivery(deliveryId, {
      status: outcome.status,
      by: delivery.claimedBy ?? CASE_WORKER,
      at: this.clock().toISOString(),
      summary: outcome.summary,
      evidenceRefs: outcome.evidenceRefs,
    });
  }

  /** Deliveries that were claimed and not yet acknowledged. */
  async inFlight(sessionId: string): Promise<string[]> {
    const claimed = await this.store.listDeliveries({ sessionId, statuses: ["claimed"] });
    return claimed.map((d) => d.threadId ?? d.id);
  }

  /** The delivery that carries a case, whatever its status. */
  async deliveryOf(sessionId: string, caseId: string): Promise<string | null> {
    const found = await this.store.listDeliveries({ sessionId, threadId: caseId, includeExpired: true });
    return found.length > 0 ? found[0].id : null;
  }

  async caseById(sessionId: string, caseId: string): Promise<DriftCase | null> {
    const found = await this.store.listDeliveries({ sessionId, threadId: caseId, includeExpired: true });
    return found.length > 0 ? (JSON.parse(found[0].message.content as string) as DriftCase) : null;
  }

  async pending(sessionId: string): Promise<number> {
    const open = await this.store.listDeliveries({ sessionId, statuses: ["queued", "claimed"] });
    return open.length;
  }
}
