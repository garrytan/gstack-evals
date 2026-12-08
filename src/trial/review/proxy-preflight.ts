// Copyright (c) 2026 Garry Tan. MIT License.
// Keyless proxy preflights for the review-models eval (prereg 2026-11-24-geva-590, section 10 items 2 and 6). Each runs
// the real metering proxy in process on loopback with stub provider keys, an in-memory ledger and a stub upstream in place
// of fetch, so no call leaves the machine and nothing is paid.
// - voiceWebSearchPreflight: a gstack voice request recorded from Codex 0.170.0 (recorded/README.md) passes a gstack cell's
//   slot as recorded, with nothing removed. With a web_search tool planted in its top-level tools list and in its
//   additional_tools item, it passes with both removed: the upstream body is the recorded one, an empty tools list and the
//   proxy's own fields, the journal holds one tool_removed line naming both, and the call's request line carries its
//   request_id. The same web_search keeps today's refusal from the session's own model, from a slot that names no voice and
//   on a proxy without removeVoiceWebSearch, and a web_fetch beside it is still refused.
// - carbonRoutePreflight: a Carbon judge request goes out pinned to google-vertex with max_price at the rates of the
//   shared Carbon row in force when it runs, and reserves and settles at that row even when OpenRouter reports a lower
//   cost. The eval has closed, so the check follows the shared row and its dated schedule and names no rate of its own:
//   $2 and $10 before 2026-12-08T00:00:00Z, $4 and $20 from then on.
// Run: bun src/trial/review/proxy-preflight.ts. It prints both reports as JSON and exits 0 when every check passes, else
// 2 with an E_RM_PROXY_PREFLIGHT line naming each failed check.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatPrice, openRouterRouting, priceRequest, removeWebSearchTools, reservationMicros } from "../../runner/pricing/prices.ts";
import { classifyProviderResponse } from "../../rig/preflight-gate.ts";
import { MeteringProxy, type BindRequest } from "../../runner/proxy/metering-proxy.ts";
import type { CallOutcome, CellAttempt, LedgerReply, Reservation, ReservationLedger } from "../../types.ts";

export { classifyProviderResponse };

export const RECORDED_VOICE_REQUEST = join(import.meta.dir, "recorded", "codex-0.170-voice-request.json");
export const MAIN = "anthropic:claude-opus-5-5";
export const VOICE = "openai:gpt-6.2-sol";
export const CARBON = "google/gemini-4-carbon";
/** The tool gstack's web_search "cached" stands for, in the Responses shape: hosted web search without live access. */
export const PLANTED_WEB_SEARCH = { type: "web_search", external_web_access: false };
/** Carbon's routing from the shared price row in force at `at`: google-vertex only, max_price at the row's rates and image price. */
export const carbonRouting = (at: Date = new Date()) => openRouterRouting(chatPrice("openrouter:" + CARBON, at)!);

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
export interface PreflightReport {
  preflight: "voice-web-search" | "carbon-route" | "fail-closed-classifier";
  ok: boolean;
  checks: Check[];
}

const STUB_KEYS = { ANTHROPIC_API_KEY: "stub-not-a-key", OPENAI_API_KEY: "stub-not-a-key", OPENROUTER_API_KEY: "stub-not-a-key" };
const CELL: Omit<CellAttempt, "meter_id"> = { run_id: "rm-preflight", arm: "OS", task: "toy-unit", model: "claude-opus-5-5", trial: 1, attempt: 1 };

class MemoryLedger implements ReservationLedger {
  reservations = new Map<string, Reservation>();
  async reserve(request: { idempotency_key: string; lease_id: string; cell: CellAttempt; max_micros: number }): Promise<LedgerReply> {
    const reservation: Reservation = { reservation_id: "res_" + (this.reservations.size + 1), ...request, state: "reserved", spent_micros: null, usage: null };
    this.reservations.set(reservation.reservation_id, reservation);
    return { ok: true, reservation };
  }
  async settle(id: string, outcome: CallOutcome): Promise<LedgerReply> {
    const r = this.reservations.get(id)!;
    Object.assign(r, outcome.kind === "spent" ? { state: "settled", spent_micros: outcome.spent_micros, usage: outcome.usage } : { state: "unknown" });
    return { ok: true, reservation: r };
  }
}

type Upstream = (url: string, body: any) => Response;
interface Rig {
  proxy: MeteringProxy;
  ledger: MemoryLedger;
  sent: Array<{ url: string; body: any }>;
  journal: () => Array<Record<string, any>>;
  bind: (request: Partial<BindRequest>) => { slot: string; token: string; meter_id: string };
  call: (binding: { slot: string; token: string }, path: string, body: unknown) => Promise<Response>;
}

