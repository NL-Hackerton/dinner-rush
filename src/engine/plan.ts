// Deterministic backward scheduler.
//
// Each dish is a chain of steps. Dishes are placed one at a time into a
// per-minute resource timeline (oven units with temperature, burners, cooks),
// each as late as possible: the last step ends as close to serving as its rest
// and hold window allow, and every earlier step ends as close as possible to
// the start of its successor. Placement of one dish is a depth-first search
// over integer end times with failure memoisation; resource conflicts jump the
// candidate end past the blocking minute. When a dish cannot be placed, it is
// moved to the front of the dish order and the attempt is repeated
// (squeaky-wheel). If no order works at the requested serve time, the serve
// time is delayed in 5-minute increments up to 180 minutes.

import { check, OVEN_SLOTS } from "./check.ts";
import { clockAt, minutesBetween, shiftIso } from "./time.ts";
import type {
  Dish,
  Equipment,
  KitchenOutage,
  PlanInput,
  PlanResult,
  Schedule,
  ScheduledStep,
  Step,
} from "./types.ts";

export const SERVE_DELAY_STEP_MINUTES = 5;
export const MAX_SERVE_DELAY_MINUTES = 180;

const EQUIPMENT: Record<Equipment, true> = { oven: true, burner: true, counter: true, none: true };

