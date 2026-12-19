// Baseline benchmark: can a language model write a valid cooking schedule on its own?
//
// For every bundled menu the model receives the full recipe data (steps, minutes,
// equipment, temperatures, rest and hold limits, kitchen size) and must return a
// schedule as JSON. The same `check()` used by the plugin then counts rule
// violations. Dinner Rush's own `plan()` is scored with the identical checker.
//
// Usage: node bench/baseline.ts [--engine ollama|codex] [--model qwen3:4b-instruct] [--variant plain|stepwise|both] [--menus easy-01,hard-02]
// The ollama engine needs a local Ollama server (http://localhost:11434); the codex engine needs a signed-in
// Codex CLI (`codex exec`). Results go to bench/results/.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { check, plan } from "../src/engine/index.ts";
import type { PlanInput, Schedule, ScheduledStep, Violation } from "../src/engine/types.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const engine = args.get("engine") ?? "ollama";
const model = args.get("model") ?? (engine === "codex" ? "gpt-6.3-astra" : "qwen3:4b-instruct");
const variants = (args.get("variant") ?? "both") === "both" ? ["plain", "stepwise"] : [args.get("variant")!];
const only = args.get("menus")?.split(",");
const ollama = process.env.OLLAMA_HOST ?? "http://localhost:11434";

const menuDir = join(root, "data", "menus");
const menus = readdirSync(menuDir)
  .filter((f) => f.endsWith(".json") && (!only || only.includes(f.replace(/\.json$/, ""))))
  .sort()
  .map((f) => ({ id: f.replace(/\.json$/, ""), input: JSON.parse(readFileSync(join(menuDir, f), "utf8")) as PlanInput }));

const RULES = `Rules:
- Every step of every dish must appear exactly once, with end - start equal to its minutes.
- Steps of one dish run in the listed order. After a step, wait at least its minGapAfterMinutes before the next step of that dish.
- The wait between consecutive steps of a dish (and between the last step and serving) may not exceed minGapAfterMinutes + maxHoldMinutes, when maxHoldMinutes is given.
- Times are integer minutes relative to the serve time: 0 = serving, -60 = one hour before. The last step of each dish must end at or before 0.
- No step may start before the earliest start (earliestStartMinutes in the meal data; cooking cannot begin earlier).
- Each oven (unit 0..ovens-1) holds at most 2 dishes at a time, and only if they need the same ovenTempC.
- Each burner (unit 0..burners-1) holds one step at a time.
- Each handsOn step needs one cook from the cooks list for its whole duration; a cook does one handsOn step at a time.`;

const FORMAT = `Answer with JSON only: {"steps":[{"dishId":"...","stepId":"...","start":-120,"end":-90,"unit":0,"cook":"Name"}]}. Include "unit" for oven and burner steps and "cook" for handsOn steps. If no schedule can satisfy every rule with serving at 0, answer {"impossible":true,"reason":"..."} instead.`;

function prompt(input: PlanInput, variant: string): string {
  const earliestStartMinutes = input.startAt ? Math.round((Date.parse(input.startAt) - Date.parse(input.serveAt)) / 60000) : undefined;
  const data = JSON.stringify({ serveAt: input.serveAt, earliestStartMinutes, kitchen: input.kitchen, dishes: input.dishes });
  const think =
    variant === "stepwise"
      ? "Work backwards from serving: first place each dish's last step so it ends at 0 (respecting hold limits), then place earlier steps. Before answering, check every oven, burner and cook for overlaps and fix them."
      : "";
  return `You are planning a meal so that all dishes are ready at the serve time.\n${RULES}\n${think}\nMeal data:\n${data}\n${FORMAT}`;
}

