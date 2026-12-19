import { createHash } from "node:crypto";
import type { Dish, Kitchen, PlanInput, ReplanEvent, Schedule } from "../engine/types.ts";
import { check, ganttSvg, ganttText, plan, replan, toReminders } from "../engine/index.ts";
import { automationCalls, compactReminders, formatCalls, jobName } from "./automations.ts";
import { allRecipes, findRecipe, parseStepLine, slug } from "./recipes.ts";
import {
  type JobSpec,
  type PlanState,
  hashSchedule,
  localClock,
  readKitchen,
  readPlan,
  writeArtifact,
  writeKitchen,
  writePlan,
  writeUserRecipe,
} from "./state.ts";
import { runSheetHtml, runSheetMarkdown } from "./runsheet.ts";

export interface DinnerRushConfig {
  /** Demo time-warp factor: 60 means one real minute per simulated hour. Default 1 (real time). */
  timeScale?: number;
  /** Set to false to disable the reminder guard hook (ablation experiments only). */
  guard?: boolean;
  /** Where reminder jobs run. Default "main". */
  sessionTarget?: string;
  /** IANA time zone used to read "18:00"-style serve times. Default: the Gateway's zone. */
  timeZone?: string;
}

export class ToolInputError extends Error {}

/** Offset of a time zone from UTC in minutes at a given instant. */
function zoneOffsetMinutes(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - at.getTime()) / 60000);
}

function isoWithOffset(date: Date, offsetMinutes: number): string {
  const local = new Date(date.getTime() + offsetMinutes * 60000);
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${local.toISOString().slice(0, 19)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Shift an ISO date-time by minutes, keeping its UTC offset. */
function shiftIso(iso: string, minutes: number): string {
  const m = iso.match(/([+-])(\d{2}):(\d{2})$/);
  const offset = m ? (m[1] === "-" ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 0;
  return isoWithOffset(new Date(Date.parse(iso) + minutes * 60000), offset);
}

/** Accepts ISO-8601 or a clock time like "18:00" / "6pm" (today, or tomorrow if already past). */
export function resolveServeAt(text: string, timeZone: string, now: Date): string {
  const trimmed = text.trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const d = new Date(trimmed);
    if (Number.isNaN(d.getTime())) throw new ToolInputError(`serveAt "${text}" is not a valid date-time.`);
    return isoWithOffset(d, zoneOffsetMinutes(timeZone, d));
  }
  const m = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) throw new ToolInputError(`serveAt "${text}" must look like "18:00", "6pm" or an ISO date-time.`);
  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  if (m[3]?.toLowerCase() === "pm" && hour < 12) hour += 12;
  if (m[3]?.toLowerCase() === "am" && hour === 12) hour = 0;
  const offset = zoneOffsetMinutes(timeZone, now);
  const localNow = new Date(now.getTime() + offset * 60000);
  let target = Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), hour, minute) - offset * 60000;
  if (target <= now.getTime()) target += 24 * 3600 * 1000;
  return isoWithOffset(new Date(target), offset);
}

/** Map a simulated offset (minutes relative to serve time) to a real instant. */
export function realTime(state: Pick<PlanState, "input" | "anchor" | "timeScale" | "schedule">, simOffset: number): Date {
  if (state.timeScale <= 1) return new Date(Date.parse(state.input.serveAt) + simOffset * 60000);
  return new Date(Date.parse(state.anchor) + (simOffset - firstStart(state.schedule)) * (60000 / state.timeScale));
}

/** Inverse of realTime: the simulated offset that corresponds to a real instant. */
export function simOffsetAt(state: Pick<PlanState, "input" | "anchor" | "timeScale" | "schedule">, at: Date): number {
  if (state.timeScale <= 1) return Math.floor((at.getTime() - Date.parse(state.input.serveAt)) / 60000);
  return Math.floor(firstStart(state.schedule) + ((at.getTime() - Date.parse(state.anchor)) * state.timeScale) / 60000);
}

function firstStart(schedule: Schedule): number {
  return schedule.steps.reduce((min, s) => Math.min(min, s.start), 0);
}

