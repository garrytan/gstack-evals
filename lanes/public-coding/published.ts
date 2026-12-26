// Snorkel's published results per task, reduced to counts. opus = [good enough to merge, solved, attempts] for Opus 5 and 5.5
// at medium to extra high effort; everyone = percent good enough to merge over all published models.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Published { task: string; project: string; kind: string; everyone: number; opus: [number, number, number] }
export const published: Published[] = JSON.parse(readFileSync(join(import.meta.dir, "published.json"), "utf8"));

export const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
