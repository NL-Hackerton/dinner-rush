// Recipe structuring benchmark: can the model turn a pasted recipe into dinner_recipe_add step lines?
//
// The model gets the same tool description the agent sees and returns the tool arguments as JSON.
// The step lines then go through the plugin's real parser (parseStepLine). Scored against
// hand-written expectations in bench/pasted/recipes.json:
//   - steps: same number of steps
//   - equipment: each step's equipment matches, in order
//   - minutes: each step's duration matches, in order
//   - ovenTemp: each oven step's temperature matches
//
// Usage: node bench/recipes.ts [--model qwen3:4b-instruct]

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RECIPE_ADD_DESCRIPTION, parseStepLine } from "../src/plugin/recipes.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const model = args.get("model") ?? "qwen3:4b-instruct";
const ollama = process.env.OLLAMA_HOST ?? "http://localhost:11434";

type Expected = [string, number, number | null][];
const cases = JSON.parse(readFileSync(join(root, "bench", "pasted", "recipes.json"), "utf8")) as { name: string; text: string; expected: Expected }[];

const TOOL = `Tool dinner_recipe_add: ${RECIPE_ADD_DESCRIPTION}
Parameters: {"name": string, "steps": string[]}`;

async function ask(text: string): Promise<string> {
  const res = await fetch(`${ollama}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, format: "json", options: { temperature: 0 }, messages: [{ role: "user", content: text }] }),
  });
  const body = (await res.json()) as { message?: { content?: string } };
  return body.message?.content ?? "";
}

const rows = [];
const totals = { steps: 0, equipment: 0, minutes: 0, ovenTemp: 0, parsed: 0 };
for (const c of cases) {
  const raw = await ask(`${TOOL}\n\nThe user pasted this recipe for "${c.name}":\n${c.text}\n\nAnswer with the tool arguments as JSON only.`);
  let steps: ReturnType<typeof parseStepLine>[] = [];
  let error: string | undefined;
  try {
    const lines = (JSON.parse(raw) as { steps?: unknown }).steps;
    if (!Array.isArray(lines)) throw new Error("no steps array");
    steps = lines.map((l, i) => parseStepLine(String(l), i));
  } catch (err) {
    error = (err as Error).message;
  }
  const exp = c.expected;
  const sameCount = !error && steps.length === exp.length;
  const norm = (e: string) => (e === "none" ? "counter" : e); // both mean "no oven or burner"
  const eq = sameCount && steps.every((s, i) => norm(s.equipment) === norm(exp[i][0]));
  const mins = sameCount && steps.every((s, i) => s.minutes === exp[i][1]);
  const temps = sameCount && steps.every((s, i) => exp[i][2] === null || s.ovenTempC === exp[i][2]);
  if (!error) totals.parsed++;
  if (sameCount) totals.steps++;
  if (eq) totals.equipment++;
  if (mins) totals.minutes++;
  if (temps) totals.ovenTemp++;
  rows.push({ name: c.name, error, steps: steps.map((s) => [s.equipment, s.minutes, s.ovenTempC ?? null]), expected: exp, sameCount, eq, mins, temps });
  console.log(`${c.name}: ${error ?? `${steps.length}/${exp.length} steps, equipment ${eq}, minutes ${mins}, temps ${temps}`}`);
}
const outDir = join(root, "bench", "results");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, `recipes-${model.replace(/[^a-z0-9.-]+/gi, "_")}.json`), JSON.stringify({ model, generatedAt: new Date().toISOString(), totals, n: cases.length, rows }, null, 2));
console.log(`Of ${cases.length}: parsed ${totals.parsed}, step count ${totals.steps}, equipment ${totals.equipment}, minutes ${totals.minutes}, oven temps ${totals.ovenTemp}`);
