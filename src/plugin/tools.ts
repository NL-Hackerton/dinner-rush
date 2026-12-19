import { createHash } from "node:crypto";
import type { Dish, Kitchen, PlanInput, ReminderOptions, ReplanEvent } from "../engine/types.ts";
import { check, clockAt, formatIso, ganttSvg, ganttText, plan, reminderAnchor, replan, simulatedMinute, toReminders } from "../engine/index.ts";
import { groupReminders, jobName } from "./automations.ts";
import { ToolInputError } from "./errors.ts";
import { allRecipes, findRecipe, parseSteps, recipeId } from "./recipes.ts";
import { runSheetHtml, runSheetMarkdown } from "./runsheet.ts";
import { type Scheduler, syncReminders } from "./scheduler.ts";
import {
  type JobSpec,
  type PlanState,
  hashSchedule,
  readKitchen,
  readPlan,
  withPlanLock,
  writeArtifact,
  writeKitchen,
  writePlan,
  writeUserRecipe,
} from "./state.ts";

export { ToolInputError };

export interface DinnerRushConfig {
  /** Demo time-warp factor: 60 means one real minute per simulated hour. Default 1 (real time). */
  timeScale?: number;
  /** Time-warp only: seconds between planning and the first reminder. Default 120. */
  warpLeadSeconds?: number;
  /** Set to false to disable the reminder guard hook. */
  guard?: boolean;
  /** Where reminders are posted. Default: the conversation that made the plan (`session:<key>`), else "main". */
  sessionTarget?: string;
  /** IANA time zone used to read serve times without an offset. Default: the Gateway's zone. */
  timeZone?: string;
}

/** Offset of a time zone from UTC in minutes at a given instant. */
function zoneOffsetMinutes(timeZone: string, at: number): number {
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
  return Math.round((asUtc - Math.floor(at / 1000) * 1000) / 60000);
}

/** ISO-8601 with the given UTC offset, e.g. "2026-12-24T18:00:00+09:00". */
function isoWithOffset(ms: number, offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
  return formatIso(ms, `2000-01-01T00:00:00${zone}`);
}

/** The instant of a wall-clock date and time in a time zone, as ISO with that zone's offset on that day. */
function zonedInstant(timeZone: string, y: number, mo: number, d: number, h: number, mi: number): { ms: number; iso: string } {
  const guess = Date.UTC(y, mo, d, h, mi);
  let ms = guess - zoneOffsetMinutes(timeZone, guess) * 60000;
  // Re-read the offset at the target instant so a daylight-saving change between now and then is respected.
  ms = guess - zoneOffsetMinutes(timeZone, ms) * 60000;
  return { ms, iso: isoWithOffset(ms, zoneOffsetMinutes(timeZone, ms)) };
}

/**
 * Read a serve time: ISO-8601 with an offset, ISO without an offset (read in `timeZone`),
 * or a clock time such as "18:00" / "6pm" (today in `timeZone`, or tomorrow if already past).
 */
export function resolveServeAt(text: string, timeZone: string, now: Date): string {
  const trimmed = text.trim();
  const iso = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (iso) {
    if (iso[6]) {
      const ms = Date.parse(trimmed.replace(" ", "T"));
      if (Number.isNaN(ms)) throw new ToolInputError(`serveAt "${text}" is not a valid date-time.`);
      return isoWithOffset(ms, zoneOffsetMinutes(timeZone, ms));
    }
    return zonedInstant(timeZone, +iso[1], +iso[2] - 1, +iso[3], +iso[4], +iso[5]).iso;
  }
  const m = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!m) throw new ToolInputError(`serveAt "${text}" must look like "18:00", "6pm" or an ISO date-time.`);
  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  const ampm = m[3]?.toLowerCase();
  if (minute > 59 || hour > 23 || (ampm && (hour === 0 || hour > 12))) {
    throw new ToolInputError(`serveAt "${text}" is not a valid clock time.`);
  }
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  const local = new Date(now.getTime() + zoneOffsetMinutes(timeZone, now.getTime()) * 60000);
  const today = zonedInstant(timeZone, local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute);
  if (today.ms > now.getTime()) return today.iso;
  return zonedInstant(timeZone, local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1, hour, minute).iso;
}

