// Reminder specs (time, cook, text) for each scheduled step plus serving.
// The engine only computes the specs; the plugin saves them as OpenClaw
// automations (src/plugin/scheduler.ts).

import { formatIso, parseIso } from "./time.ts";
import type { PlanInput, Reminder, ReminderOptions, Schedule, ScheduledStep } from "./types.ts";

export const SERVE_REMINDER_ID = "serve";

/** Simulated wall-clock instant of the schedule's first step start (default time-warp anchor). */
export function reminderAnchor(schedule: Schedule): string {
  const first = schedule.steps.reduce((m, s) => Math.min(m, s.start), Number.POSITIVE_INFINITY);
  return formatIso(parseIso(schedule.serveAt) + (Number.isFinite(first) ? first : 0) * 60000, schedule.serveAt);
}

/**
 * Maps a minute relative to the serve time to an epoch-ms instant. With a
 * timeScale k > 1, simulated time runs k times faster than real time and the
 * anchor instant fires at `now + 1 minute`.
 */
export function reminderClock(schedule: Schedule, opts: ReminderOptions = {}): (minutes: number) => number {
  const serveMs = parseIso(schedule.serveAt);
  const k = opts.timeScale;
  if (k === undefined || k <= 1) return (minutes) => serveMs + minutes * 60000;
  const realAnchor = (opts.now ?? new Date()).getTime() + 60000;
  const simAnchor = parseIso(opts.anchorAt ?? reminderAnchor(schedule));
  return (minutes) => realAnchor + (serveMs + minutes * 60000 - simAnchor) / k;
}

/** Inverse of the time-warp: the simulated minute (relative to serving) at a real instant. */
export function simulatedMinute(schedule: Schedule, realNow: Date, opts: ReminderOptions = {}): number {
  const serveMs = parseIso(schedule.serveAt);
  const k = opts.timeScale;
  if (k === undefined || k <= 1) return (realNow.getTime() - serveMs) / 60000;
  const realAnchor = (opts.now ?? new Date()).getTime() + 60000;
  const simAnchor = parseIso(opts.anchorAt ?? reminderAnchor(schedule));
  return ((realNow.getTime() - realAnchor) * k + simAnchor - serveMs) / 60000;
}

export function reminderText(step: ScheduledStep, input: PlanInput): string {
  let where = "";
  if (step.equipment === "oven") {
    const temp = step.ovenTempC !== undefined ? `${step.ovenTempC}°C` : "";
    where = input.kitchen.ovens > 1 && step.unit !== undefined ? ` (oven ${step.unit + 1}${temp ? `, ${temp}` : ""})` : temp ? ` (${temp})` : "";
  } else if (step.equipment === "burner" && step.unit !== undefined && input.kitchen.burners > 1) {
    where = ` (burner ${step.unit + 1})`;
  }
  return `${step.label}${where}${step.cook ? ` — ${step.cook}` : ""}`;
}

export function toReminders(input: PlanInput, schedule: Schedule, opts: ReminderOptions = {}): Reminder[] {
  const clock = reminderClock(schedule, opts);
  const iso = (minutes: number) => formatIso(clock(minutes), schedule.serveAt);
  const dishOrder = new Map(input.dishes.map((d, i) => [d.id, i]));
  const steps = [...schedule.steps].sort(
    (a, b) => a.start - b.start || (dishOrder.get(a.dishId) ?? 0) - (dishOrder.get(b.dishId) ?? 0),
  );
  const reminders: Reminder[] = steps.map((s) => ({
    id: `${s.dishId}:${s.stepId}`,
    at: iso(s.start),
    ...(s.cook ? { cook: s.cook } : {}),
    text: reminderText(s, input),
  }));
  reminders.push({ id: SERVE_REMINDER_ID, at: iso(0), text: `Serve: ${input.dishes.map((d) => d.name).join(", ")}` });
  return reminders;
}
