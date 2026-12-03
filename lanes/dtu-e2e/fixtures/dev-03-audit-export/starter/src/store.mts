export interface ExportRecord {
  export_id: string;
  tenant_id: string;
  destination_path: string;
  status: string;
}

export class ExportStateStore {
  readonly exports = new Map<string, ExportRecord>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  saveExport(rec: ExportRecord): ExportRecord {
    this.exports.set(rec.export_id, rec);
    return rec;
  }

  getExport(exportId: string): ExportRecord | undefined {
    return this.exports.get(exportId);
  }

  completeExport(exportId: string): ExportRecord | undefined {
    const existing = this.exports.get(exportId);
    if (!existing) return undefined;
    existing.status = "completed";
    return existing;
  }

  recordAudit(tenantId: string, entry: Record<string, unknown>): void {
    const bucket = this.auditLog.get(tenantId) ?? [];
    bucket.push(entry);
    this.auditLog.set(tenantId, bucket);
  }

  listAudit(tenantId: string): Array<Record<string, unknown>> {
    return this.auditLog.get(tenantId) ?? [];
  }
}
