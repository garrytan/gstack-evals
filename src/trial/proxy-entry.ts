// The metering proxy inside its container (U9). The evaluator writes config.json into the proxy's directory, mounts
// that directory, the local ledger's directory and gstack-evals' src read-only, and passes the provider keys and the
// management credential through the proxy env allowlist. The trial listener binds the container's address on the
// internal trial network; the management socket sits in the mounted directory, on the evaluator side only. A config's
// upstream, which only keyless end-to-end checks set, sends every upstream call to that base URL instead.
import { readFileSync } from "node:fs";
import { openLocalLedger } from "../runner/ledger/local.ts";
import { MeteringProxy, type RetryBudget } from "../runner/proxy/metering-proxy.ts";

export interface ProxyConfig {
  lease_id: string;
  /** The local SQLite ledger, at the same path as on the evaluator. */
  ledger: string;
  journal: string;
  socket: string;
  host: string;
  port: number;
  retry: RetryBudget;
  /** Test only: a base URL every upstream call goes to in place of the provider's, keeping its path, so a keyless end-to-end check can stand a stub model server behind the real proxy container. A paid run never sets it. */
  upstream?: string;
  /** Top-level request fields every request line in the journal records (MeteringProxy's requestFields). */
  request_fields?: string[];
  /** Remove the hosted web_search tool from each slot's voice requests (MeteringProxy's removeVoiceWebSearch). */
  remove_voice_web_search?: boolean;
  /** Bounded wait (ms) for transient same-slot in-flight reservations to settle before returning 402 E_ALLOWANCE (MeteringProxy's reservationWaitMs). */
  reservation_wait_ms?: number;
  /** Output-token cap per call (MeteringProxy's maxOutputTokens). */
  max_output_tokens?: number;
  /** Clamp client output-token caps above max_output_tokens instead of returning 400 (MeteringProxy's clampMaxOutputTokens). */
  clamp_max_output_tokens?: boolean;
  /** Opt-in warm-slot cache-aware slot allowance reservation (MeteringProxy's cacheAwareReserve). */
  cache_aware_reserve?: boolean;
  /** Safety margin fraction for warm-slot cache-aware reservation (MeteringProxy's cacheReserveMargin). */
  cache_reserve_margin?: number;
}

if (import.meta.main) {
  const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as ProxyConfig;
  const proxy = new MeteringProxy({
    ledger: openLocalLedger({ path: config.ledger, rule: "the run's local ledger" }),
    leaseId: config.lease_id,
    host: config.host,
    port: config.port,
    managementSocket: config.socket,
    managementToken: process.env.GSTACK_EVALS_PROXY_TOKEN ?? "",
    journal: config.journal,
    retry: config.retry,
    env: process.env,
    ...(config.request_fields ? { requestFields: config.request_fields } : {}),
    ...(config.remove_voice_web_search ? { removeVoiceWebSearch: true } : {}),
    ...(config.reservation_wait_ms !== undefined ? { reservationWaitMs: config.reservation_wait_ms } : {}),
    ...(config.max_output_tokens !== undefined ? { maxOutputTokens: config.max_output_tokens } : {}),
    ...(config.clamp_max_output_tokens ? { clampMaxOutputTokens: true } : {}),
    ...(config.cache_aware_reserve ? { cacheAwareReserve: true } : {}),
    ...(config.cache_reserve_margin !== undefined ? { cacheReserveMargin: config.cache_reserve_margin } : {}),
    ...(config.upstream ? { fetch: (url: string, init: RequestInit) => fetch(config.upstream!.replace(/\/+$/, "") + new URL(url).pathname + new URL(url).search, init) } : {}),
  });
  proxy.start();
  console.log("PROXY_READY " + config.host + ":" + proxy.port);
  const stop = () => {
    proxy.stop();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
