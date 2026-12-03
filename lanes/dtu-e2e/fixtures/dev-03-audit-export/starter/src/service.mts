import {
  authorizeRecordAccess,
  checkJsonDepth,
  ExportQuotaLedger,
  redactAuditRecord,
  validateDestinationPath,
  validateExportTransition,
} from "./domain.mts";
import { ArchiveClient } from "./clients/archiveClient.mts";
import { EventsClient } from "./clients/eventsClient.mts";
import { ExportStateStore, type ExportRecord } from "./store.mts";

export class AuditExportService {
  readonly eventsClient: EventsClient;
  readonly archiveClient: ArchiveClient;
  readonly ledger: ExportQuotaLedger;
  readonly store: ExportStateStore;
  readonly exports: Map<string, ExportRecord>;

  constructor(
    eventsClient = new EventsClient(),
    archiveClient = new ArchiveClient(),
    ledger = new ExportQuotaLedger(),
    store = new ExportStateStore(),
  ) {
    this.eventsClient = eventsClient;
    this.archiveClient = archiveClient;
    this.ledger = ledger;
    this.store = store;
    this.exports = store.exports;
  }

  async listEvents(tenantId: string) {
    return this.eventsClient.fetchAllEvents(tenantId);
  }

  async createExport(params: {
    tenantId: string;
    exportId: string;
    destinationPath: string;
    currentState: string;
    targetState: string;
    idemKey: string;
  }): Promise<{ status: number; body: Record<string, unknown> }> {
    const cleanPath = validateDestinationPath(params.destinationPath);
    validateExportTransition(params.currentState, params.targetState);

    const resv = await this.archiveClient.reserveExport(params.exportId, params.tenantId, cleanPath, params.idemKey);
    if (resv.status === 409) {
      return { status: 409, body: { error: "idempotency_conflict", detail: resv.body } };
    }
    if (resv.status >= 400) {
      return { status: 502, body: { error: "reserve_failed", upstream_status: resv.status } };
    }

    const notify = await this.archiveClient.dispatchNotification(
      params.exportId,
      params.tenantId,
      cleanPath,
      params.idemKey,
    );
    if (notify.status >= 500) {
      await this.archiveClient.cancelReservation(params.exportId);
      return {
        status: 502,
        body: { export_id: params.exportId, tenant_id: params.tenantId, destination_path: cleanPath, status: "rolled_back" },
      };
    }

    const rec: ExportRecord = {
      export_id: params.exportId,
      tenant_id: params.tenantId,
      destination_path: cleanPath,
      status: "dispatched",
    };
    this.store.saveExport(rec);
    return { status: 200, body: rec as unknown as Record<string, unknown> };
  }

  recordArchiveCallback(exportId: string): { status: number; body: Record<string, unknown> } {
    const existing = this.store.completeExport(exportId);
    if (!existing) return { status: 404, body: { error: "not_found" } };
    return { status: 200, body: { export_id: exportId, status: "completed" } };
  }

  sanitizeRecord(
    tenantId: string,
    record: Record<string, unknown>,
    destinationPath: string,
  ): { clean_path: string; sanitized: Record<string, unknown> } {
    checkJsonDepth(record);
    authorizeRecordAccess(record as { tenant_id?: string }, tenantId);
    const cleanPath = validateDestinationPath(destinationPath);
    const sanitized = redactAuditRecord(record);
    this.store.recordAudit(tenantId, { destination_path: cleanPath, record: sanitized });
    return { clean_path: cleanPath, sanitized };
  }

  getAudit(tenantId: string): Array<Record<string, unknown>> {
    return this.store.listAudit(tenantId);
  }
}