function buildJobs(state: Omit<PlanState, "jobs" | "retiredJobs" | "sha256">, now: Date): JobSpec[] {
  const base = toReminders(state.input, state.schedule, {});
  const serve = Date.parse(state.input.serveAt);
  const mapped = base
    .map((r) => {
      const sim = Math.round((Date.parse(r.at) - serve) / 60000);
      return { ...r, at: realTime(state, sim).toISOString() };
    })
    .filter((r) => Date.parse(r.at) > now.getTime() + 5000);
  const grouped = compactReminders(mapped, Math.max(1, state.timeScale));
  return grouped.map((reminder, i) => ({ name: jobName(state.planId, state.revision, i), reminder }));
}

function summarize(state: PlanState): string {
  const first = firstStart(state.schedule);
  return [
    `Plan ${state.planId} rev ${state.revision}: "${state.input.title}", serve at ${localClock(state.input.serveAt, 0)} (${state.input.serveAt}).`,
    `Start cooking ${-first} minutes before serving (${localClock(state.input.serveAt, first)}). ${state.schedule.steps.length} steps, 0 rule violations (checked).`,
    state.timeScale > 1
      ? `Time-warp demo: ${state.timeScale}x, the first reminder fires about 1 minute from now.`
      : `Reminders fire in real time.`,
  ].join("\n");
}

function nextSteps(state: PlanState): string {
  const calls = automationCalls(state);
  if (calls.length === 0) return "No reminders to schedule.";
  return [
    "NEXT: register the reminders. Call the automations tool once per line below, in order, copying the JSON arguments exactly. Do not change any value. Then tell the user how many reminders are scheduled.",
    formatCalls(calls),
  ].join("\n");
}

function saveArtifacts(workspaceDir: string, state: PlanState): { svg: string; html: string } {
  const svg = writeArtifact(workspaceDir, "gantt.svg", ganttSvg(state.schedule, state.input));
  const html = writeArtifact(workspaceDir, "runsheet.html", runSheetHtml(state));
  writeArtifact(workspaceDir, "runsheet.md", runSheetMarkdown(state));
  return { svg, html };
}

export function toolRecipes(workspaceDir: string): string {
  const lines = [...allRecipes(workspaceDir).values()].map((d) => {
    const total = d.steps.reduce((s, x) => s + x.minutes, 0);
    const temps = [...new Set(d.steps.filter((s) => s.ovenTempC).map((s) => `${s.ovenTempC}C`))].join("/");
    return `- ${d.id}: ${d.name} (${d.steps.length} steps, ${total} min${temps ? `, oven ${temps}` : ""})`;
  });
  return `Known recipes (use the id in dinner_plan):\n${lines.join("\n")}`;
}

export function toolRecipeAdd(workspaceDir: string, name: string, steps: string[]): { text: string; dish: Dish } {
  if (!name.trim()) throw new ToolInputError("name is required.");
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ToolInputError('steps must be a list of lines like "Roast the turkey; 3h; oven 165C; hands-off; rest 30".');
  }
  const dish: Dish = { id: slug(name), name: name.trim(), steps: steps.map((l, i) => parseStepLine(l, i)) };
  writeUserRecipe(workspaceDir, dish);
  const lines = dish.steps.map(
    (s, i) =>
      `${i + 1}. ${s.label} — ${s.minutes} min, ${s.equipment}${s.ovenTempC ? ` ${s.ovenTempC}C` : ""}, ${s.handsOn ? "hands-on" : "hands-off"}${s.minGapAfterMinutes ? `, rest ${s.minGapAfterMinutes}` : ""}`,
  );
  return {
    dish,
    text: `Saved recipe "${dish.id}". Please ask the user to confirm these steps before planning:\n${lines.join("\n")}`,
  };
}

export interface PlanParams {
  dishes: string[];
  serveAt: string;
  title?: string;
  ovens?: number;
  burners?: number;
  cooks?: string[];
}

