// Replanning after a kitchen event. Steps that started before `now` are
// frozen; everything else is placed again by the same solver as plan(), with
// `now` as the earliest start. The event is applied to a copy of the input so
// that check(result.input, result.schedule) validates the new reality
// (longer steps, split steps, outages, a moved serve time).
//
// Times: `nowOffsetMinutes` and all solver work use minutes relative to the
// given schedule's serveAt (the solver frame).

import { check } from "./check.ts";
import {
  assertValidInput,
  buildSchedule,
  failureReason,
  outagesInFrame,
  searchServe,
  type DishJob,
  type SolveContext,
} from "./plan.ts";
import { reminderAnchor, toReminders } from "./reminders.ts";
import { clockAt, minutesBetween, shiftIso } from "./time.ts";
import type { PlanInput, PlanResult, Reminder, ReminderOptions, ReplanDiff, ReplanEvent, ReplanResult, Schedule, ScheduledStep } from "./types.ts";

/** Hold allowed for a step interrupted by an equipment failure before it continues elsewhere. */
export const INTERRUPTED_HOLD_MINUTES = 60;

const keyOf = (dishId: string, stepId: string) => `${dishId}:${stepId}`;

function lowerFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

export function diffReminders(before: Reminder[], after: Reminder[]): ReplanDiff {
  const old = new Map(before.map((r) => [r.id, r]));
  const now = new Set(after.map((r) => r.id));
  const diff: ReplanDiff = { moved: [], cancelled: [], added: [] };
  for (const r of after) {
    const o = old.get(r.id);
    if (!o) {
      diff.added.push(r);
    } else if (o.text !== r.text || o.cook !== r.cook) {
      diff.cancelled.push(r.id);
      diff.added.push(r);
    } else if (o.at !== r.at) {
      diff.moved.push({ id: r.id, from: o.at, to: r.at });
    }
  }
  for (const r of before) if (!now.has(r.id)) diff.cancelled.push(r.id);
  return diff;
}

