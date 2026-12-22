// Eval runners record every finished run in the user's state directory by default. Tests finish runs too, so this sends
// their records to a temporary store unless the caller already chose one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.GSTACK_EVALS_FEATURE_FINDING_STORE) {
  const dir = mkdtempSync(join(tmpdir(), "ff-test-store-"));
  process.env.GSTACK_EVALS_FEATURE_FINDING_STORE = join(dir, "store.json");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
