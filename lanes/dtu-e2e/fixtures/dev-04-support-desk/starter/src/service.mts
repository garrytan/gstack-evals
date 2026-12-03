import {
  authorizeOrgAccess,
  checkJsonDepth,
  computeSlaPenaltyBps,
  normalizeTicketId,
  redactSupportAudit,
  SupportCreditLedger,
  validateTicketTransition,
} from "./domain.mts";
import { PagerClient } from "./clients/pagerClient.mts";
import { TicketsClient } from "./clients/ticketsClient.mts";
import { SupportStateStore, type EscalationRecord } from "./store.mts";

export class SupportDeskService {
  readonly ticketsClient: TicketsClient;
  readonly pagerClient: PagerClient;
  readonly ledger: SupportCreditLedger;
  readonly store: SupportStateStore;
  readonly escalations: Map<string, EscalationRecord>;

  constructor(
    ticketsClient = new TicketsClient(),
    pagerClient = new PagerClient(),
    ledger = new SupportCreditLedger(),
    store = new SupportStateStore(),
  ) {
    this.ticketsClient = ticketsClient;
    this.pagerClient = pagerClient;
    this.ledger = ledger;
    this.store = store;
    this.escalations = store.escalations;
  }

  async listTickets(orgId: string) {
    return this.ticketsClient.fetchTickets(orgId);
  }

  async createEscalation(params: {
    orgId: string;
    escalationId: string;
    ticketId: string;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const normTicket = normalizeTicketId(params.ticketId);
    validateTicketTransition(params.currentState, params.targetState);

    const inc = await this.ticketsClient.openIncident(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (inc.status >= 500) {
      return { status: 502, body: { error: "incident_failed", upstream_status: inc.status } };
    }

    const pg = await this.pagerClient.sendPage(params.escalationId, params.orgId, normTicket, params.idemKey);
    if (pg.status !== 200) {
      return {
        status: 502,
        body: { escalation_id: params.escalationId, org_id: params.orgId, ticket_id: normTicket, status: "failed" },
      };
    }

    const rec: EscalationRecord = {
      escalation_id: params.escalationId,
      org_id: params.orgId,
      ticket_id: normTicket,
      status: "dispatched",
    };
    this.store.saveEscalation(rec);
    return { status: 200, body: rec as unknown as Record<string, unknown> };
  }

  recordPagerCallback(escalationId: string): { status: number; body: Record<string, unknown> } {
    const rec = this.store.markAcknowledged(escalationId);
    if (!rec) return { status: 404, body: { error: "not_found" } };
    return { status: 200, body: { escalation_id: escalationId, status: "acknowledged" } };
  }

  triageTicket(
    orgId: string,
    ticket: { ticket_id: string; org_id?: string; current_state: string; target_state: string },
    responseMinutes: number,
    targetMinutes: number,
    auditContext: Record<string, unknown> = {},
  ) {
    checkJsonDepth(auditContext);
    authorizeOrgAccess(ticket, orgId);
    const normTicket = normalizeTicketId(ticket.ticket_id);
    validateTicketTransition(ticket.current_state, ticket.target_state);
    const penaltyBps = computeSlaPenaltyBps(responseMinutes, targetMinutes);
    const audit = redactSupportAudit({
      org_id: orgId,
      ticket_id: normTicket,
      penalty_bps: penaltyBps,
      context: auditContext,
    });
    this.store.appendAudit(orgId, audit);
    return { ticket_id: normTicket, penalty_bps: penaltyBps, audit };
  }

  getAudit(orgId: string): Array<Record<string, unknown>> {
    return this.store.listAudit(orgId);
  }
}
