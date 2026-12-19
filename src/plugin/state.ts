import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Dish, Kitchen, PlanInput, Reminder, Schedule } from "../engine/types.ts";

/** One saved reminder: an OpenClaw automation job that fires at `reminder.at`. */
export interface JobSpec {
  /** Automation job name, `dr-<planId>-r<revision>-<n>`. */
  name: string;
  reminder: Reminder;
  /** Kitchen clock ("HH:MM") the reminder stands for; differs from `reminder.at` in a time-warp demo. */
  clock: string;
  /** Automation job id, set once the scheduler saved the job. */
  jobId?: string;
}

export interface PlanState {
  planId: string;
  revision: number;
  createdAt: string;
  /** Agent that owns the plan and its reminder jobs. */
  agentId: string;
  input: PlanInput;
  schedule: Schedule;
  /** Demo time-warp factor (1 = real time). */
  timeScale: number;
  /** Real time of the first plan; with warpAnchorAt it pins the time-warp mapping across replans. */
  warpNow: string;
  /** Simulated instant that maps to warpNow + 1 minute. */
  warpAnchorAt: string;
  sha256: string;
  jobs: JobSpec[];
  /** Saved jobs of earlier revisions that still have to be deleted. */
  retiredJobs: JobSpec[];
  sessionTarget: string;
}

export interface KitchenProfile extends Kitchen {
  updatedAt: string;
}

const dirOf = (workspaceDir: string) => join(workspaceDir, "dinner-rush");

/** State directory for writing; created on demand. Reads never create it. */
function writableDir(workspaceDir: string): string {
  const dir = dirOf(workspaceDir);
  mkdirSync(join(dir, "recipes"), { recursive: true });
  return dir;
}

function readJson<T>(file: string): T | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
}

export function hashSchedule(schedule: Schedule): string {
  return createHash("sha256").update(JSON.stringify(schedule)).digest("hex");
}

export function readPlan(workspaceDir: string): PlanState | undefined {
  return readJson<PlanState>(join(dirOf(workspaceDir), "plan.json"));
}

export function writePlan(workspaceDir: string, plan: PlanState): void {
  writeFileSync(join(writableDir(workspaceDir), "plan.json"), JSON.stringify(plan, null, 2));
}

export function writeArtifact(workspaceDir: string, name: string, content: string): string {
  const file = join(writableDir(workspaceDir), name);
  writeFileSync(file, content);
  return file;
}

export function readKitchen(workspaceDir: string): KitchenProfile | undefined {
  return readJson<KitchenProfile>(join(dirOf(workspaceDir), "kitchen.json"));
}

export function writeKitchen(workspaceDir: string, kitchen: Kitchen): void {
  const profile: KitchenProfile = { ovens: kitchen.ovens, burners: kitchen.burners, cooks: kitchen.cooks, updatedAt: new Date().toISOString() };
  writeFileSync(join(writableDir(workspaceDir), "kitchen.json"), JSON.stringify(profile, null, 2));
}

export function readUserRecipes(workspaceDir: string): Dish[] {
  const dir = join(dirOf(workspaceDir), "recipes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Dish);
}

export function writeUserRecipe(workspaceDir: string, dish: Dish): void {
  writeFileSync(join(writableDir(workspaceDir), "recipes", `${dish.id}.json`), JSON.stringify(dish, null, 2));
}

/** Serialize plan changes per workspace so two concurrent replans cannot both write revision N+1. */
const queues = new Map<string, Promise<unknown>>();
export function withPlanLock<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(workspaceDir) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  queues.set(workspaceDir, run.catch(() => undefined));
  return run;
}
