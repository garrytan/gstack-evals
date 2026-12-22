#!/usr/bin/env bun
import { runCli } from "./cli.ts";
export { loadCases, renderReport, runCli, scoreSuite, scoreSuiteAll } from "./cli.ts";
export { compareArmsV4, scoreDelegationStreamV4 } from "./scorer-v4.ts";

if (import.meta.main) runCli(process.argv.slice(2));
