/**
 * Replan scenarios: plan each bundled scenario's menu, apply the event at its time, and report
 * the result of dinner_replan's engine: rule violations, serve-time shift and how many steps moved.
 * Usage: node bench/scenarios.ts
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, minutesBetween, plan, replan } from "../src/engine/index.ts";
import type { PlanInput } from "../src/engine/types.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = <T>(p: string): T => JSON.parse(readFileSync(join(root, "data", p), "utf8")) as T;

interface Scenario { id: string; description: string; menu: string; nowOffsetMinutes: number; event: Parameters<typeof replan>[2] }

const rows = readdirSync(join(root, "data", "scenarios")).sort().map((f) => {
  const sc = read<Scenario>(`scenarios/${f}`);
  const input = read<PlanInput>(`menus/${sc.menu}.json`);
  const before = plan(input).schedule!;
  const out = replan(input, before, sc.event, sc.nowOffsetMinutes);
  const after = out.result.schedule;
  if (!after) return { id: sc.id, description: sc.description, feasible: false, reason: out.result.infeasible?.reason };
  const shift = minutesBetween(before.serveAt, after.serveAt);
  const old = new Map(before.steps.map((s) => [`${s.dishId}:${s.stepId}`, s.start]));
  const moved = after.steps.filter((s) => old.get(`${s.dishId}:${s.stepId}`) !== s.start + shift).length;
  return { id: sc.id, description: sc.description, feasible: true, violations: check(out.input, after).length, serveShiftMinutes: shift, stepsMoved: moved, steps: after.steps.length, note: out.result.infeasible?.reason };
});

for (const r of rows) console.log(`${r.id}: ${r.feasible ? `${r.violations} violations, serve ${r.serveShiftMinutes! >= 0 ? "+" : ""}${r.serveShiftMinutes} min, ${r.stepsMoved}/${r.steps} steps moved${"note" in r && r.note ? ` (${r.note})` : ""}` : `infeasible: ${r.reason}`}`);
const ok = rows.filter((r) => r.feasible && r.violations === 0).length;
console.log(`${ok}/${rows.length} scenarios replanned with 0 violations`);
mkdirSync(join(root, "bench", "results"), { recursive: true });
writeFileSync(join(root, "bench", "results", "scenarios.json"), JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2));
