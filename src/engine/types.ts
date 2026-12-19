// Shared contract for the Dinner Rush scheduling engine.
// All times inside the engine are integer minutes relative to the serve time
// (negative = before serving). Conversion to wall-clock happens at the edges.

export type Equipment = "oven" | "burner" | "counter" | "none";

export interface Step {
  /** Unique within the dish, e.g. "roast". */
  id: string;
  /** Short imperative label shown in reminders, e.g. "Roast the turkey". */
  label: string;
  /** Duration in minutes (> 0). */
  minutes: number;
  equipment: Equipment;
  /** Required when equipment === "oven" (degrees Celsius). */
  ovenTempC?: number;
  /** Whether a cook must be actively working for the whole step. */
  handsOn: boolean;
  /**
   * Maximum minutes the step's output may wait before the next step of the
   * same dish (or before serving, for the last step). 0 = must flow directly.
   * Undefined = unlimited. Counted after minGapAfterMinutes: the wait between
   * this step's end and the next start must lie in [gap, gap + hold].
   */
  maxHoldMinutes?: number;
  /**
   * Minimum minutes that must pass after this step before the next step
   * (e.g. resting meat), or before serving for the last step. Default 0.
   */
  minGapAfterMinutes?: number;
}

export interface Dish {
  id: string;
  name: string;
  /** Steps run strictly in order. */
  steps: Step[];
}

/**
 * Equipment taken out of service from a wall-clock instant onward. Capacity
 * of that equipment type is reduced by `count` from `from` until the end.
 */
export interface KitchenOutage {
  equipment: "oven" | "burner";
  count: number;
  /** ISO-8601 wall-clock time the outage begins. */
  from: string;
}

export interface Kitchen {
  ovens: number;
  burners: number;
  cooks: string[];
  /** Equipment outages (set by replan on equipment_down events). */
  outages?: KitchenOutage[];
}

export interface PlanInput {
  title: string;
  /** ISO-8601 wall-clock serve time with offset, e.g. "2026-12-24T18:00:00+09:00". */
  serveAt: string;
  /**
   * Earliest ISO-8601 wall-clock time any step may start (usually "now" when
   * planning). Undefined = no lower bound.
   */
  startAt?: string;
  kitchen: Kitchen;
  dishes: Dish[];
}

export interface ScheduledStep {
  dishId: string;
  stepId: string;
  label: string;
  /** Minutes relative to serve time. */
  start: number;
  end: number;
  equipment: Equipment;
  /** Index of the oven/burner used, when equipment is oven/burner. */
  unit?: number;
  ovenTempC?: number;
  /** Cook assigned, only for handsOn steps. */
  cook?: string;
}

export interface Schedule {
  title: string;
  serveAt: string;
  steps: ScheduledStep[];
}

export type ViolationKind =
  | "missing_step"
  | "step_order"
  | "duration_mismatch"
  | "oven_temp_conflict"
  | "oven_overbooked"
  | "burner_overbooked"
  | "cook_overbooked"
  | "rest_gap_short"
  | "hold_exceeded"
  | "late_for_serving"
  | "before_start";

export interface CheckOptions {
  /**
   * When set, a schedule whose serveAt differs from this time is reported as
   * late_for_serving (used to grade schedules that move the serve time).
   */
  expectedServeAt?: string;
}

export interface Violation {
  kind: ViolationKind;
  dishId?: string;
  stepId?: string;
  /** Minutes relative to serve time where the violation happens. */
  at?: number;
  message: string;
}

export interface PlanResult {
  ok: boolean;
  schedule?: Schedule;
  /**
   * When infeasible: the earliest serve offset (minutes, >= 0) that works and
   * why. -1 means no serve time within the search window satisfies every
   * rule: plan() then returns no schedule; replan() returns a best-effort
   * schedule (hold limits relaxed) and lists its violations.
   */
  infeasible?: { earliestServeDelayMinutes: number; reason: string };
  violations: Violation[];
}

export interface Reminder {
  /** Stable id: `${dishId}:${stepId}`. */
  id: string;
  /** ISO-8601 wall-clock time the reminder fires. */
  at: string;
  cook?: string;
  text: string;
}

export type ReplanEvent =
  | { type: "delay"; dishId: string; stepId?: string; minutes: number }
  | { type: "equipment_down"; equipment: "oven" | "burner"; count: number }
  | { type: "serve_shift"; minutes: number }
  | { type: "step_done"; dishId: string; stepId: string };

export interface ReplanDiff {
  moved: { id: string; from: string; to: string }[];
  cancelled: string[];
  added: Reminder[];
}

export interface ReminderOptions {
  /**
   * Demo time-warp factor k. When k > 1, simulated wall-clock offsets are
   * divided by k and anchored so that `anchorAt` fires at now + 1 minute.
   */
  timeScale?: number;
  /** Real wall-clock "now" used as the time-warp anchor. Default: current time. */
  now?: Date;
  /**
   * Simulated ISO-8601 wall-clock instant that maps to now + 1 minute when
   * time-warping. Default: the start of the schedule's first step.
   */
  anchorAt?: string;
}

export interface ReplanResult {
  result: PlanResult;
  diff: ReplanDiff;
  /** The input after applying the event (step durations, outages, serve time). */
  input: PlanInput;
}
