// The single validator for schedules. It accepts schedules from any source
// (the planner, a language model, a hand-edited file), tolerates missing and
// extra steps, and reports every rule breach as a Violation with a readable
// message. Times are minutes relative to `schedule.serveAt`.
//
// Rules:
// - every recipe step is scheduled once, with its recipe duration;
// - steps of a dish run in order; the wait between consecutive steps (and
//   between the last step and serving) is at least minGapAfterMinutes and at
//   most minGapAfterMinutes + maxHoldMinutes;
// - nothing ends after serving, nothing starts before input.startAt;
// - an oven holds at most OVEN_SLOTS dishes at one temperature; the number
//   of ovens or burners in use never exceeds the kitchen (minus outages);
//   a burner runs one step; a cook does one hands-on step at a time.

import { clockAt, describeMinute, minutesBetween } from "./time.ts";
import type { CheckOptions, Equipment, PlanInput, Schedule, ScheduledStep, Step, Violation, ViolationKind } from "./types.ts";

/** Dishes one oven can hold at the same time (all at one temperature). */
export const OVEN_SLOTS = 2;

interface Rec {
  key: string;
  dishId: string;
  stepId: string;
  label: string;
  start: number;
  end: number;
  equipment: Equipment;
  temp?: number;
  unit?: number;
  cook?: string;
  handsOn: boolean;
}

function validTimes(s: ScheduledStep): boolean {
  return Number.isFinite(s.start) && Number.isFinite(s.end);
}

function names(recs: Rec[], withTemp = false): string {
  const parts = recs.map((r) => `"${r.label}"${withTemp && r.temp !== undefined ? ` (${r.temp}°C)` : ""}`);
  if (parts.length <= 2) return parts.join(" and ");
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** The step that most recently started in a conflicting group carries the blame. */
function culprit(recs: Rec[]): Rec {
  let c = recs[0];
  for (const r of recs) if (r.start >= c.start) c = r;
  return c;
}

/**
 * Calls `visit` for each interval where the set of active records (and the
 * capacity, which changes only at `breaks`) is constant.
 */
function sweep(recs: Rec[], visit: (at: number, active: Rec[]) => void, breaks: number[] = []): void {
  const points = [...new Set([...recs.flatMap((r) => [r.start, r.end]), ...breaks])].sort((a, b) => a - b);
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i];
    const active = recs.filter((r) => r.start <= p && r.end > p);
    if (active.length) visit(p, active);
  }
}