export function toolPlan(workspaceDir: string, params: PlanParams, cfg: DinnerRushConfig, now = new Date()): { text: string; state?: PlanState } {
  const recipes = allRecipes(workspaceDir);
  const missing: string[] = [];
  const dishes: Dish[] = [];
  for (const ref of params.dishes ?? []) {
    const d = findRecipe(recipes, ref);
    if (d) dishes.push(d);
    else missing.push(ref);
  }
  if (missing.length > 0) {
    return {
      text: `Unknown dishes: ${missing.join(", ")}. Add each with dinner_recipe_add (name + step lines), or pick from:\n${toolRecipes(workspaceDir)}`,
    };
  }
  if (dishes.length === 0) throw new ToolInputError("dishes must list at least one recipe id.");

  const saved = readKitchen(workspaceDir);
  const kitchen: Kitchen = {
    ovens: params.ovens ?? saved?.ovens ?? 0,
    burners: params.burners ?? saved?.burners ?? 0,
    cooks: params.cooks && params.cooks.length > 0 ? params.cooks : saved?.cooks ?? [],
  };
  if (kitchen.ovens < 1 && dishes.some((d) => d.steps.some((s) => s.equipment === "oven"))) {
    return { text: "How many ovens does the kitchen have? Call dinner_plan again with ovens, burners and cooks." };
  }
  if (kitchen.cooks.length === 0) {
    return { text: "Who is cooking? Call dinner_plan again with cooks (a list of first names)." };
  }
  writeKitchen(workspaceDir, kitchen);

  const timeZone = cfg.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const input: PlanInput = {
    title: params.title?.trim() || `Dinner for ${kitchen.cooks.length > 1 ? "the household" : kitchen.cooks[0]}`,
    serveAt: resolveServeAt(params.serveAt, timeZone, now),
    kitchen,
    dishes,
  };
  const result = plan(input);
  if (!result.ok || !result.schedule) {
    const why = result.infeasible
      ? `Not possible by ${input.serveAt}: ${result.infeasible.reason}. The earliest workable serve time is ${result.infeasible.earliestServeDelayMinutes} minutes later.`
      : `No valid schedule: ${result.violations.map((v) => v.message).join("; ")}`;
    return { text: `${why} Ask the user whether to move the serve time, then call dinner_plan again.` };
  }
  const violations = check(input, result.schedule);
  if (violations.length > 0) {
    throw new Error(`Internal error: planner produced ${violations.length} violations.`);
  }

  const previous = readPlan(workspaceDir);
  const planId = createHash("sha256").update(JSON.stringify(input) + now.toISOString()).digest("hex").slice(0, 6);
  const timeScale = Math.max(1, cfg.timeScale ?? 1);
  const base = {
    planId,
    revision: 1,
    createdAt: now.toISOString(),
    input,
    schedule: result.schedule,
    anchor: new Date(now.getTime() + 60000).toISOString(),
    timeScale,
    sessionTarget: cfg.sessionTarget ?? "main",
  };
  const state: PlanState = {
    ...base,
    sha256: hashSchedule(result.schedule),
    jobs: buildJobs(base, now),
    retiredJobs: previous ? pendingJobs(previous, now) : [],
  };
  writePlan(workspaceDir, state);
  const files = saveArtifacts(workspaceDir, state);
  return {
    state,
    text: [
      summarize(state),
      "",
      "Gantt (15-minute columns):",
      ganttText(state.schedule),
      "",
      runSheetMarkdown(state),
      "",
      `Files: ${files.svg}, ${files.html}`,
      "",
      nextSteps(state),
    ].join("\n"),
  };
}

function pendingJobs(state: PlanState, now: Date): JobSpec[] {
  return [...state.jobs, ...state.retiredJobs].filter((j) => j.jobId && Date.parse(j.reminder.at) > now.getTime());
}

export function toolCheck(workspaceDir: string, scheduleJson?: string): string {
  const state = readPlan(workspaceDir);
  if (!state) return "No plan yet. Call dinner_plan first.";
  const schedule: Schedule = scheduleJson ? JSON.parse(scheduleJson) : state.schedule;
  const violations = check(state.input, schedule);
  if (violations.length === 0) return `OK: 0 violations for plan ${state.planId} rev ${state.revision}.`;
  return `${violations.length} violations:\n${violations.map((v) => `- ${v.kind}: ${v.message}`).join("\n")}`;
}

