import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { Dish, Equipment, Step } from "../engine/types.ts";
import { ToolInputError } from "./errors.ts";
import { readUserRecipes } from "./state.ts";

const BUNDLED_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "recipes");

export function bundledRecipes(): Dish[] {
  if (!existsSync(BUNDLED_DIR)) return [];
  return readdirSync(BUNDLED_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(BUNDLED_DIR, f), "utf8")) as Dish);
}

/** User recipes override bundled ones with the same id. */
export function allRecipes(workspaceDir: string): Map<string, Dish> {
  const map = new Map<string, Dish>();
  for (const d of bundledRecipes()) map.set(d.id, d);
  for (const d of readUserRecipes(workspaceDir)) map.set(d.id, d);
  return map;
}

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** Recipe id for a dish name; names without Latin letters or digits get a stable hashed id. */
export function recipeId(name: string): string {
  return slug(name) || `recipe-${createHash("sha1").update(name.trim()).digest("hex").slice(0, 8)}`;
}

const words = (text: string) => slug(text).split("-").filter(Boolean);

/**
 * Resolve a free-form dish reference ("mashed potatoes", "turkey") to a recipe.
 * Exact id or name wins; otherwise every word of the reference must appear in the
 * recipe's id or name, and the closest match (fewest extra words) is chosen.
 * Throws when two recipes match equally well.
 */
export function findRecipe(recipes: Map<string, Dish>, ref: string): Dish | undefined {
  const key = recipeId(ref);
  if (recipes.has(key)) return recipes.get(key);
  for (const d of recipes.values()) if (recipeId(d.name) === key) return d;
  const want = words(ref);
  if (want.length === 0) return undefined;
  // Matches on the display name rank before matches that only hit the id ("turkey" → "Roast turkey", not "turkey-gravy" named "Gravy").
  const scored = [...recipes.values()]
    .map((d) => {
      const name = new Set(words(d.name));
      const all = new Set([...words(d.id), ...name]);
      const inName = want.every((w) => name.has(w));
      return { d, ok: inName || want.every((w) => all.has(w)), extra: (inName ? 0 : 100) + (inName ? name.size : all.size) - want.length };
    })
    .filter((x) => x.ok)
    .sort((a, b) => a.extra - b.extra);
  if (scored.length > 1 && scored[0].extra === scored[1].extra) {
    throw new ToolInputError(`"${ref}" could mean ${scored.filter((x) => x.extra === scored[0].extra).map((x) => x.d.id).join(" or ")}; use the exact id.`);
  }
  return scored[0]?.d;
}

function parseMinutes(text: string): number | undefined {
  let total = 0;
  let found = false;
  const h = text.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/i);
  if (h) {
    total += Math.round(parseFloat(h[1]) * 60);
    found = true;
  }
  const m = text.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/i);
  if (m) {
    total += parseInt(m[1], 10);
    found = true;
  }
  return found ? total : undefined;
}

function parseTempC(text: string): number | undefined {
  const t = text.match(/(\d{2,3})\s*°?\s*([CF])\b/i);
  if (!t) return undefined;
  const v = parseInt(t[1], 10);
  return t[2].toUpperCase() === "F" ? Math.round(((v - 32) * 5) / 9 / 5) * 5 : v;
}

function parseEquipment(text: string): Equipment {
  if (/\b(oven|roast|bake|broil)\b/i.test(text)) return "oven";
  if (/\b(burner|stove|stovetop|hob|boil|simmer|saute|sauté|fry|pan|pot)\b/i.test(text)) return "burner";
  if (/\b(counter|prep|chop|mix|assemble|mash|whisk)\b/i.test(text)) return "counter";
  return "none";
}

/**
 * Parse all step lines of a recipe. A line that is only a rest ("Rest 15 minutes",
 * "rest 5", "Let it rest 10 min; rest 10") becomes the rest gap of the step before it,
 * because resting needs no equipment and no cook. A step written as "0 min" counts as 1 minute.
 */
export function parseSteps(lines: readonly string[]): Step[] {
  const steps: Step[] = [];
  for (const raw of lines) {
    const line = String(raw).trim();
    const label = line.split(";")[0].trim();
    if (/^(let\s+(it|them)\s+)?rest(ing)?\b/i.test(label) && steps.length > 0) {
      const minutes = parseMinutes(line) ?? Number(line.match(/(\d+)/)?.[1] ?? NaN);
      if (Number.isFinite(minutes)) {
        const prev = steps[steps.length - 1];
        prev.minGapAfterMinutes = Math.max(prev.minGapAfterMinutes ?? 0, minutes);
        continue;
      }
    }
    steps.push(parseStepLine(line.replace(/;\s*0\s*(m|min|mins|minutes)\b/i, "; 1 min"), steps.length));
  }
  return steps;
}

export const RECIPE_ADD_DESCRIPTION =
  'Save a recipe the user pasted. One string per step: "label; duration; equipment[ temp]; hands-on|hands-off; rest N; hold N". Example step: "Roast the turkey; 3h; oven 165C; hands-off; rest 30". Resting or waiting after a step is written as "rest N" on that step, not as a separate step. Show the parsed steps to the user to confirm.';

/**
 * Parse one step line written as `label; duration; equipment[ temp]; flags`.
 * Example: "Roast the turkey; 3h; oven 165C; hands-off; rest 30; hold 20".
 * Throws a ToolInputError with a corrective message when the line cannot be understood.
 */
export function parseStepLine(line: string, index: number): Step {
  const parts = line.split(";").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) {
    throw new ToolInputError(
      `Step ${index + 1} "${line}" needs at least "label; duration". Example: "Roast the turkey; 3h; oven 165C; hands-off; rest 30"`,
    );
  }
  const label = parts[0];
  const clauses = parts.slice(1);
  const isRest = (c: string) => /^rest(ing)?\b/i.test(c);
  const isHold = (c: string) => /^hold\b/i.test(c);
  const main = clauses.filter((c) => !isRest(c) && !isHold(c));
  const minutes = main.map(parseMinutes).find((m) => m !== undefined);
  if (!minutes || minutes <= 0) {
    throw new ToolInputError(`Step ${index + 1} "${line}" has no duration. Write it like "45 min" or "1h 30m".`);
  }
  const body = main.join(" ; ");
  const equipment = parseEquipment(body) !== "none" ? parseEquipment(body) : parseEquipment(label);
  const ovenTempC = equipment === "oven" ? parseTempC(body) ?? 180 : undefined;
  let handsOn = equipment !== "oven" && equipment !== "none";
  if (/hands[- ]?on|active|stir/i.test(body)) handsOn = true;
  if (/hands[- ]?off|passive|unattended/i.test(body)) handsOn = false;
  const restClause = clauses.find(isRest);
  const holdClause = clauses.find(isHold);
  const clauseMinutes = (c: string) => parseMinutes(c) ?? (c.match(/(\d+)/) ? parseInt(c.match(/(\d+)/)![1], 10) : undefined);
  const step: Step = { id: `s${index + 1}`, label, minutes, equipment, handsOn };
  if (ovenTempC !== undefined) step.ovenTempC = ovenTempC;
  const restMinutes = restClause ? clauseMinutes(restClause) : undefined;
  const holdMinutes = holdClause ? clauseMinutes(holdClause) : undefined;
  if (restMinutes !== undefined) step.minGapAfterMinutes = restMinutes;
  if (holdMinutes !== undefined) step.maxHoldMinutes = holdMinutes;
  return step;
}
