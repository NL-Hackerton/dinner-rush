import { type ReminderJob, jobArgs } from "./automations.ts";
import type { JobSpec, PlanState } from "./state.ts";

/** The part of OpenClaw's Gateway scheduler (automations) the plugin uses. */
export interface Scheduler {
  add: (input: ReminderJob & { description: string; enabled: boolean; wakeMode: string }) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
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
 * Bring OpenClaw automations in line with the checked plan: delete saved
 * reminders of older revisions, then save every reminder of this revision.
 * Job ids are written into the plan so the next replan can delete them.
 */
export async function syncReminders(scheduler: Scheduler, plan: PlanState, now = Date.now()): Promise<SyncResult> {
  const result: SyncResult = { added: 0, removed: 0, failed: [] };
  const stillRetired: JobSpec[] = [];
  for (const old of plan.retiredJobs) {
    if (!old.jobId) continue;
    try {
      await scheduler.remove(old.jobId);
      result.removed += 1;
    } catch (err) {
      // A reminder that already fired (deleteAfterRun) is gone; anything else is kept for the next sync.
      if (Date.parse(old.reminder.at) > now) {
        stillRetired.push(old);
        result.failed.push(`remove ${old.name}: ${(err as Error).message}`);
      }
    }
  }
  plan.retiredJobs = stillRetired;
  for (const spec of plan.jobs) {
    if (spec.jobId || Date.parse(spec.reminder.at) <= now) continue;
    try {
      const saved = await scheduler.add({
        ...jobArgs(spec, plan.sessionTarget),
        description: `Dinner Rush reminder ${spec.clock}: ${spec.reminder.text.split("\n")[0]}`,
        enabled: true,
        wakeMode: "now",
      });
      spec.jobId = jobIdOf(saved);
      result.added += 1;
    } catch (err) {
      result.failed.push(`add ${spec.name}: ${(err as Error).message}`);
    }
  }
  return result;
}