export function check(input: PlanInput, schedule: Schedule, opts: CheckOptions = {}): Violation[] {
  const serveAt = schedule.serveAt;
  const at = (t: number) => describeMinute(serveAt, t);
  const chain: Violation[] = [];
  const timed: Violation[] = [];
  const seenTimed = new Set<string>();
  const addTimed = (kind: ViolationKind, group: Rec[], t: number, message: string, extra = "") => {
    const sig = `${kind}|${extra}|${group.map((r) => r.key).sort().join(",")}`;
    if (seenTimed.has(sig)) return;
    seenTimed.add(sig);
    const c = culprit(group);
    timed.push({ kind, dishId: c.dishId, stepId: c.stepId, at: t, message });
  };

  if (opts.expectedServeAt !== undefined) {
    const shift = minutesBetween(opts.expectedServeAt, serveAt);
    if (shift !== 0) {
      chain.push({
        kind: "late_for_serving",
        at: 0,
        message: `The schedule serves at ${clockAt(serveAt, 0)}, ${Math.abs(shift)} min ${shift > 0 ? "after" : "before"} the requested ${clockAt(opts.expectedServeAt, 0)}.`,
      });
    }
  }

  const startRel = input.startAt !== undefined ? minutesBetween(serveAt, input.startAt) : undefined;
  const defs = new Map<string, Step>();
  for (const d of input.dishes) for (const s of d.steps) defs.set(`${d.id}:${s.id}`, s);

  // First occurrence of each step; later duplicates and unknown steps are extra.
  const byKey = new Map<string, ScheduledStep>();
  const recs: Rec[] = [];
  for (const ss of schedule.steps ?? []) {
    const key = `${ss.dishId}:${ss.stepId}`;
    const def = defs.get(key);
    if (def) {
      if (byKey.has(key)) continue;
      byKey.set(key, ss);
    }
    if (!validTimes(ss) || ss.end <= ss.start) continue;
    recs.push({
      key,
      dishId: ss.dishId,
      stepId: ss.stepId,
      label: def?.label ?? ss.label ?? key,
      start: ss.start,
      end: ss.end,
      equipment: def?.equipment ?? ss.equipment,
      temp: def ? def.ovenTempC : ss.ovenTempC,
      unit: ss.unit,
      cook: ss.cook,
      handsOn: def ? def.handsOn : ss.cook !== undefined,
    });
  }

  // Per-dish chain rules.
  for (const dish of input.dishes) {
    let prev: { idx: number; step: Step; ss: ScheduledStep } | undefined;
    let maxEnd = Number.NEGATIVE_INFINITY;
    const n = dish.steps.length;
    for (let i = 0; i < n; i++) {
      const st = dish.steps[i];
      const ss = byKey.get(`${dish.id}:${st.id}`);
      if (!ss || !validTimes(ss)) {
        chain.push({
          kind: "missing_step",
          dishId: dish.id,
          stepId: st.id,
          message: ss ? `"${st.label}" (${dish.name}) has no valid start and end times.` : `"${st.label}" (${dish.name}) is not in the schedule.`,
        });
        continue;
      }
      const len = ss.end - ss.start;
      if (len !== st.minutes) {
        chain.push({
          kind: "duration_mismatch",
          dishId: dish.id,
          stepId: st.id,
          at: ss.start,
          message: `"${st.label}" is scheduled for ${len} min but the recipe needs ${st.minutes} min.`,
        });
      }
      if (startRel !== undefined && ss.start < startRel) {
        chain.push({
          kind: "before_start",
          dishId: dish.id,
          stepId: st.id,
          at: ss.start,
          message: `"${st.label}" starts at ${at(ss.start)}, before the kitchen start time ${clockAt(serveAt, startRel)}.`,
        });
      }
      maxEnd = Math.max(maxEnd, ss.end);
      if (prev) {
        const a = prev.ss;
        const wait = ss.start - a.end;
        const gap = prev.step.minGapAfterMinutes ?? 0;
        const hold = prev.step.maxHoldMinutes;
        if (wait < 0) {
          chain.push({
            kind: "step_order",
            dishId: dish.id,
            stepId: st.id,
            at: ss.start,
            message: `"${st.label}" starts at ${at(ss.start)}, before "${prev.step.label}" ends at ${at(a.end)}.`,
          });
        } else if (prev.idx === i - 1) {
          if (wait < gap) {
            chain.push({
              kind: "rest_gap_short",
              dishId: dish.id,
              stepId: st.id,
              at: ss.start,
              message: `"${st.label}" starts ${wait} min after "${prev.step.label}"; it needs ${gap} min of rest first.`,
            });
          } else if (hold !== undefined && wait > gap + hold) {
            chain.push({
              kind: "hold_exceeded",
              dishId: dish.id,
              stepId: prev.step.id,
              at: a.end,
              message: `"${prev.step.label}" waits ${wait - gap} min before "${st.label}"; it can hold at most ${hold} min.`,
            });
          }
        }
      }
      prev = { idx: i, step: st, ss };
    }
    if (maxEnd > 0) {
      chain.push({
        kind: "late_for_serving",
        dishId: dish.id,
        at: maxEnd,
        message: `${dish.name} is ready at ${at(maxEnd)}, ${maxEnd} min after serving.`,
      });
    } else if (prev && prev.idx === n - 1) {
      const wait = -prev.ss.end;
      const gap = prev.step.minGapAfterMinutes ?? 0;
      const hold = prev.step.maxHoldMinutes;
      if (wait < gap) {
        chain.push({
          kind: "rest_gap_short",
          dishId: dish.id,
          stepId: prev.step.id,
          at: prev.ss.end,
          message: `${dish.name} is served ${wait} min after "${prev.step.label}" ends; it needs ${gap} min of rest.`,
        });
      } else if (hold !== undefined && wait > gap + hold) {
        chain.push({
          kind: "hold_exceeded",
          dishId: dish.id,
          stepId: prev.step.id,
          at: prev.ss.end,
          message: `${dish.name} waits ${wait - gap} min after "${prev.step.label}" before serving; it can hold at most ${hold} min.`,
        });
      }
    }
  }

  // Capacity at a minute, after outages.
  const outages = (input.kitchen.outages ?? []).map((o) => ({ ...o, fromRel: minutesBetween(serveAt, o.from) }));
  const capacity = (equipment: "oven" | "burner", t: number) =>
    (equipment === "oven" ? input.kitchen.ovens : input.kitchen.burners) -
    outages.filter((o) => o.equipment === equipment && o.fromRel <= t).reduce((sum, o) => sum + o.count, 0);
  const outageBreaks = (equipment: "oven" | "burner") => outages.filter((o) => o.equipment === equipment).map((o) => o.fromRel);
  const validUnit = (u: number | undefined, total: number): u is number => u !== undefined && Number.isInteger(u) && u >= 0 && u < total;

  // Ovens.
  const ovenRecs = recs.filter((r) => r.equipment === "oven");
  for (const r of ovenRecs) {
    if (r.unit !== undefined && !validUnit(r.unit, input.kitchen.ovens)) {
      addTimed("oven_overbooked", [r], r.start, `"${r.label}" uses oven ${r.unit + 1} but the kitchen has ${input.kitchen.ovens}.`, "unit");
    }
  }
  sweep(ovenRecs, (t, active) => {
    const units = new Map<number, Rec[]>();
    const loose: Rec[] = [];
    for (const r of active) {
      if (validUnit(r.unit, input.kitchen.ovens)) {
        const list = units.get(r.unit) ?? [];
        list.push(r);
        units.set(r.unit, list);
      } else {
        loose.push(r);
      }
    }
    // Spare slots in single-temperature ovens can absorb unassigned steps of that temperature.
    const spare = new Map<number | undefined, number>();
    for (const [u, list] of units) {
      const temps = new Set(list.map((r) => r.temp));
      if (temps.size > 1) {
        addTimed("oven_temp_conflict", list, t, `Oven ${u + 1} at ${at(t)}: ${names(list, true)} need different temperatures.`, `u${u}`);
      } else if (list.length > OVEN_SLOTS) {
        addTimed("oven_overbooked", list, t, `Oven ${u + 1} at ${at(t)}: ${list.length} dishes at once (limit ${OVEN_SLOTS}): ${names(list)}.`, `u${u}`);
      } else {
        const temp = list[0].temp;
        spare.set(temp, (spare.get(temp) ?? 0) + OVEN_SLOTS - list.length);
      }
    }
    const looseByTemp = new Map<number | undefined, number>();
    for (const r of loose) looseByTemp.set(r.temp, (looseByTemp.get(r.temp) ?? 0) + 1);
    let required = units.size;
    for (const [temp, count] of looseByTemp) required += Math.ceil(Math.max(0, count - (spare.get(temp) ?? 0)) / OVEN_SLOTS);
    const cap = capacity("oven", t);
    if (required > cap) {
      const tempBound = Math.max(units.size, Math.ceil(active.length / OVEN_SLOTS)) <= cap && new Set(active.map((r) => r.temp)).size > 1;
      const avail = `${Math.max(0, cap)} ${cap === 1 ? "is" : "are"} available`;
      if (tempBound) {
        addTimed("oven_temp_conflict", active, t, `At ${at(t)}: ${names(active, true)} need ${required} ovens at different temperatures but ${avail}.`);
      } else {
        addTimed("oven_overbooked", active, t, `At ${at(t)}: ${names(active)} need ${required} ovens but ${avail}.`);
      }
    }
  }, outageBreaks("oven"));

  // Burners.
  const burnerRecs = recs.filter((r) => r.equipment === "burner");
  for (const r of burnerRecs) {
    if (r.unit !== undefined && !validUnit(r.unit, input.kitchen.burners)) {
      addTimed("burner_overbooked", [r], r.start, `"${r.label}" uses burner ${r.unit + 1} but the kitchen has ${input.kitchen.burners}.`, "unit");
    }
  }
  sweep(burnerRecs, (t, active) => {
    const units = new Map<number, Rec[]>();
    let loose = 0;
    for (const r of active) {
      if (validUnit(r.unit, input.kitchen.burners)) {
        const list = units.get(r.unit) ?? [];
        list.push(r);
        units.set(r.unit, list);
      } else {
        loose++;
      }
    }
    for (const [u, list] of units) {
      if (list.length > 1) addTimed("burner_overbooked", list, t, `Burner ${u + 1} at ${at(t)}: ${names(list)} at once.`, `u${u}`);
    }
    const required = units.size + loose;
    const cap = capacity("burner", t);
    if (required > cap) {
      addTimed("burner_overbooked", active, t, `At ${at(t)}: ${names(active)} need ${required} burners but ${Math.max(0, cap)} ${cap === 1 ? "is" : "are"} available.`);
    }
  }, outageBreaks("burner"));

  // Cooks.
  const cooks = input.kitchen.cooks;
  const handsOn = recs.filter((r) => r.handsOn);
  for (const r of handsOn) {
    if (r.cook !== undefined && !cooks.includes(r.cook)) {
      addTimed("cook_overbooked", [r], r.start, `"${r.label}" is assigned to ${r.cook}, who is not one of the cooks (${cooks.join(", ") || "none"}).`, "cook");
    }
  }
  sweep(handsOn, (t, active) => {
    const byCook = new Map<string, Rec[]>();
    for (const r of active) {
      if (r.cook === undefined || !cooks.includes(r.cook)) continue;
      const list = byCook.get(r.cook) ?? [];
      list.push(r);
      byCook.set(r.cook, list);
    }
    for (const [cook, list] of byCook) {
      if (list.length > 1) addTimed("cook_overbooked", list, t, `${cook} at ${at(t)}: ${names(list)} are hands-on at the same time.`, cook);
    }
    if (active.length > cooks.length) {
      addTimed("cook_overbooked", active, t, `At ${at(t)}: ${active.length} hands-on steps (${names(active)}) but only ${cooks.length} ${cooks.length === 1 ? "cook" : "cooks"}.`);
    }
  });

  timed.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  return [...chain, ...timed];
}
