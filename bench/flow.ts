// End-to-end flow benchmark through a running OpenClaw Gateway.
//
// For each selected menu and repetition: a fresh chat session asks the agent to plan
// the meal in plain English, then reports a delay. A run "completes" when
//   1. the agent called dinner_plan and the saved plan has 0 rule violations,
//   2. every reminder of that plan exists in OpenClaw automations,
//   3. after the delay message the plan revision advanced, has 0 violations,
//      and the automations match the new revision (old reminders removed).
//
// Usage: node bench/flow.ts --profile dinner [--menus easy-01,medium-01] [--reps 3]
// The profile must have the dinner-rush plugin enabled (timeScale > 1 recommended).

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../src/engine/index.ts";
import type { PlanInput } from "../src/engine/types.ts";
import type { PlanState } from "../src/plugin/state.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const profile = args.get("profile") ?? "dinner";
const reps = Number(args.get("reps") ?? 3);
const menus = (args.get("menus") ?? "easy-01,easy-04,medium-01,medium-03,hard-01").split(",");
const openclaw = args.get("bin") ?? "openclaw";
const planFile = join(homedir(), `.openclaw-${profile}`, "workspace", "dinner-rush", "plan.json");

function cli(cliArgs: string[]): string {
  return execFileSync(openclaw, ["--profile", profile, ...cliArgs], { encoding: "utf8", timeout: 400_000, maxBuffer: 64 * 1024 * 1024 });
}

function readState(): PlanState | undefined {
  try {
    return JSON.parse(readFileSync(planFile, "utf8")) as PlanState;
  } catch {
    return undefined;
  }
}

function savedNames(): Set<string> {
  const listing = cli(["automations", "list", "--json"]);
  const names = new Set<string>();
  for (const m of listing.matchAll(/"name"\s*:\s*"(dr-[^"]+)"/g)) names.add(m[1]);
  return names;
}

function ask(session: string, message: string): { seconds: number; tools: string[] } {
  const t0 = performance.now();
  const out = cli(["agent", "--agent", "main", "--session-key", `agent:main:${session}`, "--message", message, "--json"]);
  const tools = [...out.matchAll(/"tools"\s*:\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  return { seconds: Math.round((performance.now() - t0) / 1000), tools };
}

function describe(input: PlanInput): string {
  const clock = input.serveAt.slice(11, 16);
  const dishes = input.dishes.map((d) => d.name.toLowerCase()).join(", ");
  const k = input.kitchen;
  return `Dinner at ${clock}: ${dishes}. We have ${k.ovens} oven${k.ovens === 1 ? "" : "s"} and ${k.burners} burners; ${k.cooks.join(" and ")} ${k.cooks.length === 1 ? "is" : "are"} cooking. Plan it and set the reminders.`;
}

function matchesScheduler(state: PlanState, now: number): boolean {
  const saved = savedNames();
  const expected = state.jobs.filter((j) => Date.parse(j.reminder.at) > now).map((j) => j.name);
  const stale = [...saved].filter((n) => n.startsWith(`dr-${state.planId}-`) && !state.jobs.some((j) => j.name === n));
  return expected.every((n) => saved.has(n)) && stale.length === 0;
}

const rows: Record<string, unknown>[] = [];
for (const menu of menus) {
  const input = JSON.parse(readFileSync(join(root, "data", "menus", `${menu}.json`), "utf8")) as PlanInput;
  const firstDish = input.dishes.find((d) => d.steps.length > 1) ?? input.dishes[0];
  for (let rep = 1; rep <= reps; rep++) {
    const session = `bench-${menu}-${rep}-${Date.now()}`;
    const row: Record<string, unknown> = { menu, rep };
    try {
      const before = readState()?.planId;
      const a = ask(session, describe(input));
      const s1 = readState();
      const planned = !!s1 && s1.planId !== before && check(s1.input, s1.schedule).length === 0;
      const scheduled1 = planned && matchesScheduler(s1!, Date.now());
      const b = ask(session, `The ${firstDish.name.toLowerCase()} is running 20 minutes late.`);
      const s2 = readState();
      const replanned = !!s2 && planned && s2.planId === s1!.planId && s2.revision > s1!.revision && check(s2.input, s2.schedule).length === 0;
      const scheduled2 = replanned && matchesScheduler(s2!, Date.now());
      Object.assign(row, {
        planned,
        scheduled: scheduled1,
        replanned,
        rescheduled: scheduled2,
        completed: planned && scheduled1 && replanned && scheduled2,
        planSeconds: a.seconds,
        replanSeconds: b.seconds,
        planTools: a.tools,
        replanTools: b.tools,
      });
    } catch (err) {
      Object.assign(row, { completed: false, error: (err as Error).message.slice(0, 300) });
    }
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}

const outDir = join(root, "bench", "results");
mkdirSync(outDir, { recursive: true });
const done = rows.filter((r) => r.completed).length;
writeFileSync(join(outDir, `flow-${profile}.json`), JSON.stringify({ profile, generatedAt: new Date().toISOString(), completed: done, runs: rows.length, rows }, null, 2));
console.log(`Completed ${done}/${rows.length} full plan -> reminders -> delay -> replan -> reminders runs`);