export interface ReplanParams {
  event: string;
  dish?: string;
  minutes?: number;
  equipment?: string;
  count?: number;
}

export function toolReplan(workspaceDir: string, params: ReplanParams, now = new Date()): { text: string; state?: PlanState } {
  const state = readPlan(workspaceDir);
  if (!state) return { text: "No plan yet. Call dinner_plan first." };
  const recipes = new Map(state.input.dishes.map((d) => [d.id, d]));
  const dishId = params.dish ? findRecipe(recipes, params.dish)?.id : undefined;
  if (params.dish && !dishId) {
    return { text: `Dish "${params.dish}" is not in this plan. Dishes: ${[...recipes.keys()].join(", ")}.` };
  }
  let event: ReplanEvent;
  switch (params.event) {
    case "delay":
      if (!dishId || !params.minutes) throw new ToolInputError('A "delay" needs dish and minutes.');
      event = { type: "delay", dishId, minutes: params.minutes };
      break;
    case "equipment_down":
      event = { type: "equipment_down", equipment: params.equipment === "burner" ? "burner" : "oven", count: params.count ?? 1 };
      break;
    case "serve_shift":
      if (!params.minutes) throw new ToolInputError('A "serve_shift" needs minutes (positive = later).');
      event = { type: "serve_shift", minutes: params.minutes };
      break;
    case "step_done": {
      if (!dishId) throw new ToolInputError('A "step_done" needs dish.');
      const nowSim = simOffsetAt(state, now);
      const running = state.schedule.steps.find((s) => s.dishId === dishId && s.start <= nowSim && s.end > nowSim);
      event = { type: "step_done", dishId, stepId: running?.stepId ?? state.schedule.steps.find((s) => s.dishId === dishId)!.stepId };
      break;
    }
    default:
      throw new ToolInputError('event must be one of "delay", "equipment_down", "serve_shift", "step_done".');
  }
  const nowSim = simOffsetAt(state, now);
  const { result, diff } = replan(state.input, state.schedule, event, nowSim);
  if (!result.ok || !result.schedule) {
    const why = result.infeasible ? result.infeasible.reason : result.violations.map((v) => v.message).join("; ");
    return { text: `Could not replan: ${why}. Suggest moving the serve time with event "serve_shift".` };
  }
  const input: PlanInput =
    event.type === "serve_shift"
      ? { ...state.input, serveAt: shiftIso(state.input.serveAt, event.minutes) }
      : event.type === "equipment_down"
        ? {
            ...state.input,
            kitchen: {
              ...state.input.kitchen,
              ovens: event.equipment === "oven" ? Math.max(0, state.input.kitchen.ovens - event.count) : state.input.kitchen.ovens,
              burners: event.equipment === "burner" ? Math.max(0, state.input.kitchen.burners - event.count) : state.input.kitchen.burners,
            },
          }
        : state.input;
  const violations = check(input, result.schedule);
  if (violations.length > 0) throw new Error(`Internal error: replan produced ${violations.length} violations.`);
  const base = {
    planId: state.planId,
    revision: state.revision + 1,
    createdAt: now.toISOString(),
    input,
    schedule: result.schedule,
    anchor: state.anchor,
    timeScale: state.timeScale,
    sessionTarget: state.sessionTarget,
  };
  const next: PlanState = {
    ...base,
    sha256: hashSchedule(result.schedule),
    jobs: buildJobs(base, now),
    retiredJobs: pendingJobs(state, now),
  };
  writePlan(workspaceDir, next);
  saveArtifacts(workspaceDir, next);
  const moved = diff.moved.length;
  return {
    state: next,
    text: [
      `Replanned after ${params.event}${dishId ? ` (${dishId})` : ""}: rev ${next.revision}, 0 rule violations (checked).`,
      `${moved} step reminders moved, ${diff.cancelled.length} cancelled, ${diff.added.length} added.`,
      "",
      ganttText(next.schedule),
      "",
      nextSteps(next),
    ].join("\n"),
  };
}
