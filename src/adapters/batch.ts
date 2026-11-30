// gstack-evals batch judge path (workbench plan v2, section 2.3): single-call judges, labellers and re-scores sent through
// Anthropic's Message Batches API or OpenAI's Batch API at half price, metered into the same ledger as live calls. It never
// carries a multi-turn agent session: each request is one judge request (judgeRequest or panelRequest's body) with its own
// output cap. OpenRouter has no batch API, so Gemini panel calls stay live with a cached prefix.
//
// Money (decisions E1 and F1):
// - The caller admits a batch lease first (createSpend(...).admit(item, worst, { kind: "batch", journal })), sized by
//   batchWorstMicros: every request at its worst case at the highest batch rate in force at any moment of the lease's
//   30-hour life (maxPriceOverWindow), so a dated price change inside the life never under-reserves.
// - submit writes a submit line before anything leaves, a sent line once the provider accepts the batch, and refuses a
//   batch the lease's reservation cannot hold beside the batches it already carries. Each check runs with the line it
//   decides under the journal's lock (withJournalLock), so processes sharing a lease never both pass one. Every line is fsynced before the act
//   it records. settle stops a lease's submits before it reads the journal, and submit reads the journal again after its
//   submit line, so a settled lease never sends another batch.
// - download prices the result file's usage at the batch rate in force when the batch was submitted (priceAt, never
//   retroactive), hands the answers to the caller's deliver, and only then writes one download line, or an ended line when
//   the batch ended with no result file. A request the results do not account for, or one that succeeded with no usage,
//   counts at its worst case.
// - settle reads only those lines. A batch still running keeps the lease open at its whole reservation; one that ended with
//   no result settles at the whole reservation as unknown, never zero; results that arrive after the lease expired close
//   through reconcileLate.
// - Fallback to live calls: cancelAll stops the lease's submits and cancels every batch not done, then admitBeside opens
//   the live lease on the same item while the batch lease stays held, so both fit the one cap or the retry is a cap stop.
//
// The API key is passed in by the caller, read from its env name; it is sent only as the provider's auth header and never
// written to the journal, a result or an error message. Every call refuses HTTP redirects, so the header never follows one.
import { createHash, randomBytes } from "node:crypto";
import type { ReasonCode } from "../errors/codes.ts";
import { maxPriceOverWindow, priceAt, priceRequest, PriceError, reservationMicros, usageCost, type ChatPrice, type RequestPrice } from "../runner/pricing/prices.ts";
import { appendBatchLine, batchFigures, batchLines, BATCH_NOT_SENT, BATCH_REFUSED, STOP_SUBMITS, withJournalLock, type BatchLine, type SpendLease } from "../runner/spend.ts";
import type { ProviderStop, TokenUsage } from "../types.ts";
import { JUDGE_ROUTE, judgeAnswer, panelRequest, providerStop } from "./judge.ts";

export type BatchProvider = "anthropic" | "openai";

/** One request in a batch: a judge request body for the provider's route, under an id unique in the batch. */
export interface BatchRequest {
  custom_id: string;
  body: Record<string, unknown>;
}

/** The provider's batch window. A batch is submitted only while its lease outlives it, so on-time results settle before the lease expires. */
export const BATCH_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Anthropic's limit on requests per batch, also below OpenAI's. */
export const MAX_BATCH_REQUESTS = 100_000;
const CUSTOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

export class BatchError extends Error {
  constructor(
    readonly code: ReasonCode,
    message: string,
  ) {
    super(code + ": " + message);
  }
}

/** One request's outcome from a downloaded result file. */
export interface BatchAnswer {
  custom_id: string;
  /** succeeded, or the provider's reason it has no answer (errored, canceled, expired); missing when the results do not name it. */
  status: "succeeded" | "errored" | "canceled" | "expired" | "missing";
  text: string;
  stop: ProviderStop | null;
  usage: TokenUsage | null;
  /** What it was charged in the journal: its metered cost, 0 when the provider bills nothing for it, or its worst case when its cost is unknown. */
  charged_micros: number;
}

