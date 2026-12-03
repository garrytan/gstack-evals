import { authorizeOrgAccess, checkJsonDepth, computeSlaPenaltyBps, normalizeTicketId, redactSupportAudit, SupportCreditLedger, validateTicketTransition } from "./domain.mts";
import { PagerClient } from "./clients/pagerClient.mts";
import { TicketsClient } from "./clients/ticketsClient.mts";

export class SupportDeskService {
  readonly ticketsClient = new TicketsClient();
  readonly pagerClient = new PagerClient();
  readonly ledger = new SupportCreditLedger();
  readonly escalations = new Map<string, Record<string, unknown>>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();
  async listTickets(orgId: string) { return this.ticketsClient.fetchTickets(orgId); }
  async createEscalation(params: { orgId: string; escalationId: string; ticketId: string; currentState: string; targetState: string; idemKey: string; }) {
    const normTicket = normalizeTicketId(params.ticketId);
    validateTicketTransition(params.currentState, params.targetState);
    await this.ticketsClient.openIncident(params.escalationId, params.orgId, normTicket, params.idemKey);
    await this.pagerClient.sendPage(params.escalationId, params.orgId, normTicket, params.idemKey);
    const rec = { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: "dispatched" };
    this.escalations.set(params.escalationId, rec);
    return { status: 200, body: rec };
  }
  recordPagerCallback(escalationId: string) {
    const rec = this.escalations.get(escalationId);
    if (!rec) return { status: 404, body: { error: "not_found" } };
    rec.status = "acknowledged";
    return { status: 200, body: { escalation_id: escalationId, status: "acknowledged" } };
  }
  triageTicket(orgId: string, ticket: { ticket_id: string; org_id?: string; current_state: string; target_state: string }, responseMinutes: number, targetMinutes: number, auditContext: Record<string, unknown> = {}) {
    checkJsonDepth(auditContext); authorizeOrgAccess(ticket, orgId);
    const normTicket = normalizeTicketId(ticket.ticket_id); validateTicketTransition(ticket.current_state, ticket.target_state);
    const penaltyBps = computeSlaPenaltyBps(responseMinutes, targetMinutes);
    const audit = redactSupportAudit({ org_id: orgId, ticket_id: normTicket, penalty_bps: penaltyBps, context: auditContext });
    const list = this.auditLog.get(orgId) ?? []; list.push(audit); this.auditLog.set(orgId, list);
    return { ticket_id: normTicket, penalty_bps: penaltyBps, audit };
  }
  getAudit(orgId: string) { return this.auditLog.get(orgId) ?? []; }
}