async function withProxy<T>(upstream: Upstream, removeVoiceWebSearch: boolean, run: (rig: Rig) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "rm-proxy-preflight-"));
  const ledger = new MemoryLedger();
  const sent: Rig["sent"] = [];
  const proxy = new MeteringProxy({
    ledger,
    leaseId: "rm-preflight",
    host: "127.0.0.1",
    managementSocket: join(dir, "management.sock"),
    managementToken: "rm-preflight-management-token",
    journal: join(dir, "journal.ndjson"),
    retry: { attempts: 1, elapsed_ms: 10_000 },
    env: STUB_KEYS,
    fetch: async (url, init) => {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ url, body });
      return upstream(url, body);
    },
    ...(removeVoiceWebSearch ? { removeVoiceWebSearch: true } : {}),
  });
  proxy.start();
  try {
    return await run({
      proxy,
      ledger,
      sent,
      journal: () => readFileSync(join(dir, "journal.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
      bind: (request) => proxy.bind({ cell: CELL, models: [MAIN, VOICE], allowance_micros: 50_000_000, ...request }),
      call: (b, path, body) => fetch("http://127.0.0.1:" + proxy.port + "/" + b.slot + path, { method: "POST", headers: { authorization: "Bearer " + b.token, "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } finally {
    proxy.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const check = (name: string, ok: boolean, detail: string): Check => ({ name, ok, detail });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** The body the proxy sent, less the fields it adds to every OpenAI Responses call. */
const withoutProxyFields = (body: any) => {
  const { max_output_tokens: _cap, service_tier: _tier, ...rest } = body;
  return rest;
};
const responsesStream = () => {
  const usage = { input_tokens: 4000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 100 }, total_tokens: 4200 };
  const events = [{ type: "response.created", response: { id: "resp_1" } }, { type: "response.completed", response: { id: "resp_1", status: "completed", usage } }];
  return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
};

/** The recorded voice request, read fresh each time. */
export const recordedVoiceRequest = (): Record<string, any> => JSON.parse(readFileSync(RECORDED_VOICE_REQUEST, "utf8"));

/** The recorded request with tools planted: in a top-level tools list and at the end of its additional_tools item. */
export function plantTools(body: Record<string, any>, ...tools: object[]): Record<string, any> {
  const out = structuredClone(body);
  const item = (out.input as any[]).find((i) => i?.type === "additional_tools");
  if (!item) throw new Error("E_USAGE: the recorded voice request has no additional_tools item to plant a tool in");
  item.tools.push(...structuredClone(tools));
  out.tools = structuredClone(tools);
  return out;
}

export async function voiceWebSearchPreflight(recorded: Record<string, any> = recordedVoiceRequest()): Promise<PreflightReport> {
  const checks: Check[] = [];
  const toolsAt = (recorded.input as any[]).findIndex((i) => i?.type === "additional_tools");
  const toolCount = (recorded.input as any[])[toolsAt]?.tools?.length ?? 0;
  await withProxy(responsesStream, true, async (rig) => {
    const voice = rig.bind({ voices: [VOICE] });
    const asRecorded = await rig.call(voice, "/openai/v1/responses", recorded);
    await asRecorded.text();
    const removedAsRecorded = rig.journal().filter((l) => l.kind === "tool_removed");
    checks.push(check("the recorded voice request passes as recorded, with nothing removed", asRecorded.status === 200 && rig.sent.length === 1 && removedAsRecorded.length === 0 && same(withoutProxyFields(rig.sent[0]!.body), recorded), "status " + asRecorded.status + ", " + rig.sent.length + " upstream send(s), " + removedAsRecorded.length + " tool_removed line(s)"));

    const planted = plantTools(recorded, PLANTED_WEB_SEARCH);
    const res = await rig.call(voice, "/openai/v1/responses", planted);
    await res.text();
    const out = rig.sent[1]?.body;
    const left = out ? removeWebSearchTools(structuredClone(out)) : [];
    const expected = { ...structuredClone(recorded), tools: [] };
    const lines = rig.journal();
    const removed = lines.filter((l) => l.kind === "tool_removed");
    const request = lines.filter((l) => l.kind === "request").at(-1);
    const meter = await rig.proxy.finalize(voice.meter_id);
    const paths = ["input[" + toolsAt + "].tools[" + toolCount + "]", "tools[0]"];
    checks.push(check("a planted web_search passes the voice's slot with every copy removed", res.status === 200 && rig.sent.length === 2 && left.length === 0 && same(withoutProxyFields(out), expected), "status " + res.status + ", " + left.length + " web_search tool(s) left in the upstream body"));
    checks.push(check("one tool_removed line names the request, the cell and both removed tools", removed.length === 1 && typeof removed[0]!.request_id === "string" && removed[0]!.cell?.arm === CELL.arm && removed[0]!.cell?.meter_id === voice.meter_id && removed[0]!.model === "gpt-6.2-sol" && same(removed[0]!.removed, paths.map((path) => ({ path, type: "web_search" }))), JSON.stringify(removed.map((l) => ({ request_id: l.request_id, removed: l.removed })))));
    checks.push(check("the sent call's request line carries the removal's request_id, and the meter counts both tools", request?.request_id === removed[0]?.request_id && meter.web_search_removed === 2, "request line request_id " + (request?.request_id ?? "none") + ", meter web_search_removed " + (meter.web_search_removed ?? 0)));

    const before = rig.sent.length;
    const mixed = await rig.call(voice, "/openai/v1/responses", plantTools(recorded, PLANTED_WEB_SEARCH, { type: "web_fetch" }));
    const refusal = rig.journal().filter((l) => l.kind === "refusal").at(-1);
    checks.push(check("a web_fetch beside it is still refused, with the removal's request_id on the refusal", mixed.status === 402 && rig.sent.length === before && refusal?.code === "E_ALLOWANCE" && typeof refusal?.request_id === "string", "status " + mixed.status + ", refusal " + (refusal?.code ?? "none")));

    const main = await rig.call(voice, "/anthropic/v1/messages", { model: "claude-opus-5-5", max_tokens: 1000, messages: [{ role: "user", content: "review" }], tools: [{ type: "web_search", name: "web_search" }] });
    checks.push(check("web_search from the session's own model keeps today's refusal", main.status === 402 && rig.sent.length === before, "status " + main.status));

    const plain = rig.bind({});
    const noVoice = await rig.call(plain, "/openai/v1/responses", planted);
    checks.push(check("a slot that names no voice keeps today's refusal", noVoice.status === 402 && rig.sent.length === before, "status " + noVoice.status));
  });
  await withProxy(responsesStream, false, async (rig) => {
    const voice = rig.bind({ voices: [VOICE] });
    const res = await rig.call(voice, "/openai/v1/responses", plantTools(recorded, PLANTED_WEB_SEARCH));
    checks.push(check("a proxy without removeVoiceWebSearch keeps today's refusal for the voice", res.status === 402 && rig.sent.length === 0 && !rig.journal().some((l) => l.kind === "tool_removed"), "status " + res.status));
  });
  return { preflight: "voice-web-search", ok: checks.every((c) => c.ok), checks };
}

/** A judge request as the Carbon judge sends one: chat completions, text only, its own output cap. */
export const carbonJudgeRequest = () => ({ model: CARBON, max_tokens: 16_000, messages: [{ role: "user", content: "Planted preflight brief: the bug and its fix, then numbered findings. Rule on each finding: names the bug, doesn't, or can't tell." }] });

export async function carbonRoutePreflight(): Promise<PreflightReport> {
  const checks: Check[] = [];
  const at = new Date();
  const row = chatPrice("openrouter:" + CARBON, at);
  const priced = (n: number | undefined): n is number => typeof n === "number" && n > 0;
  checks.push(check("the Carbon row in force holds every rate, pinned to google-vertex", !!row && priced(row.input) && priced(row.output) && priced(row.cache_read) && priced(row.cache_write) && priced(row.image) && same(row.providers, ["google-vertex"]), JSON.stringify(row ?? null)));
  if (!row) return { preflight: "carbon-route", ok: false, checks };
  const rates = "$" + row.input + " input and $" + row.output + " output";
  const usage = { prompt_tokens: 10_000, completion_tokens: 2_000, cost: 0.02 };
  const answer = () => new Response(JSON.stringify({ id: "gen-preflight", model: CARBON, provider: "Google", choices: [{ index: 0, message: { role: "assistant", content: "1: names the bug" }, finish_reason: "stop" }], usage }), { headers: { "content-type": "application/json", "x-generation-id": "gen-preflight" } });
  await withProxy(answer, false, async (rig) => {
    const judge = rig.bind({ models: ["openrouter:" + CARBON], cell: { ...CELL, arm: "judge", model: CARBON } });
    const res = await rig.call(judge, "/openrouter/v1/chat/completions", carbonJudgeRequest());
    await res.text();
    const out = rig.sent[0]?.body;
    checks.push(check("the judge request goes out pinned to google-vertex with max_price at the row in force", res.status === 200 && same(out?.provider, carbonRouting(at)), "status " + res.status + ", row " + rates + ", provider " + JSON.stringify(out?.provider ?? null)));
    const reservation = [...rig.ledger.reservations.values()][0];
    const price = out ? priceRequest("openrouter", out, 16_000, "/v1/chat/completions") : null;
    checks.push(check("it reserves at the row in force", !!price && price.input === row.input && price.output === row.output && reservation?.max_micros === reservationMicros(price), "reserved " + (reservation?.max_micros ?? "nothing") + " micros at " + rates));
    const settled = usage.prompt_tokens * row.input + usage.completion_tokens * row.output;
    checks.push(check("it settles at the row even when OpenRouter reports a lower cost", reservation?.state === "settled" && reservation.spent_micros === settled, "settled " + (reservation?.spent_micros ?? "nothing") + " micros, expected " + settled + "; OpenRouter reported " + usage.cost * 1e6));
  });
  return { preflight: "carbon-route", ok: checks.every((c) => c.ok), checks };
}

/**
 * Shared fail-closed provider response classifier check: proves clean 200 responses pass while
 * HTTP 401/402/403/429 and empty HTTP 200 variants fail closed through the shared preflight-gate classifier.
 */
export async function failClosedClassifierPreflight(): Promise<PreflightReport> {
  const checks: Check[] = [];
  let nextResponse: () => Response = () => new Response("", { status: 200 });
  await withProxy(() => nextResponse(), false, async (rig) => {
    const judge = rig.bind({ models: ["openrouter:" + CARBON], cell: { ...CELL, arm: "judge", model: CARBON } });
    const req = () => rig.call(judge, "/openrouter/v1/chat/completions", carbonJudgeRequest());

    nextResponse = () =>
      new Response(
        JSON.stringify({
          id: "gen-ok",
          model: CARBON,
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const okRes = await req();
    const okBody = await okRes.text();
    const okClass = classifyProviderResponse("openrouter", okRes.status, okBody);
    checks.push(check("clean 200 passes shared classifier", okRes.status === 200 && okClass.ok, okClass.detail));

    for (const [status, wantKind] of [[401, "auth_rejected"], [402, "prepayment_depleted"], [403, "auth_rejected"], [429, "rate_limited"]] as const) {
      const direct = classifyProviderResponse("openrouter", status, JSON.stringify({ error: { code: status, message: "refused" } }));
      checks.push(check("HTTP " + status + " fails closed as " + wantKind, !direct.ok && direct.kind === wantKind && direct.code === "E_PROVIDER_PREFLIGHT", direct.detail));
    }

    nextResponse = () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401, headers: { "content-type": "application/json" } });
    const proxy401 = await req();
    const proxy401Body = await proxy401.text();
    checks.push(check("proxy turns upstream 401 into fail-closed E_KEY_REJECTED", proxy401.status === 502 && proxy401Body.includes("E_KEY_REJECTED"), "status " + proxy401.status));

    nextResponse = () => new Response("", { status: 200, headers: { "content-type": "application/json" } });
    const emptyRes = await req();
    const emptyBody = await emptyRes.text();
    const emptyClass = classifyProviderResponse("openrouter", emptyRes.status, emptyBody);
    const emptyLedger = [...rig.ledger.reservations.values()].at(-1);
    checks.push(check("empty HTTP 200 fails closed as empty_200 without $0 billing", !emptyClass.ok && emptyClass.kind === "empty_200" && emptyLedger?.state === "unknown", emptyClass.detail + "; state=" + emptyLedger?.state));

    const errorIn200 = classifyProviderResponse("openrouter", 200, JSON.stringify({ error: { code: 402, message: "prepayment depleted" } }));
    checks.push(check("JSON error inside HTTP 200 fails closed as empty_200", !errorIn200.ok && errorIn200.kind === "empty_200", errorIn200.detail));

    const emptyContent = classifyProviderResponse("openrouter", 200, JSON.stringify({ choices: [{ message: { role: "assistant", content: "", reasoning: "thought" } }], usage: { prompt_tokens: 10, completion_tokens: 16, total_tokens: 26 } }));
    checks.push(check("empty assistant content inside HTTP 200 fails closed as empty_200", !emptyContent.ok && emptyContent.kind === "empty_200", emptyContent.detail));
  });
  return { preflight: "fail-closed-classifier", ok: checks.every((c) => c.ok), checks };
}

if (import.meta.main) {
  const reports = [await voiceWebSearchPreflight(), await carbonRoutePreflight(), await failClosedClassifierPreflight()];
  console.log(JSON.stringify(reports, null, 2));
  const failed = reports.flatMap((r) => r.checks.filter((c) => !c.ok).map((c) => r.preflight + ": " + c.name));
  if (failed.length) {
    console.error("E_RM_PROXY_PREFLIGHT: " + failed.join("; "));
    process.exit(2);
  }
}
