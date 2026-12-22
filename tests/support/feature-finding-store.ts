// Eval runners record every finished run in the user's state directory by default. Tests finish runs too, so this always
// sends their records to a temporary store, even when the caller's shell names a real one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ff-test-store-"));
process.env.GSTACK_EVALS_FEATURE_FINDING_STORE = join(dir, "store.json");
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
