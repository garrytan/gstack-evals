// Copyright (c) 2026 Garry Tan. MIT License.
// Whether a judge reply was refused or cut off (workbench plan section 3.3, GST-3226), read through the adapter's
// providerStop (src/adapters/judge.ts) so every lane reads the same allowlisted stop fields. refused is a provider
// refusal (a structured refusal part or a refusal stop) or a safety filter (OpenAI's content_filter incompletion,
// OpenRouter's content_filter finish); truncated is a reply that stopped at its output or context limit. Both stay false
// for a natural stop, an error body, a missing stop field or an unlisted value: those are not a judge's answer being
// refused or cut, and the caller reads them from stop.class. Lanes frozen with their own reading keep it (the
// autoplan-audit copy counts every OpenAI incompletion as truncated).
import { providerStop } from "../adapters/judge.ts";
import type { Provider } from "../runner/pricing/prices.ts";
import type { ProviderStop } from "../types.ts";

export interface ReplyStop { stop: ProviderStop; refused: boolean; truncated: boolean }

export function replyStop(provider: Provider, body: unknown): ReplyStop {
  const stop = providerStop(provider, body);
  return { stop, refused: stop.class === "refusal" || stop.class === "filtered", truncated: stop.class === "truncated" };
}