function isNonNegInt(v: unknown): boolean {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/** Structural validation of a PlanInput. Returns human-readable problems. */
export function validateInput(input: PlanInput): string[] {
  const errors: string[] = [];
  if (!input || typeof input !== "object") return ["input must be an object"];
  if (typeof input.title !== "string") errors.push("title must be a string");
  if (typeof input.serveAt !== "string" || Number.isNaN(Date.parse(input.serveAt))) {
    errors.push("serveAt must be an ISO-8601 time with offset");
  }
  if (input.startAt !== undefined && (typeof input.startAt !== "string" || Number.isNaN(Date.parse(input.startAt)))) {
    errors.push("startAt must be an ISO-8601 time with offset");
  }
  const k = input.kitchen;
  if (!k || typeof k !== "object") {
    errors.push("kitchen is required");
  } else {
    if (!isNonNegInt(k.ovens)) errors.push("kitchen.ovens must be a non-negative integer");
    if (!isNonNegInt(k.burners)) errors.push("kitchen.burners must be a non-negative integer");
    if (!Array.isArray(k.cooks) || k.cooks.some((c) => typeof c !== "string" || c === "")) {
      errors.push("kitchen.cooks must be an array of names");
    } else if (new Set(k.cooks).size !== k.cooks.length) {
      errors.push("kitchen.cooks must be unique");
    }
    for (const o of k.outages ?? []) {
      if ((o.equipment !== "oven" && o.equipment !== "burner") || !isNonNegInt(o.count) || Number.isNaN(Date.parse(o.from))) {
        errors.push("kitchen.outages entries need equipment oven|burner, integer count and ISO from");
      }
    }
  }
  if (!Array.isArray(input.dishes) || input.dishes.length === 0) {
    errors.push("dishes must be a non-empty array");
    return errors;
  }
  const dishIds = new Set<string>();
  for (const d of input.dishes) {
    if (!d || typeof d.id !== "string" || d.id === "") {
      errors.push("every dish needs a non-empty id");
      continue;
    }
    if (dishIds.has(d.id)) errors.push(`duplicate dish id "${d.id}"`);
    dishIds.add(d.id);
    // An empty step list is a ready-made dish (bought, or finished ahead of time).
    if (!Array.isArray(d.steps)) {
      errors.push(`dish "${d.id}" needs a steps array`);
      continue;
    }
    const stepIds = new Set<string>();
    for (const s of d.steps) {
      const where = `${d.id}:${s?.id}`;
      if (!s || typeof s.id !== "string" || s.id === "") {
        errors.push(`dish "${d.id}" has a step without id`);
        continue;
      }
      if (stepIds.has(s.id)) errors.push(`duplicate step id ${where}`);
      stepIds.add(s.id);
      if (typeof s.label !== "string") errors.push(`${where} needs a label`);
      if (!isNonNegInt(s.minutes) || s.minutes === 0) errors.push(`${where} minutes must be a positive integer`);
      if (!Object.hasOwn(EQUIPMENT, s.equipment)) errors.push(`${where} equipment must be oven, burner, counter or none`);
      if (s.equipment === "oven" && !(typeof s.ovenTempC === "number" && s.ovenTempC > 0)) {
        errors.push(`${where} is an oven step and needs ovenTempC`);
      }
      if (typeof s.handsOn !== "boolean") errors.push(`${where} handsOn must be true or false`);
      if (s.maxHoldMinutes !== undefined && !isNonNegInt(s.maxHoldMinutes)) errors.push(`${where} maxHoldMinutes must be a non-negative integer`);
      if (s.minGapAfterMinutes !== undefined && !isNonNegInt(s.minGapAfterMinutes)) errors.push(`${where} minGapAfterMinutes must be a non-negative integer`);
    }
  }
  return errors;
}

export function assertValidInput(input: PlanInput): void {
  const errors = validateInput(input);
  if (errors.length) throw new Error(`Invalid plan input: ${errors.join("; ")}`);
}

// ---------------------------------------------------------------------------
// Resource timeline

export type BlockReason = "oven_temp" | "oven_full" | "burner" | "cook" | "start" | "hold";

interface Outage {
  equipment: "oven" | "burner";
  count: number;
  /** Minute in the solver frame. */
  from: number;
}

type Fit = { unit?: number; cook?: string; block?: undefined } | { block: number; why: BlockReason; temp?: number };

class Timeline {
  readonly lo: number;
  readonly hi: number;
  private readonly ovenCount: Uint8Array[];
  private readonly ovenTemp: Int32Array[];
  private readonly ovenInUse: Int16Array;
  private readonly ovenCap: Int16Array;
  private readonly burnerBusy: Uint8Array[];
  private readonly burnerInUse: Int16Array;
  private readonly burnerCap: Int16Array;
  private readonly cookBusy: Uint8Array[];
  readonly cookLoad: number[];
  readonly ovens: number;
  readonly burners: number;
  readonly cooks: readonly string[];

  constructor(ovens: number, burners: number, cooks: readonly string[], lo: number, hi: number, outages: readonly Outage[]) {
    this.ovens = ovens;
    this.burners = burners;
    this.cooks = cooks;
    this.lo = lo;
    this.hi = hi;
    const len = hi - lo + 1;
    this.ovenCount = Array.from({ length: ovens }, () => new Uint8Array(len));
    this.ovenTemp = Array.from({ length: ovens }, () => new Int32Array(len));
    this.ovenInUse = new Int16Array(len);
    this.ovenCap = new Int16Array(len).fill(ovens);
    this.burnerBusy = Array.from({ length: burners }, () => new Uint8Array(len));
    this.burnerInUse = new Int16Array(len);
    this.burnerCap = new Int16Array(len).fill(burners);
    this.cookBusy = cooks.map(() => new Uint8Array(len));
    this.cookLoad = cooks.map(() => 0);
    for (const o of outages) {
      const cap = o.equipment === "oven" ? this.ovenCap : this.burnerCap;
      for (let i = Math.max(0, Math.ceil(o.from) - lo); i < len; i++) cap[i] -= o.count;
    }
  }

  /** Finds a resource assignment for a step over [s, e), or the latest blocking minute. */
  fit(step: Step, s: number, e: number): Fit {
    let unit: number | undefined;
    if (step.equipment === "oven") {
      const r = this.ovenFit(s, e, step.ovenTempC ?? 0);
      if (r.block !== undefined) return r;
      unit = r.unit;
    } else if (step.equipment === "burner") {
      const r = this.burnerFit(s, e);
      if (r.block !== undefined) return r;
      unit = r.unit;
    }
    if (!step.handsOn) return { unit };
    const c = this.cookFit(s, e);
    if (c.block !== undefined) return c;
    return { unit, cook: c.cook };
  }

  private ovenFit(s: number, e: number, temp: number): Fit {
    let best = -1;
    let bestShare = -1;
    let jump = Number.NEGATIVE_INFINITY;
    let jumpWhy: BlockReason = "oven_full";
    let jumpTemp: number | undefined;
    for (let u = 0; u < this.ovens; u++) {
      const count = this.ovenCount[u];
      const temps = this.ovenTemp[u];
      let share = 0;
      let blockAt = Number.NEGATIVE_INFINITY;
      let why: BlockReason = "oven_full";
      let otherTemp: number | undefined;
      for (let m = e - 1; m >= s; m--) {
        const i = m - this.lo;
        const c = count[i];
        if (c === 0) {
          if (this.ovenInUse[i] >= this.ovenCap[i]) {
            blockAt = m;
            break;
          }
        } else if (c >= OVEN_SLOTS) {
          blockAt = m;
          break;
        } else if (temps[i] !== temp) {
          blockAt = m;
          why = "oven_temp";
          otherTemp = temps[i];
          break;
        } else {
          share++;
        }
      }
      if (blockAt === Number.NEGATIVE_INFINITY) {
        if (share > bestShare) {
          best = u;
          bestShare = share;
        }
      } else if (blockAt > jump) {
        jump = blockAt;
        jumpWhy = why;
        jumpTemp = otherTemp;
      }
    }
    if (best >= 0) return { unit: best };
    return { block: jump, why: jumpWhy, temp: jumpTemp };
  }

  private burnerFit(s: number, e: number): Fit {
    let jump = Number.NEGATIVE_INFINITY;
    for (let u = 0; u < this.burners; u++) {
      const busy = this.burnerBusy[u];
      let blockAt = Number.NEGATIVE_INFINITY;
      for (let m = e - 1; m >= s; m--) {
        const i = m - this.lo;
        if (busy[i] || this.burnerInUse[i] >= this.burnerCap[i]) {
          blockAt = m;
          break;
        }
      }
      if (blockAt === Number.NEGATIVE_INFINITY) return { unit: u };
      if (blockAt > jump) jump = blockAt;
    }
    return { block: jump, why: "burner" };
  }

  private cookFit(s: number, e: number): Fit {
    let best = -1;
    let jump = Number.NEGATIVE_INFINITY;
    for (let c = 0; c < this.cooks.length; c++) {
      const busy = this.cookBusy[c];
      let blockAt = Number.NEGATIVE_INFINITY;
      for (let m = e - 1; m >= s; m--) {
        if (busy[m - this.lo]) {
          blockAt = m;
          break;
        }
      }
      if (blockAt === Number.NEGATIVE_INFINITY) {
        if (best < 0 || this.cookLoad[c] < this.cookLoad[best]) best = c;
      } else if (blockAt > jump) {
        jump = blockAt;
      }
    }
    if (best >= 0) return { cook: this.cooks[best] };
    return { block: jump, why: "cook" };
  }

  /** Records a step's resource use. Out-of-range minutes are clipped. */
  book(equipment: Equipment, s: number, e: number, unit: number | undefined, temp: number | undefined, cook: string | undefined): void {
    const from = Math.max(Math.floor(s), this.lo) - this.lo;
    const to = Math.min(Math.ceil(e), this.hi + 1) - this.lo;
    if (equipment === "oven" && unit !== undefined && unit >= 0 && unit < this.ovens) {
      const count = this.ovenCount[unit];
      for (let i = from; i < to; i++) {
        if (count[i] === 0) this.ovenInUse[i]++;
        count[i]++;
        this.ovenTemp[unit][i] = temp ?? 0;
      }
    } else if (equipment === "burner" && unit !== undefined && unit >= 0 && unit < this.burners) {
      const busy = this.burnerBusy[unit];
      for (let i = from; i < to; i++) {
        if (!busy[i]) this.burnerInUse[i]++;
        busy[i] = 1;
      }
    }
    if (cook !== undefined) {
      const c = this.cooks.indexOf(cook);
      if (c >= 0) {
        for (let i = from; i < to; i++) this.cookBusy[c][i] = 1;
        this.cookLoad[c] += e - s;
      }
    }
  }

  /** First unit that can take a frozen step without conflict (used when its unit is missing). */
  anyUnit(equipment: Equipment, s: number, e: number, temp: number | undefined): number | undefined {
    if (equipment === "oven") {
      const r = this.ovenFit(Math.max(s, this.lo), Math.min(e, this.hi + 1), temp ?? 0);
      return r.block === undefined ? r.unit : this.ovens > 0 ? 0 : undefined;
    }
    if (equipment === "burner") {
      const r = this.burnerFit(Math.max(s, this.lo), Math.min(e, this.hi + 1));
      return r.block === undefined ? r.unit : this.burners > 0 ? 0 : undefined;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Solver

/** One dish to place. Steps before `first` are frozen (already scheduled). */
export interface DishJob {
  dishIndex: number;
  dish: Dish;
  first: number;
  /** End of the frozen step `first - 1`, if any. */
  prevEnd?: number;
  /** Earliest start per step index (from delay events). */
  notBefore: Map<number, number>;
}

export interface SolveContext {
  input: PlanInput;
  jobs: DishJob[];
  /** Already-fixed steps, in the solver frame. */
  frozen: ScheduledStep[];
  /** Earliest start for any step that is placed. */
  lowerBound: number;
  outages: Outage[];
  /** Ignore hold limits that frozen history has already made impossible. */
  relaxFrozen: boolean;
  /** Ignore every hold limit (best-effort replanning when nothing satisfies all rules). */
  relaxHolds: boolean;
}

interface Stats {
  counts: Record<BlockReason, number>;
  temp?: number;
}

export interface Failure {
  dishIndex: number;
  why: BlockReason;
  otherTemp?: number;
}

export function outagesInFrame(input: PlanInput, frameServeAt: string): Outage[] {
  return (input.kitchen.outages ?? []).map((o: KitchenOutage) => ({
    equipment: o.equipment,
    count: o.count,
    from: minutesBetween(frameServeAt, o.from),
  }));
}

function dominant(stats: Stats): BlockReason {
  const order: BlockReason[] = ["oven_temp", "oven_full", "burner", "cook", "start", "hold"];
  let best: BlockReason = "hold";
  let bestCount = 0;
  for (const r of order) {
    if (stats.counts[r] > bestCount) {
      best = r;
      bestCount = stats.counts[r];
    }
  }
  return best;
}

/**
 * Places steps `from..to` of one dish as late as possible. The end of step
 * `to` is bounded by serving (when it is the last step) or by `nextStart`,
 * the already placed start of step `to + 1`. Returns the placed steps or null.
 */
function placeDish(
  job: DishJob,
  tl: Timeline,
  serve: number,
  ctx: SolveContext,
  stats: Stats,
  from: number,
  to: number,
  nextStart?: number,
): ScheduledStep[] | null {
  const steps = job.dish.steps;
  const n = steps.length;
  if (n === 0) return [];
  const holdOf = (s: Step) => (ctx.relaxHolds ? undefined : s.maxHoldMinutes);
  const last = steps[n - 1];
  const lastGap = last.minGapAfterMinutes ?? 0;
  const lastHold = holdOf(last);
  if (job.first >= n) {
    // Fully frozen dish: only its serve window can fail.
    if (ctx.relaxFrozen || ctx.relaxHolds || job.prevEnd === undefined) return [];
    const wait = serve - job.prevEnd;
    if (wait >= lastGap && (lastHold === undefined || wait <= lastGap + lastHold)) return [];
    stats.counts.hold++;
    return null;
  }
  const span = tl.hi - tl.lo + 1;
  const failed = new Set<number>();
  const out: ScheduledStep[] = [];

  const tryStep = (i: number, wLo: number, wHi: number): boolean => {
    const st = steps[i];
    const dur = st.minutes;
    let minStart = Math.max(ctx.lowerBound, job.notBefore.get(i) ?? Number.NEGATIVE_INFINITY);
    let maxStart = Number.POSITIVE_INFINITY;
    if (i === job.first && job.prevEnd !== undefined) {
      const prev = steps[i - 1];
      const gap = prev.minGapAfterMinutes ?? 0;
      minStart = Math.max(minStart, job.prevEnd + gap);
      const hold = holdOf(prev);
      if (hold !== undefined && !ctx.relaxFrozen) maxStart = job.prevEnd + gap + hold;
    }
    const lowE = Math.max(wLo, minStart + dur, tl.lo + dur);
    let e = Math.min(wHi, maxStart + dur, tl.hi);
    while (e >= lowE) {
      const key = i * span + (e - tl.lo);
      if (failed.has(key)) {
        e--;
        continue;
      }
      const s = e - dur;
      const fit = tl.fit(st, s, e);
      if (fit.block !== undefined) {
        stats.counts[fit.why]++;
        if (fit.why === "oven_temp" && "temp" in fit && fit.temp !== undefined) stats.temp = fit.temp;
        e = fit.block;
        continue;
      }
      out[i] = {
        dishId: job.dish.id,
        stepId: st.id,
        label: st.label,
        start: s,
        end: e,
        equipment: st.equipment,
        ...(fit.unit !== undefined ? { unit: fit.unit } : {}),
        ...(st.equipment === "oven" ? { ovenTempC: st.ovenTempC } : {}),
        ...(fit.cook !== undefined ? { cook: fit.cook } : {}),
      };
      if (i === from) return true;
      const prev = steps[i - 1];
      const gap = prev.minGapAfterMinutes ?? 0;
      const hold = holdOf(prev);
      if (tryStep(i - 1, hold === undefined ? Number.NEGATIVE_INFINITY : s - gap - hold, s - gap)) return true;
      failed.add(key);
      e--;
    }
    if (minStart + dur >= wLo) stats.counts.start++;
    else stats.counts.hold++;
    return false;
  };

  let wHi = serve - lastGap;
  let wLo = lastHold === undefined ? Number.NEGATIVE_INFINITY : serve - lastGap - lastHold;
  if (to < n - 1) {
    const st = steps[to];
    const gap = st.minGapAfterMinutes ?? 0;
    wHi = nextStart! - gap;
    const hold = holdOf(st);
    wLo = hold === undefined ? Number.NEGATIVE_INFINITY : wHi - hold;
  }
  if (!tryStep(to, wLo, wHi)) return null;
  return out.slice(from, to + 1);
}

/** Links with at most this much hold are "tight": the tail they form is placed before any head. */
const TIGHT_HOLD_MINUTES = 30;

/** Index of the first step of the dish's tail: the suffix joined to serving by tight holds. */
function tailStart(job: DishJob): number {
  const steps = job.dish.steps;
  let t = steps.length - 1;
  while (t > job.first) {
    const hold = steps[t - 1].maxHoldMinutes;
    if (hold === undefined || hold > TIGHT_HOLD_MINUTES) break;
    t--;
  }
  return Math.max(t, job.first);
}

function initialOrder(jobs: DishJob[]): number[] {
  const key = (j: DishJob) => {
    const steps = j.dish.steps;
    const rest = steps.slice(j.first);
    const lastHold = steps.at(-1)?.maxHoldMinutes ?? Number.POSITIVE_INFINITY;
    let oven = 0;
    let total = 0;
    for (const s of rest) {
      total += s.minutes + (s.minGapAfterMinutes ?? 0);
      if (s.equipment === "oven") oven += s.minutes;
    }
    return { lastHold, oven, total };
  };
  const keyed = jobs.map((j, idx) => ({ idx, k: key(j), d: j.dishIndex }));
  keyed.sort((a, b) => a.k.lastHold - b.k.lastHold || b.k.oven - a.k.oven || b.k.total - a.k.total || a.d - b.d);
  return keyed.map((x) => x.idx);
}

function emptyStats(): Stats {
  return { counts: { oven_temp: 0, oven_full: 0, burner: 0, cook: 0, start: 0, hold: 0 } };
}

/** Timeline bounds wide enough for every candidate serve time. */
function frameBounds(ctx: SolveContext, maxServe: number): { lo: number; hi: number } {
  let lo = Math.floor(ctx.lowerBound);
  let hi = Math.ceil(maxServe);
  for (const f of ctx.frozen) {
    lo = Math.min(lo, Math.floor(f.start));
    hi = Math.max(hi, Math.ceil(f.end));
  }
  return { lo, hi };
}

type Attempt = { steps: ScheduledStep[] } | { failedPos: number; stats: Stats };

/**
 * One placement pass in a fixed dish order. With `split`, every dish's tail
 * (see tailStart) is placed first and the remaining head steps afterwards, so
 * flexible prep work cannot take the cooks and burners that the
 * serve-critical steps of later dishes need.
 */
function attempt(ctx: SolveContext, serve: number, bounds: { lo: number; hi: number }, order: number[], split: boolean): Attempt {
  const { kitchen } = ctx.input;
  const tl = new Timeline(kitchen.ovens, kitchen.burners, kitchen.cooks, bounds.lo, bounds.hi, ctx.outages);
  for (const f of ctx.frozen) {
    // Schedules from other sources may omit units; give frozen steps one so capacity counts hold.
    if (f.unit === undefined && (f.equipment === "oven" || f.equipment === "burner")) {
      const unit = tl.anyUnit(f.equipment, f.start, f.end, f.ovenTempC);
      if (unit !== undefined) f.unit = unit;
    }
    tl.book(f.equipment, f.start, f.end, f.unit, f.ovenTempC, f.cook);
  }
  const placed: ScheduledStep[] = [];
  const tailStartAt = new Map<number, number>();
  const place = (pos: number, from: number, to: number, nextStart?: number): Stats | ScheduledStep[] => {
    const stats = emptyStats();
    const steps = placeDish(ctx.jobs[order[pos]], tl, serve, ctx, stats, from, to, nextStart);
    if (!steps) return stats;
    for (const s of steps) {
      tl.book(s.equipment, s.start, s.end, s.unit, s.ovenTempC, s.cook);
      placed.push(s);
    }
    return steps;
  };
  for (let pos = 0; pos < order.length; pos++) {
    const job = ctx.jobs[order[pos]];
    const n = job.dish.steps.length;
    const from = split ? tailStart(job) : job.first;
    const r = place(pos, from, n - 1);
    if (!Array.isArray(r)) return { failedPos: pos, stats: r };
    if (r.length) tailStartAt.set(pos, r[0].start);
  }
  if (split) {
    for (let pos = 0; pos < order.length; pos++) {
      const job = ctx.jobs[order[pos]];
      const t = tailStart(job);
      if (t <= job.first || job.first >= job.dish.steps.length) continue;
      const r = place(pos, job.first, t - 1, tailStartAt.get(pos));
      if (!Array.isArray(r)) return { failedPos: pos, stats: r };
    }
  }
  return { steps: placed };
}

/** Tries to place every dish for one serve time. */
export function solveAt(ctx: SolveContext, serve: number, bounds: { lo: number; hi: number }): { steps: ScheduledStep[] } | { failure: Failure } {
  let firstFailure: Failure | undefined;
  const maxAttempts = Math.max(4, ctx.jobs.length * 2);
  for (const split of [false, true]) {
    let order = initialOrder(ctx.jobs);
    const seen = new Set<string>();
    for (let i = 0; i < maxAttempts; i++) {
      const sig = order.join(",");
      if (seen.has(sig)) break;
      seen.add(sig);
      const r = attempt(ctx, serve, bounds, order, split);
      if ("steps" in r) return r;
      const failedJob = order[r.failedPos];
      firstFailure ??= { dishIndex: ctx.jobs[failedJob].dishIndex, why: dominant(r.stats), otherTemp: r.stats.temp };
      if (r.failedPos === 0) break;
      order = [failedJob, ...order.slice(0, r.failedPos), ...order.slice(r.failedPos + 1)];
    }
  }
  return { failure: firstFailure! };
}

export interface SearchOutcome {
  delay: number;
  steps?: ScheduledStep[];
  /** Why the requested serve time failed (undefined when delay is 0). */
  failure?: Failure;
}

/**
 * Searches serve delays 0, 5, ..., 180 (and, when `fine`, every minute up to
 * 180 if no 5-minute step works). `delay` is -1 when nothing works.
 */
export function searchServe(ctx: SolveContext, target: number, fine: boolean): SearchOutcome {
  const bounds = frameBounds(ctx, target + MAX_SERVE_DELAY_MINUTES);
  let failure: Failure | undefined;
  const tried = new Set<number>();
  const passes = fine ? [SERVE_DELAY_STEP_MINUTES, 1] : [SERVE_DELAY_STEP_MINUTES];
  for (const step of passes) {
    for (let d = 0; d <= MAX_SERVE_DELAY_MINUTES; d += step) {
      if (tried.has(d)) continue;
      tried.add(d);
      const r = solveAt(ctx, target + d, bounds);
      if ("steps" in r) return { delay: d, steps: r.steps, failure };
      failure ??= r.failure;
    }
  }
  return { delay: -1, failure };
}

const WHY_TEXT: Record<BlockReason, string> = {
  oven_temp: "the oven is needed at a different temperature at the same time",
  oven_full: "every oven is full at the time it needs one",
  burner: "every burner is busy at the time it needs one",
  cook: "no cook is free for its hands-on steps",
  start: "there is not enough time left before serving",
  hold: "its rest and hold limits cannot be met alongside the other dishes",
};

export function failureReason(input: PlanInput, frameServeAt: string, target: number, outcome: SearchOutcome): string {
  const f = outcome.failure;
  const dish = f ? input.dishes[f.dishIndex] : undefined;
  let why = f ? WHY_TEXT[f.why] : "the dishes cannot be scheduled";
  if (f?.why === "oven_temp" && dish) {
    const temps = [...new Set(dish.steps.filter((s) => s.equipment === "oven").map((s) => s.ovenTempC))];
    why = `it needs the oven at ${temps.join("/")}°C while the oven is in use at ${f.otherTemp ?? "another temperature"}${f.otherTemp ? "°C" : ""}`;
  }
  const head = `${dish ? dish.name : "The menu"} cannot be ready at ${clockAt(frameServeAt, target)}: ${why}.`;
  if (outcome.delay < 0) return `${head} No feasible serve time within ${MAX_SERVE_DELAY_MINUTES} minutes.`;
  return `${head} Earliest feasible serve time is ${clockAt(frameServeAt, target + outcome.delay)} (+${outcome.delay} min).`;
}

/** Converts solver-frame steps to a Schedule whose times are relative to `serve`. */
export function buildSchedule(input: PlanInput, frameServeAt: string, serve: number, steps: ScheduledStep[]): Schedule {
  const dishOrder = new Map(input.dishes.map((d, i) => [d.id, i]));
  const stepOrder = new Map<string, number>();
  for (const d of input.dishes) d.steps.forEach((s, i) => stepOrder.set(`${d.id}:${s.id}`, i));
  const shifted = steps.map((s) => ({ ...s, start: s.start - serve, end: s.end - serve }));
  shifted.sort(
    (a, b) =>
      a.start - b.start ||
      (dishOrder.get(a.dishId) ?? 0) - (dishOrder.get(b.dishId) ?? 0) ||
      (stepOrder.get(`${a.dishId}:${a.stepId}`) ?? 0) - (stepOrder.get(`${b.dishId}:${b.stepId}`) ?? 0),
  );
  return { title: input.title, serveAt: shiftIso(frameServeAt, serve), steps: shifted };
}

/** Lower bound on start times when no startAt is given: everything in sequence. */
function defaultLowerBound(input: PlanInput): number {
  let total = 60;
  for (const d of input.dishes) {
    for (const s of d.steps) total += s.minutes + (s.minGapAfterMinutes ?? 0) + (s.maxHoldMinutes ?? 0);
  }
  return -total;
}

export function plan(input: PlanInput): PlanResult {
  assertValidInput(input);
  const frame = input.serveAt;
  const lowerBound = input.startAt !== undefined ? Math.ceil(minutesBetween(frame, input.startAt)) : defaultLowerBound(input);
  const ctx: SolveContext = {
    input,
    jobs: input.dishes.map((dish, dishIndex) => ({ dishIndex, dish, first: 0, notBefore: new Map() })),
    frozen: [],
    lowerBound,
    outages: outagesInFrame(input, frame),
    relaxFrozen: false,
    relaxHolds: false,
  };
  const outcome = searchServe(ctx, 0, false);
  if (outcome.delay < 0 || !outcome.steps) {
    return {
      ok: false,
      violations: [],
      infeasible: { earliestServeDelayMinutes: -1, reason: failureReason(input, frame, 0, outcome) },
    };
  }
  const schedule = buildSchedule(input, frame, outcome.delay, outcome.steps);
  const violations = check(input, schedule);
  let reason: string | undefined;
  if (outcome.delay > 0) {
    reason = failureReason(input, frame, 0, outcome);
    if (input.startAt !== undefined) {
      // If the menu fits when cooking may start earlier, the start time is the real cause.
      const free = { ...ctx, lowerBound: defaultLowerBound(input) };
      const r = solveAt(free, 0, frameBounds(free, 0));
      if ("steps" in r) {
        const first = r.steps.reduce((a, b) => (b.start < a.start ? b : a));
        const dish = input.dishes.find((d) => d.id === first.dishId)!;
        reason =
          `${dish.name} would need to start at ${clockAt(frame, first.start)} to serve at ${clockAt(frame, 0)}, ` +
          `but cooking starts at ${clockAt(frame, lowerBound)}. Earliest feasible serve time is ${clockAt(frame, outcome.delay)} (+${outcome.delay} min).`;
      }
    }
  }
  return {
    ok: outcome.delay === 0 && violations.length === 0,
    schedule,
    ...(reason !== undefined ? { infeasible: { earliestServeDelayMinutes: outcome.delay, reason } } : {}),
    violations,
  };
}
