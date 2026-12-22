#!/usr/bin/env bun
import { runCli } from "./cli.ts";
export {
  computeClassBreakdown,
  computeConfusionMatrix,
  computeOrderingInvariants,
  loadCasesFromPaths,
  renderDiffMarkdown,
  runCli,
  scoreSuiteBoth,
  scoreSuiteWithVersion,
} from "./cli.ts";
export { compareArmsV2, scoreDelegationStreamV2 } from "./scorer-v2.ts";

if (import.meta.main) {
  runCli(process.argv.slice(2));
}
