import type { Reminder } from "../engine/types.ts";
import type { JobSpec, PlanState } from "./state.ts";

/** Marker placed in every reminder payload so the reply hook can recognise it. */
export const REMINDER_MARKER = "[dinner-rush]";

const JOB_NAME = /^dr-[0-9a-f]{6}-r\d+-\d+$/;

/** Merge reminders that fire at the same instant into one message, keeping each step's own line. */
export function groupReminders(reminders: Reminder[]): Reminder[] {
  const byTime = new Map<string, Reminder[]>();
  for (const r of [...reminders].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const list = byTime.get(r.at) ?? [];
    list.push(r);
    byTime.set(r.at, list);
  }
  return [...byTime.values()].map((g) => ({
    id: g.map((r) => r.id).join("+"),
    at: g[0].at,
    ...(g.some((r) => r.cook) ? { cook: [...new Set(g.map((r) => r.cook).filter(Boolean))].join(", ") } : {}),
    text: g.map((r) => r.text).join("\n"),
  }));
}

export function jobName(planId: string, revision: number, index: number): string {
  return `dr-${planId}-r${revision}-${index + 1}`;
}

/** A one-shot OpenClaw automation that fires a Dinner Rush reminder. */
export interface ReminderJob {
  name: string;
  description: string;
  enabled: true;
  agentId: string;
  schedule: { kind: "at"; at: string };
  sessionTarget: string;
  wakeMode: "now";
  /** Main-session jobs carry a system event; jobs bound to a conversation (`session:<key>`) carry an agent turn. */
  payload: { kind: "systemEvent"; text: string } | { kind: "agentTurn"; message: string };
  deleteAfterRun: true;
}

export function jobArgs(spec: JobSpec, plan: Pick<PlanState, "agentId" | "sessionTarget">): ReminderJob {
  return {
    name: spec.name,
    description: `Dinner Rush reminder ${spec.clock}: ${spec.reminder.text.split("\n")[0]}`,
    enabled: true,
    agentId: plan.agentId,
    schedule: { kind: "at", at: spec.reminder.at },
    sessionTarget: plan.sessionTarget,
    wakeMode: "now",
    payload: plan.sessionTarget.startsWith("session:")
      ? { kind: "agentTurn", message: `${REMINDER_MARKER} ${spec.name}` }
      : { kind: "systemEvent", text: `${REMINDER_MARKER} ${spec.name}` },
    deleteAfterRun: true,
  };
}

// Words that describe how a dish is cooked rather than what it is; they alone do not identify a dish.
const GENERIC_WORDS = new Set(["roast", "roasted", "baked", "mashed", "fried", "steamed", "grilled", "glazed", "garlic", "herb", "herbed", "green", "sauce", "with", "fresh", "homemade", "honey", "classic", "slow", "quick", "warm", "spicy", "sweet", "dinner", "simple", "easy"]);

/** True when the text names the dish: its full name, its id, or a distinctive word of its name ("turkey" for "Roast turkey"). */
function mentionsDish(text: string, dish: { id: string; name: string }): boolean {
  const name = dish.name.toLowerCase();
  if (text.includes(name) || text.includes(dish.id.replace(/-/g, " "))) return true;
  const words = name.split(/[^a-z]+/).filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));
  return words.some((w) => new RegExp(`\\b${w}\\b`).test(text));
}

export type GuardDecision = { kind: "allow" } | { kind: "block"; note: string };

const READ_ONLY_ACTIONS: Record<string, true> = { list: true, get: true, runs: true, status: true, show: true };

function field(obj: unknown, key: string): unknown {
  return typeof obj === "object" && obj !== null && key in obj ? (obj as Record<string, unknown>)[key] : undefined;
}

/**
 * Decide whether an agent-made `automations` call may run. Dinner Rush
 * reminders are created and deleted only by dinner_plan / dinner_replan, which
 * save exactly the checked plan; the agent may not add, edit, run or delete them
 * by hand. Every other automation passes untouched.
 */
export function guardAutomationsCall(params: Record<string, unknown>, plan: PlanState | undefined, now = Date.now()): GuardDecision {
  const action = typeof params.action === "string" ? params.action : "";
  // The tool accepts the job nested under `job` or as flat parameters.
  const job = field(params, "job") ?? params;
  const payload = field(job, "payload");
  const name = String(field(job, "name") ?? "");
  const payloadText = `${field(payload, "text") ?? ""} ${field(payload, "message") ?? ""}`;
  const names = Array.isArray(params.names) ? params.names.map(String) : [];
  const createsOurs = JOB_NAME.test(name) || payloadText.includes(REMINDER_MARKER) || names.some((n) => JOB_NAME.test(n));
  // While a plan has reminders pending, a hand-made reminder about one of its dishes would duplicate or contradict them.
  const pending = plan?.jobs.some((j) => j.jobId && Date.parse(j.reminder.at) > now) ?? false;
  const about = `${name} ${payloadText} ${names.join(" ")}`.toLowerCase();
  const dish = pending ? plan!.input.dishes.find((d) => mentionsDish(about, d)) : undefined;
  if ((action === "add" || action === "plan") && (createsOurs || dish)) {
    return {
      kind: "block",
      note: `Dinner Rush guard: cooking reminders${dish ? ` for ${dish.name}` : ""} are already saved by dinner_plan / dinner_replan from the checked plan. Do not create them with automations; use dinner_replan to change them.`,
    };
  }
  const id = typeof params.jobId === "string" ? params.jobId : typeof params.id === "string" ? params.id : undefined;
  const saved = new Set([...(plan?.jobs ?? []), ...(plan?.retiredJobs ?? [])].map((j) => j.jobId).filter(Boolean));
  if (id && saved.has(id) && !READ_ONLY_ACTIONS[action]) {
    return { kind: "block", note: `Dinner Rush guard: job ${id} is a reminder of plan ${plan?.planId}. Use dinner_replan to move or cancel cooking reminders.` };
  }
  return { kind: "allow" };
}

/** The job of the current plan with this name, if any (used when a reminder fires). */
export function findJob(plan: PlanState | undefined, name: unknown): JobSpec | undefined {
  if (!plan || typeof name !== "string") return undefined;
  return plan.jobs.find((j) => j.name === name);
}

export function reminderText(plan: PlanState, spec: JobSpec): string {
  const warp = plan.timeScale > 1 ? `, time-warp ${plan.timeScale}x` : "";
  return `Reminder ${spec.clock} — ${plan.input.title}\n${spec.reminder.text}\n(plan ${plan.planId} rev ${plan.revision}${warp})`;
}
