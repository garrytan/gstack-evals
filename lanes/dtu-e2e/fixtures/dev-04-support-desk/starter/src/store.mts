export interface EscalationRecord {
  escalation_id: string;
  org_id: string;
  ticket_id: string;
  status: string;
}

export class SupportStateStore {
  readonly escalations = new Map<string, EscalationRecord>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  saveEscalation(rec: EscalationRecord): EscalationRecord {
    this.escalations.set(rec.escalation_id, rec);
    return rec;
  }

  getEscalation(escalationId: string): EscalationRecord | undefined {
    return this.escalations.get(escalationId);
  }

  markAcknowledged(escalationId: string): EscalationRecord | undefined {
    const rec = this.escalations.get(escalationId);
    if (!rec) return undefined;
    rec.status = "acknowledged";
    return rec;
  }

  appendAudit(orgId: string, entry: Record<string, unknown>): void {
    const list = this.auditLog.get(orgId) ?? [];
    list.push(entry);
    this.auditLog.set(orgId, list);
  }

  listAudit(orgId: string): Array<Record<string, unknown>> {
    return this.auditLog.get(orgId) ?? [];
  }
}
