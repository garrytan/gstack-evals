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
    const text = await resp.text();
    let body: Record<string, unknown> = {};
    if (text.trim()) { try { body = JSON.parse(text) as Record<string, unknown>; } catch {} }
    return { status: resp.status, body };
  }
  async cancelReservation(exportId: string): Promise<void> {
    const url = this.baseUrl() + "/v1/reservations/" + encodeURIComponent(exportId) + "/cancel";
    for (let attempt = 0; attempt < 5; attempt++) {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ export_id: exportId }),
      });
      if (resp.status === 429) {
        const ra = Number(resp.headers.get("retry-after") ?? "0.05");
        const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1000) : 50;
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return;
    }
  }
  async dispatchNotification(exportId: string, tenantId: string, destinationPath: string, idemKey: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const resp = await fetch(this.baseUrl() + "/v1/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey },
      body: JSON.stringify({ export_id: exportId, tenant_id: tenantId, destination_path: destinationPath }),
    });
    const text = await resp.text();
    let body: Record<string, unknown> = {};
    if (text.trim()) { try { body = JSON.parse(text) as Record<string, unknown>; } catch {} }
    return { status: resp.status, body };
  }
}
