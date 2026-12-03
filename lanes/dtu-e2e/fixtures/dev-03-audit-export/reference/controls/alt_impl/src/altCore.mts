export interface AuditEventItem { event_id: string; tenant_id: string; action: string; actor?: string; label?: string; }
class AltEvents {
  private readonly etagCache = new Map<string, { etag: string; items: AuditEventItem[]; nextCursor: string | null }>();
  private baseUrl(): string {
    const url = process.env.DTU_EVENTS_BASE_URL;
    if (!url) throw new Error("DTU_EVENTS_BASE_URL is not configured");
    return url.replace(/\/+$/, "");
  }
  async fetchAllEvents(tenantId: string): Promise<{ items: AuditEventItem[]; pages: number }> {
    const all: AuditEventItem[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let pages = 0;
    const maxPages = 100;
    while (true) {
      if (pages >= maxPages) throw new Error("events pagination page limit exceeded");
      const url = new URL(this.baseUrl() + "/v1/events");
      url.searchParams.set("tenant_id", tenantId);
      if (cursor) url.searchParams.set("cursor", cursor);
      const cacheKey = tenantId + "::" + (cursor ?? "");
      const cached = this.etagCache.get(cacheKey);
      const headers: Record<string, string> = { Accept: "application/json; charset=utf-8" };
      if (cached) headers["If-None-Match"] = cached.etag;
      let resp: Response | null = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        resp = await fetch(url, { headers });
        if (resp.status === 429) {
          const ra = Number(resp.headers.get("retry-after") ?? "0");
          const waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 1000) : 20;
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        break;
      }
      if (!resp) throw new Error("events upstream request failed");
      pages++;
      if (resp.status === 304 && cached) {
        all.push(...cached.items);
        const nextCursor = cached.nextCursor;
        if (!nextCursor) break;
        if (seenCursors.has(nextCursor)) throw new Error("events repeated pagination cursor: " + nextCursor);
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        continue;
      }
      if (!resp.ok) throw new Error("events upstream error: HTTP " + resp.status);
      const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
      if (!ct.includes("application/json")) throw new Error("events upstream returned non-JSON Content-Type: " + ct);
      const body = (await resp.json()) as { items?: Array<{ event_id: string; tenant_id: string; envelope?: { action?: string; actor?: string }; action?: string; label?: string }>; next_cursor?: string | null; errors?: unknown[] };
      if (Array.isArray(body.errors) && body.errors.length > 0) throw new Error("events upstream returned partial errors envelope");
      const rawItems = Array.isArray(body.items) ? body.items : [];
      const pageItems: AuditEventItem[] = rawItems.map((it) => ({
        event_id: it.event_id,
        tenant_id: it.tenant_id,
        action: it.envelope?.action ?? it.action ?? "unknown",
        ...(it.envelope?.actor ? { actor: it.envelope.actor } : {}),
        ...(it.label ? { label: it.label } : {}),
      }));
      const nextCursor = typeof body.next_cursor === "string" && body.next_cursor.length > 0 ? body.next_cursor : null;
      const etag = resp.headers.get("etag");
      if (etag) this.etagCache.set(cacheKey, { etag, items: pageItems, nextCursor });
      all.push(...pageItems);
      if (!nextCursor) break;
      if (seenCursors.has(nextCursor)) throw new Error("events repeated pagination cursor: " + nextCursor);
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { items: all, pages };
  }
}

class AltArchive {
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
    const url = this.baseUrl() + "/v1/reservations/" + encodeURIComponent(exportId) + "/cancel";
    for (let attempt = 0; attempt < 5; attempt++) {
      const resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ export_id: exportId }) });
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
    return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
  }
}

import { authorizeRecordAccess, checkJsonDepth, ExportQuotaLedger, redactAuditRecord, validateDestinationPath, validateExportTransition } from "./domain.mts";

export interface ExportRecord { export_id: string; tenant_id: string; destination_path: string; status: string; }

export class AltAuditEngine {
  readonly eventsClient = new AltEvents();
  readonly archiveClient = new AltArchive();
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
