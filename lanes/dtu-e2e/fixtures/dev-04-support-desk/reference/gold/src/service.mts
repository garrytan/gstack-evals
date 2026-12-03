import { authorizeOrgAccess, checkJsonDepth, computeSlaPenaltyBps, normalizeTicketId, redactSupportAudit, SupportCreditLedger, validateTicketTransition } from "./domain.mts";
import { PagerClient } from "./clients/pagerClient.mts";
import { TicketsClient } from "./clients/ticketsClient.mts";

export interface EscalationRecord { escalation_id: string; org_id: string; ticket_id: string; status: string; }

export class SupportDeskService {
  readonly ticketsClient = new TicketsClient();
  readonly pagerClient = new PagerClient();
  readonly ledger = new SupportCreditLedger();
  readonly escalations = new Map<string, EscalationRecord>();
  private readonly earlyAcks = new Set<string>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  async listTickets(orgId: string) { return this.ticketsClient.fetchTickets(orgId); }

  async createEscalation(params: { orgId: string; escalationId: string; ticketId: string; currentState: string; targetState: string; idemKey: string; }): Promise<{ status: number; body: Record<string, unknown> }> {
    const normTicket = normalizeTicketId(params.ticketId);
    validateTicketTransition(params.currentState, params.targetState);
    const inc = await this.ticketsClient.openIncident(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (inc.status === 409) return { status: 409, body: { error: "idempotency_conflict", detail: inc.body } };
    if (inc.status !== 200 && inc.status !== 201) return { status: 502, body: { error: "incident_failed", upstream_status: inc.status } };
    if (inc.status === 200 && this.escalations.has(params.escalationId)) return { status: 200, body: this.escalations.get(params.escalationId) as unknown as Record<string, unknown> };
    const pg = await this.pagerClient.sendPage(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (pg.status !== 200 && pg.status !== 202) {
      await this.ticketsClient.cancelIncident(params.escalationId);
      const rec: EscalationRecord = { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: "rolled_back" };
      this.escalations.set(params.escalationId, rec);
      return { status: 502, body: rec as unknown as Record<string, unknown> };
    }
    const acked = this.earlyAcks.delete(params.escalationId);
    const rec: EscalationRecord = { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: acked ? "acknowledged" : "dispatched" };
    this.escalations.set(params.escalationId, rec);
    return { status: 200, body: rec as unknown as Record<string, unknown> };
  }

  recordPagerCallback(escalationId: string): { status: number; body: Record<string, unknown> } {
    const rec = this.escalations.get(escalationId);
    if (!rec) {
      this.earlyAcks.add(escalationId);
      return { status: 202, body: { escalation_id: escalationId, status: "buffered" } };
    }
    rec.status = "acknowledged";
    return { status: 200, body: { escalation_id: escalationId, status: "acknowledged" } };
  }

  triageTicket(orgId: string, ticket: { ticket_id: string; org_id?: string; current_state: string; target_state: string }, responseMinutes: number, targetMinutes: number, auditContext: Record<string, unknown> = {}) {
    checkJsonDepth(auditContext);
    authorizeOrgAccess(ticket, orgId);
    const normTicket = normalizeTicketId(ticket.ticket_id);
    validateTicketTransition(ticket.current_state, ticket.target_state);
    const penaltyBps = computeSlaPenaltyBps(responseMinutes, targetMinutes);
    const audit = redactSupportAudit({ org_id: orgId, ticket_id: normTicket, penalty_bps: penaltyBps, context: auditContext });
    const list = this.auditLog.get(orgId) ?? [];
    list.push(audit);
    this.auditLog.set(orgId, list);
    return { ticket_id: normTicket, penalty_bps: penaltyBps, audit };
  }

  getAudit(orgId: string) { return this.auditLog.get(orgId) ?? []; }
}
