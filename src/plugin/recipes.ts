import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Dish, Equipment, Step } from "../engine/types.ts";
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

/** Resolve a free-form dish reference ("mashed potatoes", "mashed-potatoes") to a recipe. */
export function findRecipe(recipes: Map<string, Dish>, ref: string): Dish | undefined {
  const key = slug(ref);
  if (recipes.has(key)) return recipes.get(key);
  for (const d of recipes.values()) {
    if (slug(d.name) === key) return d;
  }
  for (const d of recipes.values()) {
    if (d.id.includes(key) || key.includes(d.id) || slug(d.name).includes(key)) return d;
  }
  return undefined;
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
 * Parse one step line written as `label; duration; equipment[ temp]; flags`.
 * Example: "Roast the turkey; 3h; oven 165C; hands-off; rest 30; hold 20".
 * Throws with a corrective message when the line cannot be understood.
 */
export function parseStepLine(line: string, index: number): Step {
  const parts = line.split(";").map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) {
    throw new Error(
      `Step ${index + 1} "${line}" needs at least "label; duration". Example: "Roast the turkey; 3h; oven 165C; hands-off; rest 30"`,
    );
  }
  const label = parts[0];
  const rest = parts.slice(1).join(" ; ");
  const minutes = parseMinutes(rest);
  if (!minutes || minutes <= 0) {
    throw new Error(`Step ${index + 1} "${line}" has no duration. Write it like "45 min" or "1h 30m".`);
  }
  const equipment = parseEquipment(rest) !== "none" ? parseEquipment(rest) : parseEquipment(label);
  const ovenTempC = equipment === "oven" ? parseTempC(rest) ?? 180 : undefined;
  let handsOn = equipment !== "oven" && equipment !== "none";
  if (/hands[- ]?on|active|stir/i.test(rest)) handsOn = true;
  if (/hands[- ]?off|passive|unattended/i.test(rest)) handsOn = false;
  const restM = rest.match(/\brest(?:ing)?\s*(\d+)/i);
  const holdM = rest.match(/\bhold\s*(\d+)/i);
  const step: Step = {
    id: `s${index + 1}`,
    label,
    minutes,
    equipment,
    handsOn,
  };
  if (ovenTempC !== undefined) step.ovenTempC = ovenTempC;
  if (restM) step.minGapAfterMinutes = parseInt(restM[1], 10);
  if (holdM) step.maxHoldMinutes = parseInt(holdM[1], 10);
  return step;
}
