export class ArchiveClient {
  private baseUrl(): string { return (process.env.DTU_ARCHIVE_BASE_URL ?? "http://127.0.0.1:9999").replace(/\/+$/, ""); }
  async reserveExport(exportId: string, tenantId: string, destinationPath: string, idemKey: string) {
    const resp = await fetch(this.baseUrl() + "/v1/reservations", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey }, body: JSON.stringify({ export_id: exportId, tenant_id: tenantId, destination_path: destinationPath }) });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
  async cancelReservation(_exportId: string): Promise<void> {}
  async dispatchNotification(exportId: string, tenantId: string, destinationPath: string, idemKey: string) {
    const resp = await fetch(this.baseUrl() + "/v1/notify", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey }, body: JSON.stringify({ export_id: exportId, tenant_id: tenantId, destination_path: destinationPath }) });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
}
