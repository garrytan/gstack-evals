// Copyright (c) 2026 Garry Tan. MIT License.
import { runFeatureFindingCli } from "./cli.ts";
export const main = (argv: string[]): Promise<number> => runFeatureFindingCli("reconcile", argv);
