#!/usr/bin/env bun
import { runCli } from "./cli.ts";
export {
  computeClassBreakdown,
  computeConfusionMatrix,
  computeOrderingInvariants,
  loadCasesFromPaths,
  renderDiffMarkdown3Way,
  runCli,
  scoreSuiteAll,
  scoreSuiteWithVersion,
} from "./cli.ts";
export { compareArmsV3, scoreDelegationStreamV3 } from "./scorer-v3.ts";

if (import.meta.main) {
  runCli(process.argv.slice(2));
}