function askCodex(text: string): { raw: string; seconds: number } {
  const t0 = performance.now();
  const dir = mkdtempSync(join(tmpdir(), "dinner-rush-bench-"));
  try {
    const out = join(dir, "answer.txt");
    const res = spawnSync(
      "codex",
      ["exec", "-m", model, "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "-o", out, "-"],
      { cwd: dir, input: text, encoding: "utf8", timeout: 600_000 },
    );
    if (res.status !== 0) throw new Error(`codex exec failed: ${res.stderr?.slice(-400)}`);
    const raw = readFileSync(out, "utf8");
    const json = raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
    return { raw: json, seconds: (performance.now() - t0) / 1000 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function ask(text: string): Promise<{ raw: string; seconds: number }> {
  if (engine === "codex") return askCodex(text);
  const t0 = performance.now();
  const res = await fetch(`${ollama}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, format: "json", options: { temperature: 0, num_ctx: 16384 }, messages: [{ role: "user", content: text }] }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { message?: { content?: string } };
  return { raw: body.message?.content ?? "", seconds: (performance.now() - t0) / 1000 };
}

function toSchedule(input: PlanInput, raw: string): Schedule | "impossible" | undefined {
  try {
    const parsed = JSON.parse(raw) as { steps?: Partial<ScheduledStep>[]; impossible?: boolean };
    if (parsed.impossible === true) return "impossible";
    if (!Array.isArray(parsed.steps)) return undefined;
    const meta = new Map(input.dishes.flatMap((d) => d.steps.map((s) => [`${d.id}:${s.id}`, s] as const)));
    const steps = parsed.steps.map((s) => {
      const m = meta.get(`${s.dishId}:${s.stepId}`);
      return {
        dishId: String(s.dishId),
        stepId: String(s.stepId),
        label: m?.label ?? String(s.stepId),
        start: Number(s.start),
        end: Number(s.end),
        equipment: m?.equipment ?? "none",
        ...(m?.ovenTempC !== undefined ? { ovenTempC: m.ovenTempC } : {}),
        ...(typeof s.unit === "number" ? { unit: s.unit } : {}),
        ...(typeof s.cook === "string" ? { cook: s.cook } : {}),
      } satisfies ScheduledStep;
    });
    return { title: input.title, serveAt: input.serveAt, steps };
  } catch {
    return undefined;
  }
}

const countKinds = (vs: Violation[]) => vs.reduce<Record<string, number>>((acc, v) => ((acc[v.kind] = (acc[v.kind] ?? 0) + 1), acc), {});

const rows: Record<string, unknown>[] = [];
for (const { id, input } of menus) {
  const ours = plan(input);
  const oursViolations = ours.schedule ? check(input, ours.schedule) : [];
  const feasible = ours.ok;
  const row: Record<string, unknown> = {
    menu: id,
    dishes: input.dishes.length,
    steps: input.dishes.reduce((n, d) => n + d.steps.length, 0),
    feasibleAtServeTime: feasible,
    // Dinner Rush is correct when it returns a 0-violation schedule, or, for an impossible menu,
    // says so and proposes the earliest workable serve time (whose schedule also has 0 violations).
    dinnerRush: { correct: !!ours.schedule && oursViolations.length === 0, violations: oursViolations.length, servedLateMinutes: ours.infeasible?.earliestServeDelayMinutes ?? 0 },
  };
  for (const variant of variants) {
    let reply: { raw: string; seconds: number };
    try {
      reply = await ask(prompt(input, variant));
    } catch (err) {
      // One retry for transport errors (e.g. a busy local model server), then record the failure.
      try {
        reply = await ask(prompt(input, variant));
      } catch {
        // Keep only the reason, not local paths from the tool's output.
        const reason = ((err as Error).message.match(/ERROR: ([^\n]+)/)?.[1] ?? (err as Error).message.split("\n")[0]).replace(/\/Users\/[^\s`'"]+/g, "<path>");
        // A failed request (usage limit, network) is not an answer: it is left out of the score.
        row[variant] = { notMeasured: true, error: reason };
        console.log(`${id} ${variant}: request failed -> not measured`);
        continue;
      }
    }
    const { raw, seconds } = reply;
    const answer = toSchedule(input, raw);
    const secs = Math.round(seconds);
    if (answer === "impossible") {
      row[variant] = { parsed: true, saidImpossible: true, correct: !feasible, violations: null, seconds: secs };
    } else if (answer) {
      const violations = check(input, answer);
      row[variant] = { parsed: true, saidImpossible: false, correct: violations.length === 0, violations: violations.length, kinds: countKinds(violations), seconds: secs };
    } else {
      row[variant] = { parsed: false, correct: false, violations: null, seconds: secs, raw: raw.slice(0, 400) };
    }
    const r = row[variant] as { correct: boolean; violations: number | null; saidImpossible?: boolean };
    console.log(`${id} ${variant}: ${r.saidImpossible ? "said impossible" : r.violations === null ? "unparseable" : `${r.violations} violations`} -> ${r.correct ? "correct" : "wrong"} (${secs} s)`);
  }
  rows.push(row);
}

const outDir = join(root, "bench", "results");
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `baseline-${model.replace(/[^a-z0-9.-]+/gi, "_")}.json`);
// A run limited with --menus updates those rows of an earlier result file and keeps the rest.
if (only && existsSync(file)) {
  const earlier = JSON.parse(readFileSync(file, "utf8")) as { rows: Record<string, unknown>[] };
  const fresh = new Set(rows.map((r) => r.menu));
  rows.push(...earlier.rows.filter((r) => !fresh.has(r.menu)));
  rows.sort((a, b) => String(a.menu).localeCompare(String(b.menu)));
}
writeFileSync(file, JSON.stringify({ model, generatedAt: new Date().toISOString(), variants, rows }, null, 2));
for (const variant of variants) {
  const measured = rows.filter((r) => !(r[variant] as { notMeasured?: boolean }).notMeasured);
  const wrong = measured.filter((r) => !(r[variant] as { correct: boolean }).correct).length;
  const missing = rows.length - measured.length;
  console.log(`${variant}: ${wrong}/${measured.length} measured menus answered wrongly (rule violations, unparseable, or a wrong "impossible")${missing ? `; ${missing} not measured` : ""}`);
}
console.log(`Dinner Rush: ${rows.filter((r) => !(r.dinnerRush as { correct: boolean }).correct).length}/${rows.length} menus answered wrongly`);
console.log(`Wrote ${relative(root, file)}`);