/** Time-warp options that stay fixed across replans so already-set reminders keep their real times. */
function warpOptions(state: Pick<PlanState, "timeScale" | "warpNow" | "warpAnchorAt">): ReminderOptions {
  return state.timeScale > 1 ? { timeScale: state.timeScale, now: new Date(state.warpNow), anchorAt: state.warpAnchorAt } : {};
}

function buildJobs(state: Omit<PlanState, "jobs" | "retiredJobs" | "sha256">, now: Date): JobSpec[] {
  const upcoming = toReminders(state.input, state.schedule, warpOptions(state)).filter((r) => Date.parse(r.at) > now.getTime() + 5000);
  return groupReminders(upcoming).map((reminder, i) => ({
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
    state.timeScale > 1 ? `Time-warp demo: ${state.timeScale}x (one real minute = ${state.timeScale} kitchen minutes).` : `Reminders fire in real time.`,
  ].join("\n");
}

/** Save the plan's reminders in OpenClaw automations, persist the plan, and describe the outcome. */
async function scheduleAndSave(workspaceDir: string, state: PlanState, scheduler: Scheduler | undefined, now: Date): Promise<string> {
  if (!scheduler) {
    writePlan(workspaceDir, state);
    return "Reminders: not saved, because the OpenClaw scheduler is not available (is the Gateway running with automations enabled?). Tell the user.";
  }
  const sync = await syncReminders(scheduler, state, now.getTime());
  writePlan(workspaceDir, state);
  const saved = state.jobs.filter((j) => j.jobId);
  const first = saved[0];
  const lines = [
    `Reminders: ${saved.length} saved in OpenClaw automations${sync.removed ? `, ${sync.removed} outdated removed` : ""}.` +
      (first ? ` First: ${first.clock} kitchen time (fires ${first.reminder.at}).` : ""),
  ];
  if (sync.failed.length > 0) lines.push(`Not saved (tell the user): ${sync.failed.join("; ")}`);
  return lines.join("\n");
}

/** Write the Gantt chart and run sheets; returns their paths relative to the agent workspace. */
function saveArtifacts(workspaceDir: string, state: PlanState): { svg: string; html: string } {
  writeArtifact(workspaceDir, "gantt.svg", ganttSvg(state.schedule, state.input));
  writeArtifact(workspaceDir, "runsheet.html", runSheetHtml(state));
  writeArtifact(workspaceDir, "runsheet.md", runSheetMarkdown(state));
  return { svg: "dinner-rush/gantt.svg", html: "dinner-rush/runsheet.html" };
}

/** Saved jobs of a plan that have not fired yet and so must be deleted when the plan changes. */
function pendingJobs(state: PlanState, now: Date): JobSpec[] {
  return [...state.jobs, ...state.retiredJobs].filter((j) => j.jobId && Date.parse(j.reminder.at) > now.getTime());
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
  const dish: Dish = { id: recipeId(name), name: name.trim(), steps: parseSteps(steps) };
  writeUserRecipe(workspaceDir, dish);
  const lines = dish.steps.map(
    (s, i) =>
      `${i + 1}. ${s.label} — ${s.minutes} min, ${s.equipment}${s.ovenTempC ? ` ${s.ovenTempC}C` : ""}, ${s.handsOn ? "hands-on" : "hands-off"}${s.minGapAfterMinutes ? `, rest ${s.minGapAfterMinutes}` : ""}${s.maxHoldMinutes !== undefined ? `, hold ${s.maxHoldMinutes}` : ""}`,
  );
  return { dish, text: `Saved recipe "${dish.id}". Ask the user to confirm these steps before planning:\n${lines.join("\n")}` };
}

export interface PlanParams {
  dishes: string[];
  serveAt: string;
  title?: string;
  ovens?: number;
  burners?: number;
  cooks?: string[];
}

export function toolPlan(
  workspaceDir: string,
  owner: { agentId: string; sessionKey?: string },
  params: PlanParams,
  cfg: DinnerRushConfig,
  scheduler: Scheduler | undefined,
  now = new Date(),
): Promise<{ text: string; state?: PlanState }> {
  return withPlanLock(workspaceDir, async () => {
    const recipes = allRecipes(workspaceDir);
    const missing: string[] = [];
    const dishes: Dish[] = [];
    for (const ref of params.dishes ?? []) {
      const d = findRecipe(recipes, ref);
      if (d) dishes.push(d);
      else missing.push(ref);
    }
    if (missing.length > 0) {
      return { text: `Unknown dishes: ${missing.join(", ")}. Add each with dinner_recipe_add (name + step lines), or pick from:\n${toolRecipes(workspaceDir)}` };
    }
    if (dishes.length === 0) throw new ToolInputError("dishes must list at least one recipe id.");

    const saved = readKitchen(workspaceDir);
    const kitchen: Kitchen = {
      ovens: params.ovens ?? saved?.ovens ?? 0,
      burners: params.burners ?? saved?.burners ?? 0,
      cooks: params.cooks && params.cooks.length > 0 ? params.cooks : saved?.cooks ?? [],
    };
    const uses = (e: string) => dishes.some((d) => d.steps.some((s) => s.equipment === e));
    if (kitchen.ovens < 1 && uses("oven")) return { text: "How many ovens does the kitchen have? Call dinner_plan again with ovens, burners and cooks." };
    if (kitchen.burners < 1 && uses("burner")) return { text: "How many burners does the stove have? Call dinner_plan again with ovens, burners and cooks." };
    if (kitchen.cooks.length === 0) return { text: "Who is cooking? Call dinner_plan again with cooks (a list of first names)." };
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
      const delay = result.infeasible?.earliestServeDelayMinutes ?? -1;
      const why = result.infeasible?.reason ?? result.violations.map((v) => v.message).join("; ");
      const when = delay >= 0 ? ` The earliest workable serve time is ${clockAt(serveAt, delay)} (${delay} minutes later).` : "";
      return { text: `Not possible by ${clockAt(serveAt, 0)}: ${why.replace(/\.+$/, "")}.${when} Ask the user whether to move the serve time or change the menu, then call dinner_plan again.` };
    }
    const violations = check(input, result.schedule);
    if (violations.length > 0) throw new Error(`Internal error: planner produced ${violations.length} violations.`);

    const previous = readPlan(workspaceDir);
    const planId = createHash("sha256").update(JSON.stringify(input) + now.toISOString()).digest("hex").slice(0, 6);
    const base = {
      planId,
      revision: 1,
      createdAt: now.toISOString(),
      agentId: owner.agentId,
      input,
      schedule: result.schedule,
      timeScale,
      // reminderClock fires the anchor at warpNow + 1 minute.
      warpNow: new Date(now.getTime() + ((cfg.warpLeadSeconds ?? 120) - 60) * 1000).toISOString(),
      warpAnchorAt: reminderAnchor(result.schedule),
      sessionTarget: cfg.sessionTarget ?? (owner.sessionKey ? `session:${owner.sessionKey}` : "main"),
    };
    const state: PlanState = {
      ...base,
      sha256: hashSchedule(result.schedule),
      jobs: buildJobs(base, now),
      retiredJobs: previous ? pendingJobs(previous, now) : [],
    };
    const files = saveArtifacts(workspaceDir, state);
    const scheduled = await scheduleAndSave(workspaceDir, state, scheduler, now);
    return {
      state,
      text: [
        state.jobs.every((j) => j.jobId)
          ? "Done: the plan is checked (0 rule violations) and its reminders are already saved as OpenClaw automations. Do not create reminders yourself. Show the user this plan:"
          : "The plan is checked (0 rule violations), but not every reminder was saved; tell the user which ones. Show the user this plan:",
        summarize(state),
        scheduled,
        "",
        ganttText(state.schedule, state.input),
        "",
        runSheetMarkdown(state),
        "",
        `Printable run sheet: ${files.html}  Chart: ${files.svg} (in the agent workspace)`,
      ].join("\n"),
    };
  });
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

export function toolReplan(
  workspaceDir: string,
  params: ReplanParams,
  scheduler: Scheduler | undefined,
  now = new Date(),
): Promise<{ text: string; state?: PlanState }> {
  return withPlanLock(workspaceDir, async () => {
    const state = readPlan(workspaceDir);
    if (!state) return { text: "No plan yet. Call dinner_plan first." };
    const recipes = new Map(state.input.dishes.map((d) => [d.id, d]));
    const dishId = params.dish ? findRecipe(recipes, params.dish)?.id : undefined;
    if (params.dish && !dishId) return { text: `Dish "${params.dish}" is not in this plan. Dishes: ${[...recipes.keys()].join(", ")}.` };
    const nowSim = Math.floor(simulatedMinute(state.schedule, now, warpOptions(state)));
    let event: ReplanEvent;
    switch (params.event) {
      case "delay":
        if (!dishId || !params.minutes || params.minutes <= 0) throw new ToolInputError('A "delay" needs dish and a positive number of minutes.');
        event = { type: "delay", dishId, minutes: params.minutes };
        break;
      case "equipment_down":
        if (params.equipment !== "oven" && params.equipment !== "burner") throw new ToolInputError('An "equipment_down" needs equipment "oven" or "burner".');
        event = { type: "equipment_down", equipment: params.equipment, count: params.count ?? 1 };
        break;
      case "serve_shift":
        if (!params.minutes) throw new ToolInputError('A "serve_shift" needs minutes (positive = later).');
        event = { type: "serve_shift", minutes: params.minutes };
        break;
      case "step_done": {
        if (!dishId) throw new ToolInputError('A "step_done" needs dish.');
        const steps = state.schedule.steps.filter((s) => s.dishId === dishId);
        if (steps.length === 0) return { text: `${dishId} is already done; nothing to replan.` };
        const running = steps.find((s) => s.start <= nowSim && s.end > nowSim);
        event = { type: "step_done", dishId, stepId: (running ?? steps[0]).stepId };
        break;
      }
      default:
        throw new ToolInputError('event must be one of "delay", "equipment_down", "serve_shift", "step_done".');
    }
    const { result, input } = replan(state.input, state.schedule, event, nowSim, warpOptions(state));
    const violations = result.schedule ? check(input, result.schedule) : result.violations;
    if (!result.schedule || violations.length > 0) {
      const why = result.infeasible?.reason ?? violations.map((v) => v.message).join("; ");
      return { text: `Could not find a rule-abiding plan after this change: ${why}. Ask the user whether to move the serve time (event "serve_shift"). The current reminders stay as they are.` };
    }
    const serveMoved = result.schedule.serveAt !== state.schedule.serveAt;
    const base = {
      planId: state.planId,
      revision: state.revision + 1,
      createdAt: now.toISOString(),
      agentId: state.agentId,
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
    const scheduled = await scheduleAndSave(workspaceDir, next, scheduler, now);
    return {
      state: next,
      text: [
        next.jobs.every((j) => j.jobId)
          ? "Done: the reminders are already moved. Do not create reminders yourself. Tell the user what changed:"
          : "Replanned, but not every reminder was saved; tell the user which ones. Tell the user what changed:",
        `Replanned after ${params.event}${dishId ? ` (${dishId})` : ""}: rev ${next.revision}, 0 rule violations (checked).`,
        serveMoved
          ? `Serving moves to ${clockAt(next.schedule.serveAt, 0)} (was ${clockAt(state.schedule.serveAt, 0)}).`
          : `Serving stays at ${clockAt(next.schedule.serveAt, 0)}.`,
        scheduled,
        "",
        ganttText(next.schedule, next.input),
      ].join("\n"),
    };
  });
}