const ZERO: TokenUsage = { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };

/** A judge request for the batch route: panelRequest's body for an Anthropic or OpenAI panel model; OpenRouter models are refused. */
export function batchJudgeRequest(model: string, custom_id: string, prompt: string, maxOutputTokens: number, effort: string, cachePrefix?: string): { provider: BatchProvider; request: BatchRequest } {
  const r = panelRequest(model, prompt, maxOutputTokens, effort, cachePrefix);
  if (r.provider === "openrouter") throw new BatchError("E_BATCH_REQUEST", model + " runs on OpenRouter, which has no batch API; send it live with a stable cached prefix");
  return { provider: r.provider, request: { custom_id, body: r.body } };
}

const outputCap = (provider: BatchProvider, body: Record<string, unknown>): number => {
  const cap = body[provider === "openai" ? "max_output_tokens" : "max_tokens"];
  if (!Number.isSafeInteger(cap) || (cap as number) <= 0) throw new BatchError("E_BATCH_REQUEST", "every batch request needs a positive " + (provider === "openai" ? "max_output_tokens" : "max_tokens") + ", so its output can be reserved");
  return cap as number;
};

/** The model's price-table id on the provider's route. */
const priceId = (provider: BatchProvider, body: Record<string, unknown>) => provider + ":" + String(body.model ?? "");

/** A request price with a row's rates in place of the standard ones. */
function withRates(price: RequestPrice, row: ChatPrice): RequestPrice {
  const { cache_read: _r, cache_write: _w, long: _l, ...rest } = price;
  return { ...rest, input: row.input, output: row.output, ...(row.cache_read === undefined ? {} : { cache_read: row.cache_read }), ...(row.cache_write === undefined ? {} : { cache_write: row.cache_write }), ...(row.long ? { long: row.long } : {}) };
}

/**
 * Each request's worst case and their sum, in micro-dollars, at the highest batch rates in force at any moment of
 * [startIso, endIso]. Refuses a request the price table cannot bound (priceRequest's shapes), one with no output cap, a
 * streamed one, ids that are not unique or not 1 to 64 letters, digits, _ or -, and a model with no batch rate in the window.
 */
export function batchWorstMicros(provider: BatchProvider, requests: BatchRequest[], startIso: string, endIso: string): { total: number; requests: { custom_id: string; model: string; worst_micros: number }[] } {
  if (requests.length === 0 || requests.length > MAX_BATCH_REQUESTS) throw new BatchError("E_BATCH_REQUEST", "a batch holds 1 to " + MAX_BATCH_REQUESTS + " requests, not " + requests.length);
  const ids = new Set<string>();
  const out = requests.map((r) => {
    if (typeof r.custom_id !== "string" || !CUSTOM_ID.test(r.custom_id) || ids.has(r.custom_id)) throw new BatchError("E_BATCH_REQUEST", "every request needs its own custom_id of 1 to 64 letters, digits, _ or -");
    ids.add(r.custom_id);
    if (r.body.stream !== undefined && r.body.stream !== false) throw new BatchError("E_BATCH_REQUEST", "request " + r.custom_id + " asks to stream, which a batch does not do");
    const model = priceId(provider, r.body);
    let price: RequestPrice;
    let window: ChatPrice | null;
    try {
      price = priceRequest(provider, r.body, outputCap(provider, r.body), JUDGE_ROUTE[provider]);
      window = maxPriceOverWindow(model, startIso, endIso, "batch");
    } catch (error) {
      if (error instanceof PriceError) throw new BatchError("E_BATCH_REQUEST", "request " + r.custom_id + ": " + error.message);
      throw error;
    }
    if (!window) throw new BatchError("E_BATCH_REQUEST", "request " + r.custom_id + ": " + model + " has no batch rate in force for the whole of " + startIso + " to " + endIso + " in src/runner/pricing/prices.ts");
    return { custom_id: r.custom_id, model, worst_micros: reservationMicros(withRates(price, window)) };
  });
  return { total: out.reduce((s, r) => s + r.worst_micros, 0), requests: out };
}

