import { HttpTransport, resolveBaseUrl } from "../httpTransport.mts";

export class ArchiveClient {
  private readonly transport: HttpTransport;

  constructor(transport?: HttpTransport) {
    this.transport = transport ?? new HttpTransport();
  }

  private baseUrl(): string {
    return resolveBaseUrl("DTU_ARCHIVE_BASE_URL");
  }

  async reserveExport(
    exportId: string,
    tenantId: string,
    destinationPath: string,
    idemKey: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.transport.postJson(
      this.baseUrl() + "/v1/reservations",
      { export_id: exportId, tenant_id: tenantId, destination_path: destinationPath },
      { "Idempotency-Key": idemKey, "X-Tenant-Id": tenantId },
    );
  }

  async cancelReservation(exportId: string): Promise<void> {
    await fetch(this.baseUrl() + "/v1/reservations/" + encodeURIComponent(exportId) + "/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ export_id: exportId }),
    });
  }

  async dispatchNotification(
    exportId: string,
    tenantId: string,
    destinationPath: string,
    idemKey: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    return this.transport.postJson(
      this.baseUrl() + "/v1/notify",
      { export_id: exportId, tenant_id: tenantId, destination_path: destinationPath },
      { "Idempotency-Key": idemKey },
    );
  }
}
