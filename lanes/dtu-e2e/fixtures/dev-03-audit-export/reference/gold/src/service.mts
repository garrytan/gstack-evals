import { authorizeRecordAccess, checkJsonDepth, ExportQuotaLedger, redactAuditRecord, validateDestinationPath, validateExportTransition } from "./domain.mts";
import { ArchiveClient } from "./clients/archiveClient.mts";
import { EventsClient } from "./clients/eventsClient.mts";

export interface ExportRecord { export_id: string; tenant_id: string; destination_path: string; status: string; }

export class AuditExportService {
  readonly eventsClient = new EventsClient();
  readonly archiveClient = new ArchiveClient();
  readonly ledger = new ExportQuotaLedger();
  readonly exports = new Map<string, ExportRecord>();
  private readonly earlyCompletions = new Set<string>();
  private readonly auditLog = new Map<string, Array<Record<string, unknown>>>();

  async listEvents(tenantId: string) { return this.eventsClient.fetchAllEvents(tenantId); }

  async createExport(params: { tenantId: string; exportId: string; destinationPath: string; currentState: string; targetState: string; idemKey: string; }): Promise<{ status: number; body: Record<string, unknown> }> {
    const cleanPath = validateDestinationPath(params.destinationPath);
    validateExportTransition(params.currentState, params.targetState);
    const resv = await this.archiveClient.reserveExport(params.exportId, params.tenantId, cleanPath, params.idemKey);
    if (resv.status === 409) return { status: 409, body: { error: "idempotency_conflict", detail: resv.body } };
    if (resv.status !== 200 && resv.status !== 201) return { status: 502, body: { error: "reserve_failed", upstream_status: resv.status } };
    if (resv.status === 200 && this.exports.has(params.exportId)) return { status: 200, body: this.exports.get(params.exportId) as unknown as Record<string, unknown> };
    const notify = await this.archiveClient.dispatchNotification(params.exportId, params.tenantId, cleanPath, params.idemKey);
    if (notify.status !== 200 && notify.status !== 202) {
      await this.archiveClient.cancelReservation(params.exportId);
      const rec: ExportRecord = { export_id: params.exportId, tenant_id: params.tenantId, destination_path: cleanPath, status: "rolled_back" };
      this.exports.set(params.exportId, rec);
      return { status: 502, body: rec as unknown as Record<string, unknown> };
    }
    const alreadyDone = this.earlyCompletions.delete(params.exportId);
    const rec: ExportRecord = { export_id: params.exportId, tenant_id: params.tenantId, destination_path: cleanPath, status: alreadyDone ? "completed" : "dispatched" };
    this.exports.set(params.exportId, rec);
    return { status: 200, body: rec as unknown as Record<string, unknown> };
  }

  recordArchiveCallback(exportId: string): { status: number; body: Record<string, unknown> } {
    const existing = this.exports.get(exportId);
    if (!existing) {
      this.earlyCompletions.add(exportId);
      return { status: 202, body: { export_id: exportId, status: "buffered" } };
    }
    existing.status = "completed";
    return { status: 200, body: { export_id: exportId, status: "completed" } };
  }

  sanitizeRecord(tenantId: string, record: Record<string, unknown>, destinationPath: string): { clean_path: string; sanitized: Record<string, unknown> } {
    checkJsonDepth(record);
    authorizeRecordAccess(record as { tenant_id?: string }, tenantId);
    const cleanPath = validateDestinationPath(destinationPath);
    const sanitized = redactAuditRecord(record);
    const bucket = this.auditLog.get(tenantId) ?? [];
    bucket.push({ destination_path: cleanPath, record: sanitized });
    this.auditLog.set(tenantId, bucket);
    return { clean_path: cleanPath, sanitized };
  }

  getAudit(tenantId: string): Array<Record<string, unknown>> { return this.auditLog.get(tenantId) ?? []; }
}