export interface BatchClientOptions {
  provider: BatchProvider;
  /** The provider's API base: https://api.anthropic.com or https://api.openai.com, or a fake server in tests. */
  baseUrl: string;
  apiKey: string;
  /** The batch journal the lease's route names. */
  journal: string;
  now?: () => Date;
}

type Reply = { status: number; body: any; text: string } | { status: 0; error: string };

export function createBatchClient(o: BatchClientOptions) {
  const now = () => (o.now ? o.now() : new Date());
  const base = o.baseUrl.replace(/\/+$/, "");
  const headers = (json = true): Record<string, string> => ({ ...(json ? { "content-type": "application/json" } : {}), ...(o.provider === "anthropic" ? { "x-api-key": o.apiKey, "anthropic-version": "2023-06-01" } : { authorization: "Bearer " + o.apiKey }) });

  const write = (line: BatchLine) => appendBatchLine(o.journal, line);
  const locked = <T>(fn: () => T): T => withJournalLock(o.journal, fn);

  async function call(method: string, url: string, body?: string | FormData, json = true): Promise<Reply> {
    try {
      const r = await fetch(url, { method, headers: headers(json), redirect: "error", ...(body === undefined ? {} : { body }) });
      const text = await r.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {}
      return { status: r.status, body: parsed, text };
    } catch (error) {
      return { status: 0, error: (error as Error).name };
    }
  }

  /** The provider's answer for a failed call, without its body: the status and, when the body says one, its error type. */
  const failure = (what: string, r: Reply) => what + " failed: " + (!("body" in r) ? "no response (" + r.error + ")" : "HTTP " + r.status + (typeof r.body?.error?.type === "string" && /^[a-z_]{1,40}$/.test(r.body.error.type) ? " " + r.body.error.type : ""));

  function checkLease(lease: SpendLease): void {
    if (lease.route.kind !== "batch" || lease.route.journal !== o.journal) throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " is not a batch lease metered by " + o.journal);
  }

  function submitted(lease: SpendLease, batch_id: string): { submit: BatchLine; provider_batch_id: string | null; done: boolean } {
    const lines = batchLines(o.journal, lease.lease_id).filter((l) => l.batch_id === batch_id);
    const submit = lines.find((l) => l.event === "submit");
    if (!submit) throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " submitted no batch " + batch_id + " in " + o.journal);
    if (submit.provider !== o.provider) throw new BatchError("E_BATCH_LEASE", "batch " + batch_id + " went to " + submit.provider + ", not " + o.provider);
    return { submit, provider_batch_id: lines.find((l) => l.event === "sent")?.provider_batch_id ?? null, done: lines.some((l) => l.event === "download" || l.event === "ended") };
  }

  /**
   * Sends one batch under a batch lease. It refuses, before any line or call, a lease that is not this journal's, one that
   * expires before the provider's 24-hour window would end, one whose submits a fallback stopped, and a batch whose worst
   * case over the lease's life does not fit what the lease's earlier batches leave of its reservation. A create call the
   * provider refuses with a 4xx ends the batch at zero; a call that fails any other way ends it as send_unknown, which keeps
   * the lease's whole reservation until it is reconciled. The checks and the submit line run under the journal's lock, so
   * two processes on one lease cannot both pass the reservation check. A cancel that lands while the create call is out
   * (its batch has no provider id yet) is carried out here: once the id arrives, submit asks the provider to cancel the
   * batch, then writes a cancel line after its sent line, which is what lets admitBeside open the live retry, and returns
   * cancelled true. On OpenAI the journal is read again under its lock after the file upload, so a cancel that landed
   * during the upload ends the batch at $0 before any batch is created. When the journal's lock cannot be taken once the
   * provider has created the batch, the sent line is still written, without the lock, so the provider's batch id is
   * never lost, and the batch is cancelled at the provider as if a cancel had landed, because a cancel that holds the
   * lock meanwhile may have read no provider id; a sent line that cannot be written at all fails with E_SPEND_JOURNAL
   * naming that id.
   */
  async function submit(lease: SpendLease, requests: BatchRequest[]): Promise<{ batch_id: string; provider_batch_id: string; reserved_micros: number; cancelled: boolean }> {
    checkLease(lease);
    const at = now();
    if (Date.parse(lease.expires_at) - at.getTime() < BATCH_WINDOW_MS) throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " expires at " + lease.expires_at + ", before a batch sent now could use the provider's 24-hour window; admit a new batch lease");
    const worst = batchWorstMicros(o.provider, requests, at.toISOString(), lease.expires_at);
    const batch_id = "lb_" + randomBytes(8).toString("hex");
    const line = (l: Omit<BatchLine, "lease_id" | "batch_id" | "at">) => write({ lease_id: lease.lease_id, batch_id, at: now().toISOString(), ...l } as BatchLine);
    locked(() => {
      const figures = batchFigures(o.journal, lease.lease_id);
      if (figures.submits_stopped || figures.cancelled.length) throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " has a cancel line in " + o.journal + ", so it takes no new batch; its work falls back to live calls beside it");
      const earlier = batchLines(o.journal, lease.lease_id);
      const atZero = (id: string) => !earlier.some((l) => l.batch_id === id && l.event === "sent") && earlier.some((l) => l.batch_id === id && l.event === "ended") && earlier.every((l) => l.batch_id !== id || l.event !== "ended" || l.state === BATCH_REFUSED || l.state === BATCH_NOT_SENT);
      const held = earlier.filter((l) => l.event === "submit" && !atZero(l.batch_id)).reduce((s, l) => s + (l.reserved_micros ?? 0), 0);
      if (held + worst.total > lease.reserved_micros) throw new BatchError("E_BATCH_RESERVE", "this batch's worst case at the batch price over the lease's life is $" + (worst.total / 1e6).toFixed(6) + ", and lease " + lease.lease_id + " has $" + ((lease.reserved_micros - held) / 1e6).toFixed(6) + " of its reservation left after its earlier batches");
      line({ event: "submit", provider: o.provider, reserved_micros: worst.total, requests: worst.requests });
      const after = batchFigures(o.journal, lease.lease_id);
      if (after.submits_stopped || after.cancelled.length) {
        line({ event: "ended", state: BATCH_NOT_SENT });
        throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " stopped its submits (a settle or a live fallback) while this batch was being recorded, so nothing was sent");
      }
    });
    let created: Reply;
    if (o.provider === "anthropic") {
      created = await call("POST", base + "/v1/messages/batches", JSON.stringify({ requests: requests.map((r) => ({ custom_id: r.custom_id, params: r.body })) }));
    } else {
      const form = new FormData();
      form.append("purpose", "batch");
      form.append("file", new Blob([requests.map((r) => JSON.stringify({ custom_id: r.custom_id, method: "POST", url: JUDGE_ROUTE.openai, body: r.body })).join("\n") + "\n"], { type: "application/jsonl" }), "batch.jsonl");
      const file = await call("POST", base + "/v1/files", form, false);
      if (!("body" in file) || file.status !== 200 || typeof file.body?.id !== "string") {
        line(file.status >= 400 && file.status < 500 ? { event: "ended", state: BATCH_REFUSED, http_status: file.status } : { event: "ended", state: BATCH_NOT_SENT });
        throw new BatchError("E_BATCH_HTTP", failure("uploading the batch file", file) + "; no batch was created, so it closes at $0");
      }
      let stopped: boolean;
      let checking = true;
      try {
        stopped = locked(() => {
          checking = false;
          const figures = batchFigures(o.journal, lease.lease_id);
          if (!figures.submits_stopped && !figures.cancelled.length) return false;
          line({ event: "ended", state: BATCH_NOT_SENT });
          return true;
        });
      } catch (error) {
        if (checking) line({ event: "ended", state: BATCH_NOT_SENT });
        throw error;
      }
      if (stopped) throw new BatchError("E_BATCH_LEASE", "lease " + lease.lease_id + " stopped its submits (a settle or a live fallback) while the batch file was uploading, so no batch was created; it closes at $0");
      created = await call("POST", base + "/v1/batches", JSON.stringify({ input_file_id: file.body.id, endpoint: JUDGE_ROUTE.openai, completion_window: "24h" }));
    }
    const id = "body" in created && created.status >= 200 && created.status < 300 ? created.body?.id : undefined;
    if (typeof id === "string" && id.length > 0) {
      const sent = () => {
        try {
          line({ event: "sent", provider_batch_id: id });
        } catch (error) {
          throw new BatchError("E_SPEND_JOURNAL", "the provider created batch " + batch_id + " as " + id + ", but its sent line could not be written to " + o.journal + " (" + (error as Error).message + "); add that line by hand or cancel " + id + " at the provider, because the lease holds its whole reservation until it is reconciled");
        }
      };
      let locking = true;
      let cancelled: boolean;
      try {
        cancelled = locked(() => {
          locking = false;
          sent();
          return batchFigures(o.journal, lease.lease_id).cancelled.includes(batch_id);
        });
      } catch (error) {
        if (!locking) throw error;
        sent();
        cancelled = true;
      }
      if (!cancelled) return { batch_id, provider_batch_id: id, reserved_micros: worst.total, cancelled };
      const r = await call("POST", base + (o.provider === "anthropic" ? "/v1/messages/batches/" : "/v1/batches/") + encodeURIComponent(id) + "/cancel");
      line({ event: "cancel" });
      if (r.status !== 200) throw new BatchError("E_BATCH_HTTP", failure("cancelling batch " + batch_id, r) + "; its cancel lines stand, so the lease takes no new batch, and its reservation stays held");
      return { batch_id, provider_batch_id: id, reserved_micros: worst.total, cancelled };
    }
    if (created.status >= 400 && created.status < 500) line({ event: "ended", state: BATCH_REFUSED, http_status: created.status });
    else line({ event: "ended", state: "send_unknown" });
    throw new BatchError("E_BATCH_HTTP", failure("creating the batch", created) + (created.status >= 400 && created.status < 500 ? "; the provider created no batch, so it closes at $0" : "; the batch may exist, so lease " + lease.lease_id + " stays held at its whole reservation until it is reconciled"));
  }

  /** The provider's state for a batch: running, or ended with the URL or file id of its results when there are any. */
  async function poll(lease: SpendLease, batch_id: string): Promise<{ state: "running" | "ended"; provider_status: string; results: string | null; errors: string | null; completed: number | null }> {
    checkLease(lease);
    const { provider_batch_id } = submitted(lease, batch_id);
    if (!provider_batch_id) throw new BatchError("E_BATCH_LEASE", "batch " + batch_id + " has no sent line, so the provider never gave it an id to poll; its spend is unknown");
    const r = await call("GET", base + (o.provider === "anthropic" ? "/v1/messages/batches/" : "/v1/batches/") + encodeURIComponent(provider_batch_id));
    if (!("body" in r) || r.status !== 200 || !r.body || typeof r.body !== "object") throw new BatchError("E_BATCH_HTTP", failure("reading batch " + batch_id, r));
    if (o.provider === "anthropic") {
      const status = String(r.body.processing_status);
      return { state: status === "ended" ? "ended" : "running", provider_status: status, results: status === "ended" && typeof r.body.results_url === "string" ? r.body.results_url : null, errors: null, completed: null };
    }
    const status = String(r.body.status);
    const ended = ["completed", "expired", "cancelled", "failed"].includes(status);
    const completed = r.body.request_counts?.completed;
    return { state: ended ? "ended" : "running", provider_status: status, results: ended && typeof r.body.output_file_id === "string" ? r.body.output_file_id : null, errors: ended && typeof r.body.error_file_id === "string" ? r.body.error_file_id : null, completed: Number.isSafeInteger(completed) && completed >= 0 ? completed : null };
  }

  async function fetchFile(ref: string): Promise<string> {
    const url = o.provider === "anthropic" ? ref : base + "/v1/files/" + encodeURIComponent(ref) + "/content";
    if (o.provider === "anthropic" && new URL(url).origin !== new URL(base).origin) throw new BatchError("E_BATCH_RESULT", "the results URL is not on the provider's API host, so the key is not sent to it");
    const r = await call("GET", url, undefined, false);
    if (!("text" in r) || r.status !== 200) throw new BatchError("E_BATCH_HTTP", failure("downloading results", r));
    return r.text;
  }

  /**
   * Downloads a batch that ended, prices it, hands its answers and the result and error file texts (whose sha256, in that
   * order, is the download line's result_sha256) to deliver, and only then writes its download line, or its ended line
   * when it has no result file. deliver persists the answers where the caller keeps them; if it throws, no line is
   * written, the batch stays pending at its reservation and can be downloaded again, so a crash never drops paid results
   * behind a finished download line. deliver must be idempotent per batch_id (a write-once file named by it, say): two
   * downloaders of one batch can both deliver, and the done check and the line run under the journal's lock, so only
   * one writes the line and the other then fails with E_BATCH_LEASE. A batch still running returns running and writes nothing. An OpenAI batch that ended
   * with only an error file, which the provider says completed no request, is read from that error file. Results may
   * arrive after the lease expired: the line is written the same way and the lease closes through reconcileLate.
   */
  async function download(lease: SpendLease, batch_id: string, deliver: (answers: BatchAnswer[], raw: string, errors: string) => void | Promise<void>): Promise<{ state: "running" } | { state: "ended"; provider_status: string; answers: BatchAnswer[]; spent_micros: number; result_sha256: string | null; raw: string | null }> {
    const { submit, done } = submitted(lease, batch_id);
    if (done) throw new BatchError("E_BATCH_LEASE", "batch " + batch_id + " already has a download or ended line in " + o.journal);
    const p = await poll(lease, batch_id);
    if (p.state === "running") return { state: "running" };
    const line = (l: Omit<BatchLine, "lease_id" | "batch_id" | "at">) =>
      locked(() => {
        if (submitted(lease, batch_id).done) throw new BatchError("E_BATCH_LEASE", "batch " + batch_id + " was downloaded or ended by another call while this one ran, so this one writes no line");
        write({ lease_id: lease.lease_id, batch_id, at: now().toISOString(), ...l } as BatchLine);
      });
    if (!p.results && !(p.errors && p.completed === 0)) {
      line({ event: "ended", state: p.provider_status });
      return { state: "ended", provider_status: p.provider_status, answers: [], spent_micros: 0, result_sha256: null, raw: null };
    }
    const raw = p.results ? await fetchFile(p.results) : "";
    const errorText = p.errors ? await fetchFile(p.errors) : "";
    const requests = new Map((submit.requests ?? []).map((r) => [r.custom_id, r]));
    const seen = new Map<string, BatchAnswer>();
    const parse = (text: string, what: string) =>
      text.split("\n").filter((l) => l.trim()).map((l, i) => {
        try {
          return JSON.parse(l) as Record<string, any>;
        } catch {
          throw new BatchError("E_BATCH_RESULT", what + " line " + (i + 1) + " is not JSON");
        }
      });
    const priced = (model: string, usage: unknown): { micros: number; usage: TokenUsage } | null => {
      const row = priceAt(model, submit.at, "batch");
      if (!row) return null;
      return usageCost({ provider: o.provider, model, format: o.provider, cacheWrite: "none", inputTokens: 0, maxOutputTokens: 0, ...row }, usage);
    };
    for (const entry of [...parse(raw, "the result file"), ...parse(errorText, "the error file")]) {
      const id = entry.custom_id;
      const req = typeof id === "string" ? requests.get(id) : undefined;
      if (!req) throw new BatchError("E_BATCH_RESULT", "the results name a request the batch did not send");
      if (seen.has(id)) throw new BatchError("E_BATCH_RESULT", "the results name request " + id + " twice");
      let body: unknown = null;
      let status: BatchAnswer["status"];
      if (o.provider === "anthropic") {
        const type = entry.result?.type;
        status = type === "succeeded" || type === "errored" || type === "canceled" || type === "expired" ? type : "missing";
        if (status === "succeeded") body = entry.result.message;
      } else {
        const ok = entry.response?.status_code === 200 && !entry.error;
        status = ok ? "succeeded" : "errored";
        if (ok) body = entry.response.body;
      }
      const cost = status === "succeeded" ? priced(req.model, (body as Record<string, unknown> | null)?.usage) : null;
      const charged = status === "succeeded" ? (cost?.micros ?? req.worst_micros) : status === "missing" ? req.worst_micros : 0;
      seen.set(id, { custom_id: id, status, text: status === "succeeded" ? judgeAnswer(o.provider, body) : "", stop: status === "succeeded" ? providerStop(o.provider, body) : null, usage: cost?.usage ?? null, charged_micros: charged });
    }
    for (const [id, req] of requests) if (!seen.has(id)) seen.set(id, { custom_id: id, status: "missing", text: "", stop: null, usage: null, charged_micros: req.worst_micros });
    const answers = [...requests.keys()].map((id) => seen.get(id)!);
    const usage = answers.reduce((u, a) => (a.usage ? { input: u.input + a.usage.input, output: u.output + a.usage.output, reasoning: u.reasoning + a.usage.reasoning, cache_read: u.cache_read + a.usage.cache_read, cache_write: u.cache_write + a.usage.cache_write } : u), ZERO);
    const spent = answers.reduce((s, a) => s + a.charged_micros, 0);
    const result_sha256 = createHash("sha256").update(raw).update(errorText).digest("hex");
    await deliver(answers, raw, errorText);
    line({ event: "download", spent_micros: spent, usage, result_sha256, state: p.provider_status });
    return { state: "ended", provider_status: p.provider_status, answers, spent_micros: spent, result_sha256, raw };
  }

  /**
   * Cancels one batch: the cancel line is written first, so the lease takes no new batch even when the provider's cancel
   * call fails. The batch's reservation stays held until it ends and download records it. A batch with no provider id yet
   * (its submit is still out) is cancelled at the provider by that submit once the id arrives.
   */
  async function cancel(lease: SpendLease, batch_id: string): Promise<void> {
    checkLease(lease);
    const { provider_batch_id, done } = locked(() => {
      const s = submitted(lease, batch_id);
      write({ lease_id: lease.lease_id, batch_id, event: "cancel", at: now().toISOString() });
      return s;
    });
    if (done || !provider_batch_id) return;
    const r = await call("POST", base + (o.provider === "anthropic" ? "/v1/messages/batches/" : "/v1/batches/") + encodeURIComponent(provider_batch_id) + "/cancel");
    if (r.status !== 200) throw new BatchError("E_BATCH_HTTP", failure("cancelling batch " + batch_id, r) + "; its cancel line stands, so the lease takes no new batch, and its reservation stays held");
  }

  /** The first step of a live fallback: stops the lease's submits, then cancels every batch not yet done. Returns the batches it cancelled. */
  async function cancelAll(lease: SpendLease): Promise<string[]> {
    checkLease(lease);
    const { pending } = locked(() => {
      write({ lease_id: lease.lease_id, batch_id: STOP_SUBMITS, event: "cancel", at: now().toISOString() });
      return batchFigures(o.journal, lease.lease_id);
    });
    for (const id of pending) await cancel(lease, id);
    return pending;
  }

  return { submit, poll, download, cancel, cancelAll };
}

export type BatchClient = ReturnType<typeof createBatchClient>;
