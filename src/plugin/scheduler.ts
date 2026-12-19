import { type ReminderJob, jobArgs } from "./automations.ts";
import type { JobSpec, PlanState } from "./state.ts";

/** The part of OpenClaw's Gateway scheduler (automations) the plugin uses. */
export interface Scheduler {
  add: (input: ReminderJob) => Promise<unknown>;
  remove: (id: string) => Promise<{ removed?: boolean }>;
}

export interface SyncResult {
  added: number;
  removed: number;
  failed: string[];
}

function jobIdOf(result: unknown): string | undefined {
  if (typeof result === "object" && result !== null) {
    if ("id" in result && typeof result.id === "string") return result.id;
    if ("job" in result) return jobIdOf(result.job);
  }
  return undefined;
}

/**
 * Bring OpenClaw automations in line with the checked plan. New reminders are
 * saved first; reminders of older revisions are deleted only after every new
 * one is saved, so a failure never leaves the cooks without reminders. Job ids
 * are written into the plan so the next replan can delete them, and reminders
 * that failed are retried by the next sync.
 */
export async function syncReminders(scheduler: Scheduler, plan: PlanState, now: number): Promise<SyncResult> {
  const result: SyncResult = { added: 0, removed: 0, failed: [] };
  for (const spec of plan.jobs) {
    if (spec.jobId || Date.parse(spec.reminder.at) <= now) continue;
    try {
      spec.jobId = jobIdOf(await scheduler.add(jobArgs(spec, plan)));
      result.added += 1;
    } catch (err) {
      result.failed.push(`add ${spec.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (result.failed.length > 0) return result;
  const keep: JobSpec[] = [];
  for (const old of plan.retiredJobs) {
    if (!old.jobId) continue;
    try {
      const res = await scheduler.remove(old.jobId);
      // A reminder that already fired deleted itself (deleteAfterRun) and reports removed: false.
      if (res.removed !== false) result.removed += 1;
    } catch (err) {
      keep.push(old);
      result.failed.push(`remove ${old.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  plan.retiredJobs = keep;
  return result;
}
