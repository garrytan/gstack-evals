// Copyright (c) 2026 Garry Tan. MIT License.
// Registry of all 6 Category 1 historical ecosystem/dependency/CVE regression tasks.

import type { Cat1TaskDefinition } from "../types.ts";
import { VITE8_ROLLDOWN_TASK } from "./vite8-rolldown.ts";
import { TS6_COMPILER_TASK } from "./ts6-compiler.ts";
import { BUN14_RUNTIME_TASK } from "./bun14-runtime.ts";
import { NGINX_H2_UNDERFLOW_TASK } from "./nginx-h2-underflow.ts";
import { RSC_FLIGHT_GUARD_TASK } from "./rsc-flight-guard.ts";
import { NEXTJS_HEADER_SMUGGLE_TASK } from "./nextjs-header-smuggle.ts";

export const ALL_CAT1_TASKS: readonly Cat1TaskDefinition[] = [
  VITE8_ROLLDOWN_TASK,
  TS6_COMPILER_TASK,
  BUN14_RUNTIME_TASK,
  NGINX_H2_UNDERFLOW_TASK,
  RSC_FLIGHT_GUARD_TASK,
  NEXTJS_HEADER_SMUGGLE_TASK,
] as const;

export function getCat1TaskById(taskId: string): Cat1TaskDefinition {
  const found = ALL_CAT1_TASKS.find((t) => t.id === taskId);
  if (!found) {
    throw new Error(`Unknown Category 1 task id: ${taskId}`);
  }
  return found;
}
