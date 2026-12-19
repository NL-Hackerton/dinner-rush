import type { Reminder } from "../engine/types.ts";
import type { JobSpec, PlanState } from "./state.ts";

/** Marker placed in every reminder payload so the reply hook can recognise it. */
export const REMINDER_MARKER = "[dinner-rush]";

export const MAX_REMINDERS = 8;

/**
 * Merge reminders that fire close together into one message so the cooks get
 * fewer interruptions. Reminders within
 * `windowMinutes` real minutes of the first one in a group are merged.
 */
export function groupReminders(reminders: Reminder[], windowMinutes: number): Reminder[] {
  const sorted = [...reminders].sort((a, b) => a.at.localeCompare(b.at));
  const groups: Reminder[][] = [];
  for (const r of sorted) {
    const last = groups[groups.length - 1];
    if (last && Date.parse(r.at) - Date.parse(last[0].at) <= windowMinutes * 60_000) last.push(r);
    else groups.push([r]);
  }
  return groups.map((g) => ({
    id: g.map((r) => r.id).join("+"),
    at: g[0].at,
    cook: [...new Set(g.map((r) => r.cook).filter(Boolean))].join(", ") || undefined,
    text: g.map((r) => r.text).join("\n"),
  }));
}

/** Group with a growing window until at most MAX_REMINDERS remain. */
export function compactReminders(reminders: Reminder[], timeScale: number): Reminder[] {
  // Window expressed in simulated minutes, converted to real minutes.
  for (const simWindow of [5, 10, 15, 20, 30, 45, 60, 90, 120]) {
    const grouped = groupReminders(reminders, simWindow / timeScale);
    if (grouped.length <= MAX_REMINDERS) return grouped;
  }
  return groupReminders(reminders, 240 / timeScale);
}

export function jobName(planId: string, revision: number, index: number): string {
  return `dr-${planId}-r${revision}-${index + 1}`;
}

/** A one-shot OpenClaw automation that fires a Dinner Rush reminder. */
export interface ReminderJob {
  name: string;
  schedule: { kind: "at"; at: string };
  sessionTarget: string;
  payload: { kind: "systemEvent"; text: string };
  deleteAfterRun: true;
}

export function jobArgs(spec: JobSpec, sessionTarget: string): ReminderJob {
  return {
    name: spec.name,
    schedule: { kind: "at", at: spec.reminder.at },
    sessionTarget,
    payload: { kind: "systemEvent", text: `${REMINDER_MARKER} ${spec.name}` },
    deleteAfterRun: true,
  };
}

export type GuardDecision = { kind: "allow" } | { kind: "block"; note: string };

/**
 * Decide whether an agent-made `automations` call may run. Dinner Rush
 * reminders are created and deleted only by dinner_plan / dinner_replan, which
 * save exactly the checked plan; the agent may not add, edit or delete them by
 * hand. Every other automation passes untouched.
 */
export function guardAutomationsCall(params: Record<string, unknown>, plan: PlanState | undefined): GuardDecision {
  const action = params.action;
  const job = typeof params.job === "object" && params.job !== null ? params.job : {};
  const name = "name" in job && typeof job.name === "string" ? job.name : "";
  const payload = "payload" in job && typeof job.payload === "object" && job.payload !== null ? job.payload : {};
  const text = "text" in payload && typeof payload.text === "string" ? payload.text : "";
  const names = Array.isArray(params.names) ? params.names : [];
  const touchesNew =
    name.startsWith("dr-") || text.includes(REMINDER_MARKER) || names.some((n) => typeof n === "string" && n.startsWith("dr-"));
  const ids = new Set([...(plan?.jobs ?? []), ...(plan?.retiredJobs ?? [])].map((j) => j.jobId).filter(Boolean));
  const touchesSaved = typeof params.id === "string" && ids.has(params.id);
  if ((action === "plan" || action === "add") && touchesNew) {
    return { kind: "block", note: "Dinner Rush guard: cooking reminders are created only by dinner_plan and dinner_replan, which save exactly the checked plan. Do not create them with automations." };
  }
  if (action !== "add" && action !== "plan" && action !== "list" && action !== "get" && touchesSaved) {
    return { kind: "block", note: `Dinner Rush guard: job ${params.id} is a reminder of plan ${plan?.planId}. Use dinner_replan to move or cancel cooking reminders.` };
  }
  return { kind: "allow" };
}

/** Find the job spec an incoming automations "add" refers to. */
export function findJob(plan: PlanState | undefined, name: unknown): JobSpec | undefined {
  if (!plan || typeof name !== "string") return undefined;
  return plan.jobs.find((j) => j.name === name);
}

export function reminderText(plan: PlanState, spec: JobSpec): string {
  const warp = plan.timeScale > 1 ? `, time-warp ${plan.timeScale}x` : "";
  return `Reminder ${spec.clock} — ${plan.input.title}\n${spec.reminder.text}\n(plan ${plan.planId} rev ${plan.revision}${warp})`;
}
