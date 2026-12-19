import type { Reminder } from "../engine/types.ts";
import type { JobSpec, PlanState } from "./state.ts";

/** Marker placed in every reminder payload so the reply hook can recognise it. */
export const REMINDER_MARKER = "[dinner-rush]";

export const MAX_REMINDERS = 8;

/**
 * Merge reminders that fire close together into one message so a small model
 * registers few jobs and the cooks get fewer interruptions. Reminders within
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

export function jobArgs(spec: JobSpec, sessionTarget: string) {
  return {
    name: spec.name,
    schedule: { kind: "at", at: spec.reminder.at },
    sessionTarget,
    payload: { kind: "systemEvent", text: `${REMINDER_MARKER} ${spec.name}` },
    deleteAfterRun: true,
  };
}

/** Exact `automations` tool calls the agent must make, in order. */
export function automationCalls(plan: PlanState): Record<string, unknown>[] {
  const calls: Record<string, unknown>[] = [];
  for (const old of plan.retiredJobs) {
    if (old.jobId) calls.push({ action: "remove", id: old.jobId });
  }
  if (plan.jobs.length > 0) {
    calls.push({ action: "plan", names: plan.jobs.map((j) => j.name) });
    plan.jobs.forEach((j, i) => calls.push({ action: "add", position: i + 1, job: jobArgs(j, plan.sessionTarget) }));
  }
  return calls;
}

export function formatCalls(calls: Record<string, unknown>[]): string {
  return calls.map((c, i) => `${i + 1}. automations ${JSON.stringify(c)}`).join("\n");
}

/** Find the job spec an incoming automations "add" refers to. */
export function findJob(plan: PlanState | undefined, name: unknown): JobSpec | undefined {
  if (!plan || typeof name !== "string") return undefined;
  return plan.jobs.find((j) => j.name === name);
}

export function reminderText(plan: PlanState, spec: JobSpec): string {
  const when = new Date(spec.reminder.at);
  const sim = plan.timeScale > 1 ? " (time-warp demo)" : "";
  return `Dinner Rush reminder${sim} for "${plan.input.title}":\n${spec.reminder.text}\n(planned ${when.toISOString()}, plan ${plan.planId} rev ${plan.revision})`;
}
