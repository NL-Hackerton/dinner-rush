import { createHash } from "node:crypto";
import type { Dish, Kitchen, PlanInput, ReminderOptions, ReplanEvent } from "../engine/types.ts";
import { check, clockAt, formatIso, ganttSvg, ganttText, plan, reminderAnchor, replan, simulatedMinute, toReminders } from "../engine/index.ts";
import { compactReminders, jobName } from "./automations.ts";
import { type Scheduler, syncReminders } from "./scheduler.ts";
import { allRecipes, findRecipe, parseStepLine, slug } from "./recipes.ts";
import {
  type JobSpec,
  type PlanState,
  hashSchedule,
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
  /** Time-warp only: seconds between planning and the first reminder. Default 120. */
  warpLeadSeconds?: number;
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

/** ISO-8601 with the given UTC offset, e.g. "2026-12-24T18:00:00+09:00". */
function isoWithOffset(date: Date, offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return formatIso(date.getTime(), `2000-01-01T00:00:00${zone}`);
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

/** Time-warp options that stay fixed across replans so already-set reminders keep their real times. */
function warpOptions(state: Pick<PlanState, "timeScale" | "warpNow" | "warpAnchorAt">): ReminderOptions {
  return state.timeScale > 1 ? { timeScale: state.timeScale, now: new Date(state.warpNow), anchorAt: state.warpAnchorAt } : {};
}

function buildJobs(state: Omit<PlanState, "jobs" | "retiredJobs" | "sha256">, now: Date): JobSpec[] {
  const upcoming = toReminders(state.input, state.schedule, warpOptions(state)).filter(
    (r) => Date.parse(r.at) > now.getTime() + 5000,
  );
  const grouped = compactReminders(upcoming, Math.max(1, state.timeScale));
  return grouped.map((reminder, i) => ({
    name: jobName(state.planId, state.revision, i),
    reminder,
    clock: clockAt(state.schedule.serveAt, Math.round(simulatedMinute(state.schedule, new Date(reminder.at), warpOptions(state)))),
  }));
}

function summarize(state: PlanState): string {
  const serveAt = state.schedule.serveAt;
  const first = state.schedule.steps.reduce((min, s) => Math.min(min, s.start), 0);
  return [
    `Plan ${state.planId} rev ${state.revision}: "${state.input.title}", serve at ${clockAt(serveAt, 0)} (${serveAt}).`,
    `Start cooking ${-first} minutes before serving (${clockAt(serveAt, first)}). ${state.schedule.steps.length} steps, 0 rule violations (checked).`,
    state.timeScale > 1
      ? `Time-warp demo: ${state.timeScale}x (one real minute = ${state.timeScale} kitchen minutes).`
      : `Reminders fire in real time.`,
  ].join("\n");
}

/** Save the plan's reminders in OpenClaw automations, persist the plan, and describe the outcome. */
async function scheduleAndSave(workspaceDir: string, state: PlanState, scheduler: Scheduler | undefined): Promise<string> {
  if (!scheduler) {
    writePlan(workspaceDir, state);
    return "Reminders: not saved — the OpenClaw scheduler is not available in this process (run the Gateway).";
  }
  const sync = await syncReminders(scheduler, state);
  writePlan(workspaceDir, state);
  const first = state.jobs.find((j) => j.jobId);
  const lines = [
    `Reminders: ${sync.added} saved in OpenClaw automations${sync.removed ? `, ${sync.removed} outdated removed` : ""}.` +
      (first ? ` First: ${first.clock} kitchen time (fires ${first.reminder.at}).` : ""),
  ];
  if (sync.failed.length > 0) lines.push(`Not saved (tell the user): ${sync.failed.join("; ")}`);
  return lines.join("\n");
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

export async function toolPlan(
  workspaceDir: string,
  params: PlanParams,
  cfg: DinnerRushConfig,
  scheduler: Scheduler | undefined,
  now = new Date(),
): Promise<{ text: string; state?: PlanState }> {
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
  const timeScale = Math.max(1, cfg.timeScale ?? 1);
  const serveAt = resolveServeAt(params.serveAt, timeZone, now);
  const input: PlanInput = {
    title: params.title?.trim() || `Dinner for ${kitchen.cooks.length > 1 ? "the household" : kitchen.cooks[0]}`,
    serveAt,
    // In real time nothing can start in the past; a time-warp demo replays the whole day.
    ...(timeScale > 1 ? {} : { startAt: formatIso(now.getTime(), serveAt) }),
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
  const base = {
    planId,
    revision: 1,
    createdAt: now.toISOString(),
    input,
    schedule: result.schedule,
    timeScale,
    // reminderClock fires the anchor at warpNow + 1 minute.
    warpNow: new Date(now.getTime() + ((cfg.warpLeadSeconds ?? 120) - 60) * 1000).toISOString(),
    warpAnchorAt: reminderAnchor(result.schedule),
    sessionTarget: cfg.sessionTarget ?? "main",
  };
  const state: PlanState = {
    ...base,
    sha256: hashSchedule(result.schedule),
    jobs: buildJobs(base, now),
    retiredJobs: previous ? pendingJobs(previous, now) : [],
  };
  const files = saveArtifacts(workspaceDir, state);
  const scheduled = await scheduleAndSave(workspaceDir, state, scheduler);
  return {
    state,
    text: [
      "Show the user this plan (0 rule violations, already checked):",
      summarize(state),
      scheduled,
      "",
      ganttText(state.schedule, state.input),
      "",
      runSheetMarkdown(state),
      "",
      `Printable run sheet: ${files.html}  Chart: ${files.svg}`,
    ].join("\n"),
  };
}

function pendingJobs(state: PlanState, now: Date): JobSpec[] {
  return [...state.jobs, ...state.retiredJobs].filter((j) => j.jobId && Date.parse(j.reminder.at) > now.getTime());
}

export function toolCheck(workspaceDir: string): string {
  const state = readPlan(workspaceDir);
  if (!state) return "No plan yet. Call dinner_plan first.";
  const violations = check(state.input, state.schedule);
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

export async function toolReplan(
  workspaceDir: string,
  params: ReplanParams,
  scheduler: Scheduler | undefined,
  now = new Date(),
): Promise<{ text: string; state?: PlanState }> {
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
      const nowSim = simulatedMinute(state.schedule, now, warpOptions(state));
      const running = state.schedule.steps.find((s) => s.dishId === dishId && s.start <= nowSim && s.end > nowSim);
      event = { type: "step_done", dishId, stepId: running?.stepId ?? state.schedule.steps.find((s) => s.dishId === dishId)!.stepId };
      break;
    }
    default:
      throw new ToolInputError('event must be one of "delay", "equipment_down", "serve_shift", "step_done".');
  }
  const nowSim = Math.floor(simulatedMinute(state.schedule, now, warpOptions(state)));
  const { result, diff, input } = replan(state.input, state.schedule, event, nowSim, warpOptions(state));
  const violations = result.schedule ? check(input, result.schedule) : result.violations;
  if (!result.schedule || violations.length > 0) {
    const why = result.infeasible?.reason ?? violations.map((v) => v.message).join("; ");
    return { text: `Could not find a rule-abiding plan after this change: ${why}. Ask the user whether to move the serve time (event "serve_shift").` };
  }
  const serveMoved = result.schedule.serveAt !== state.schedule.serveAt;
  const base = {
    planId: state.planId,
    revision: state.revision + 1,
    createdAt: now.toISOString(),
    input,
    schedule: result.schedule,
    timeScale: state.timeScale,
    warpNow: state.warpNow,
    warpAnchorAt: state.warpAnchorAt,
    sessionTarget: state.sessionTarget,
  };
  const next: PlanState = {
    ...base,
    sha256: hashSchedule(result.schedule),
    jobs: buildJobs(base, now),
    retiredJobs: pendingJobs(state, now),
  };
  saveArtifacts(workspaceDir, next);
  const scheduled = await scheduleAndSave(workspaceDir, next, scheduler);
  const moved = diff.moved.length;
  return {
    state: next,
    text: [
      "Tell the user what changed:",
      scheduled,
      `Replanned after ${params.event}${dishId ? ` (${dishId})` : ""}: rev ${next.revision}, 0 rule violations (checked).`,
      serveMoved
        ? `Serving moves to ${clockAt(next.schedule.serveAt, 0)} (was ${clockAt(state.schedule.serveAt, 0)}).`
        : `Serving stays at ${clockAt(next.schedule.serveAt, 0)}.`,
      `${moved} step reminders moved, ${diff.cancelled.length} cancelled, ${diff.added.length} added.`,
      "",
      ganttText(next.schedule, next.input),
    ].join("\n"),
  };
}