export function replan(
  input: PlanInput,
  schedule: Schedule,
  event: ReplanEvent,
  nowOffsetMinutes: number,
  reminderOpts: ReminderOptions = {},
): ReplanResult {
  assertValidInput(input);
  const now = nowOffsetMinutes;
  const frame = schedule.serveAt;
  const next: PlanInput = structuredClone(input);
  next.serveAt = frame;

  const scheduled = new Map<string, ScheduledStep>();
  for (const s of schedule.steps) {
    const k = keyOf(s.dishId, s.stepId);
    if (!scheduled.has(k)) scheduled.set(k, s);
  }

  // Frozen prefix per dish: steps scheduled to start before now, in order.
  const frozen = new Map<string, ScheduledStep[]>();
  for (const dish of next.dishes) {
    const list: ScheduledStep[] = [];
    for (const st of dish.steps) {
      const ss = scheduled.get(keyOf(dish.id, st.id));
      if (!ss || !(ss.start < now)) break;
      list.push({ ...ss, label: st.label, equipment: st.equipment, ...(st.equipment === "oven" ? { ovenTempC: st.ovenTempC } : {}) });
    }
    frozen.set(dish.id, list);
  }
  const notBefore = new Map<string, number>();
  let target = 0;

  const findDish = (dishId: string) => {
    const dish = next.dishes.find((d) => d.id === dishId);
    if (!dish) throw new Error(`Unknown dish "${dishId}"`);
    return dish;
  };
  const stepIndex = (dishId: string, stepId: string) => {
    const idx = findDish(dishId).steps.findIndex((s) => s.id === stepId);
    if (idx < 0) throw new Error(`Unknown step "${dishId}:${stepId}"`);
    return idx;
  };

  switch (event.type) {
    case "delay": {
      const dish = findDish(event.dishId);
      const fz = frozen.get(dish.id)!;
      const k = fz.length;
      const running = k > 0 && fz[k - 1].end > now ? k - 1 : -1;
      let idx = event.stepId !== undefined ? stepIndex(dish.id, event.stepId) : running >= 0 ? running : k;
      if (idx < k && idx !== running) idx = running >= 0 ? running : k;
      const minutes = Math.round(event.minutes);
      if (idx === running && running >= 0) {
        dish.steps[idx].minutes += minutes;
        fz[idx].end += minutes;
      } else if (idx < dish.steps.length) {
        const planned = scheduled.get(keyOf(dish.id, dish.steps[idx].id))?.start ?? now;
        notBefore.set(keyOf(dish.id, dish.steps[idx].id), Math.max(now, planned) + minutes);
      }
      break;
    }
    case "serve_shift":
      target = event.minutes;
      break;
    case "equipment_down": {
      const total = event.equipment === "oven" ? next.kitchen.ovens : next.kitchen.burners;
      const alreadyDown = outagesInFrame(next, frame)
        .filter((o) => o.equipment === event.equipment && o.from <= now)
        .reduce((sum, o) => sum + o.count, 0);
      next.kitchen.outages = [...(next.kitchen.outages ?? []), { equipment: event.equipment, count: event.count, from: shiftIso(frame, now) }];
      const remaining = Math.max(0, total - alreadyDown - event.count);
      // Running steps keep their units while enough units remain (idle units fail first);
      // otherwise steps on the units in excess are interrupted and continue elsewhere.
      const running: { dishId: string; idx: number; ss: ScheduledStep }[] = [];
      for (const dish of next.dishes) {
        const fz = frozen.get(dish.id)!;
        const last = fz.length - 1;
        if (last >= 0 && fz[last].end > now && fz[last].equipment === event.equipment) running.push({ dishId: dish.id, idx: last, ss: fz[last] });
      }
      // Keep the units holding the most running steps (ties: lower unit number).
      const perUnit = new Map<number, number>();
      for (const r of running) perUnit.set(r.ss.unit ?? 0, (perUnit.get(r.ss.unit ?? 0) ?? 0) + 1);
      const units = [...perUnit.keys()].sort((a, b) => perUnit.get(b)! - perUnit.get(a)! || a - b);
      const lost = new Set(units.slice(remaining));
      for (const r of running) {
        if (!lost.has(r.ss.unit ?? 0)) continue;
        const dish = findDish(r.dishId);
        const st = dish.steps[r.idx];
        const doneMinutes = now - r.ss.start;
        const leftMinutes = r.ss.end - now;
        let contId = `${st.id}-cont`;
        while (dish.steps.some((s) => s.id === contId)) contId += "-cont";
        const first = { ...st, minutes: doneMinutes, maxHoldMinutes: INTERRUPTED_HOLD_MINUTES, minGapAfterMinutes: 0 };
        const cont = {
          ...st,
          id: contId,
          label: `Continue in another ${event.equipment}: ${lowerFirst(st.label)}`,
          minutes: leftMinutes,
        };
        dish.steps.splice(r.idx, 1, first, cont);
        r.ss.end = now;
      }
      break;
    }
    case "step_done": {
      const dish = findDish(event.dishId);
      const idx = stepIndex(dish.id, event.stepId);
      const fz = frozen.get(dish.id)!;
      if (idx < fz.length) {
        const ss = fz[idx];
        if (ss.end > now) {
          dish.steps[idx].minutes = now - ss.start;
          ss.end = now;
        }
      } else {
        // Finished ahead of plan: the step and everything before it are done.
        // A dish with no steps left is simply ready.
        dish.steps.splice(0, idx + 1);
        frozen.set(dish.id, []);
        if (dish.steps.length) notBefore.set(keyOf(dish.id, dish.steps[0].id), now);
      }
      break;
    }
  }
  assertValidInput(next);

  const jobs: DishJob[] = next.dishes.map((dish, dishIndex) => {
    const fz = frozen.get(dish.id)!;
    const nb = new Map<number, number>();
    dish.steps.forEach((s, i) => {
      const v = notBefore.get(keyOf(dish.id, s.id));
      if (v !== undefined) nb.set(i, v);
    });
    return { dishIndex, dish, first: fz.length, prevEnd: fz.length ? fz[fz.length - 1].end : undefined, notBefore: nb };
  });
  const frozenSteps = next.dishes.flatMap((d) => frozen.get(d.id)!);
  const startRel = next.startAt !== undefined ? Math.ceil(minutesBetween(frame, next.startAt)) : Number.NEGATIVE_INFINITY;
  const ctx: SolveContext = {
    input: next,
    jobs,
    frozen: frozenSteps,
    lowerBound: Math.max(Math.ceil(now), startRel),
    outages: outagesInFrame(next, frame),
    relaxFrozen: false,
    relaxHolds: false,
  };

  const requestedServeAt = shiftIso(frame, target);
  let outcome = searchServe(ctx, target, true);
  let relaxed = false;
  // Nothing satisfies every rule: first forgive limits that history already
  // broke, then all hold limits. The result lists the remaining violations.
  for (const relax of [{ relaxFrozen: true }, { relaxFrozen: true, relaxHolds: true }]) {
    if (outcome.delay >= 0) break;
    const r = searchServe({ ...ctx, ...relax }, target, true);
    if (r.steps) {
      relaxed = true;
      outcome = { ...r, failure: outcome.failure };
    }
  }

  const oldReminders = toReminders(input, schedule, reminderOpts);
  const anchoredOpts: ReminderOptions = { ...reminderOpts, anchorAt: reminderOpts.anchorAt ?? reminderAnchor(schedule) };

  if (outcome.delay < 0 || !outcome.steps) {
    next.serveAt = requestedServeAt;
    const result: PlanResult = {
      ok: false,
      violations: [],
      infeasible: { earliestServeDelayMinutes: -1, reason: failureReason(next, frame, target, outcome) },
    };
    return { result, diff: { moved: [], cancelled: [], added: [] }, input: next };
  }

  const serve = target + outcome.delay;
  const newSchedule = buildSchedule(next, frame, serve, [...frozenSteps, ...outcome.steps]);
  next.serveAt = requestedServeAt;
  const violations = check(next, newSchedule);
  let infeasible: PlanResult["infeasible"];
  if (relaxed) {
    const strict = failureReason(next, frame, target, { delay: -1, failure: outcome.failure });
    infeasible = {
      earliestServeDelayMinutes: -1,
      reason: `${strict} Best-effort plan serves at ${clockAt(frame, serve)} and breaks ${violations.length} rule(s), listed in violations.`,
    };
  } else if (outcome.delay > 0) {
    infeasible = { earliestServeDelayMinutes: outcome.delay, reason: failureReason(next, frame, target, outcome) };
  }
  const result: PlanResult = {
    ok: !relaxed && outcome.delay === 0 && violations.length === 0,
    schedule: newSchedule,
    ...(infeasible ? { infeasible } : {}),
    violations,
  };
  const diff = diffReminders(oldReminders, toReminders(next, newSchedule, anchoredOpts));
  return { result, diff, input: next };
}
