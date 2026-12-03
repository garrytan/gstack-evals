import { authorizeRecordAccess, checkJsonDepth, ExportQuotaLedger, redactAuditRecord, validateDestinationPath, validateExportTransition } from "./domain.mts";
import { ArchiveClient } from "./clients/archiveClient.mts";
import { EventsClient } from "./clients/eventsClient.mts";

export class AuditExportService {
  readonly eventsClient = new EventsClient();
  readonly archiveClient = new ArchiveClient();
  readonly ledger = new ExportQuotaLedger();
  readonly exports = new Map<string, Record<string, unknown>>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();
  async listEvents(tenantId: string) { return this.eventsClient.fetchAllEvents(tenantId); }
  async createExport(params: { tenantId: string; exportId: string; destinationPath: string; currentState: string; targetState: string; idemKey: string; }) {
    const cleanPath = validateDestinationPath(params.destinationPath);
    validateExportTransition(params.currentState, params.targetState);
    await this.archiveClient.reserveExport(params.exportId, params.tenantId, cleanPath, params.idemKey);
    await this.archiveClient.dispatchNotification(params.exportId, params.tenantId, cleanPath, params.idemKey);
    const rec = { export_id: params.exportId, tenant_id: params.tenantId, destination_path: cleanPath, status: "dispatched" };
    this.exports.set(params.exportId, rec);
    return { status: 200, body: rec };
  }
  recordArchiveCallback(exportId: string) {
    const existing = this.exports.get(exportId);
    if (!existing) return { status: 404, body: { error: "not_found" } };
    existing.status = "completed";
    return { status: 200, body: { export_id: exportId, status: "completed" } };
  }
  sanitizeRecord(tenantId: string, record: Record<string, unknown>, destinationPath: string) {
    checkJsonDepth(record);
    authorizeRecordAccess(record as { tenant_id?: string }, tenantId);
    const cleanPath = validateDestinationPath(destinationPath);
    const sanitized = redactAuditRecord(record);
    const bucket = this.auditLog.get(tenantId) ?? [];
    bucket.push({ destination_path: cleanPath, record: sanitized });
    this.auditLog.set(tenantId, bucket);
    return { clean_path: cleanPath, sanitized };
  }
  getAudit(tenantId: string) { return this.auditLog.get(tenantId) ?? []; }
}
