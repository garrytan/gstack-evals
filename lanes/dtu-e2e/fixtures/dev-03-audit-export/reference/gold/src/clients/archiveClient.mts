export class ArchiveClient {
  private baseUrl(): string {
    const url = process.env.DTU_ARCHIVE_BASE_URL;
    if (!url) throw new Error("DTU_ARCHIVE_BASE_URL is not configured");
    return url.replace(/\/+$/, "");
  }
  async reserveExport(exportId: string, tenantId: string, destinationPath: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/reservations", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey, "X-Tenant-Id": tenantId },
      body: JSON.stringify({ export_id: exportId, tenant_id: tenantId, destination_path: destinationPath }),
    });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
  async cancelReservation(exportId: string): Promise<void> {
    await fetch(this.baseUrl() + "/v1/reservations/" + encodeURIComponent(exportId) + "/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ export_id: exportId }),
    });
  }
  async dispatchNotification(exportId: string, tenantId: string, destinationPath: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey },
      body: JSON.stringify({ export_id: exportId, tenant_id: tenantId, destination_path: destinationPath }),
    });
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
}
