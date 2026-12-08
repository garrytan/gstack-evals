// The shape check a ledger reader applied to every record file at base commit 7ffde489, before a line item could hold
// a shared budget. It is planted here unchanged, with the small helpers it used, so that a test can ask what a reader
// from before this change does with a file written after it. It is a fixture: nothing outside tests imports it.

import { isAbsolute } from "node:path";

const ITEM_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const isMicros = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const isTime = (text: unknown): boolean => typeof text === "string" && !Number.isNaN(Date.parse(text));
const isSkillList = (skills: unknown): skills is string[] => Array.isArray(skills) && skills.length > 0 && skills.every((s) => typeof s === "string" && ITEM_NAME.test(s)) && new Set(skills).size === skills.length;
const isHolder = (h: unknown): boolean => {
  const x = h as { dir?: unknown; nonce?: unknown } | null;
  return typeof x === "object" && x !== null && Object.keys(x).length === 2 && typeof x.dir === "string" && isAbsolute(x.dir) && typeof x.nonce === "string" && x.nonce.length > 0;
};

export function baseIsRecordFile(f: unknown): boolean {
  const r = f as any;
  if (typeof r !== "object" || r === null || (r.schema !== 1 && !(r.kind === "approval" && r.schema === 2)) || typeof r.item !== "string" || !ITEM_NAME.test(r.item) || !Number.isSafeInteger(r.seq)) return false;
  if (r.kind === "approval") {
    const member = r.program === undefined ? r.skills === undefined && r.schema === 1 : r.schema === 2 && r.action === "init" && ITEM_NAME.test(r.program) && isSkillList(r.skills);
    return isMicros(r.cap_micros) && Array.isArray(r.quotes) && r.quotes.length > 0 && (r.action === "init" ? r.admission === "required" || r.admission === "warn" : r.admission === undefined) && member;
  }
  if (r.kind === "lease") return isMicros(r.reserved_micros) && typeof r.lease_id === "string" && typeof r.run_id === "string" && isTime(r.expires_at) && (r.holder === undefined || isHolder(r.holder)) && (r.beside === undefined || (typeof r.beside === "string" && r.beside.length > 0));
  if (r.kind === "stop") return typeof r.lease_id === "string" && typeof r.run_id === "string" && typeof r.scope === "string" && r.scope.length > 0 && isTime(r.at);
  return r.kind === "close" && isMicros(r.spent_micros) && isMicros(r.unknown_micros) && isMicros(r.unknown_calls) && typeof r.lease_id === "string" && (r.cap_stop === undefined || (typeof r.cap_stop === "string" && r.cap_stop.length > 0));
}
