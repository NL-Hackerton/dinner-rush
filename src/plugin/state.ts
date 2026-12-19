import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Dish, Kitchen, PlanInput, Reminder, Schedule } from "../engine/types.ts";

/** A reminder as registered with OpenClaw automations (one job per reminder). */
export interface JobSpec {
  /** Automation job name, `dr-<planShort>-<n>`. */
  name: string;
  reminder: Reminder;
  /** Automation job id, captured by the after_tool_call hook once saved. */
  jobId?: string;
}

export interface PlanState {
  planId: string;
  revision: number;
  createdAt: string;
  input: PlanInput;
  schedule: Schedule;
  /** Real-time anchor used for time-warped demo reminders. */
  anchor: string;
  timeScale: number;
  sha256: string;
  jobs: JobSpec[];
  /** Jobs from previous revisions that must be removed. */
  retiredJobs: JobSpec[];
  sessionTarget: string;
}

export interface KitchenProfile extends Kitchen {
  updatedAt: string;
  notes?: string;
}

/** Wall-clock "HH:MM" in the serve time's own UTC offset, for a simulated offset in minutes. */
export function localClock(serveAt: string, simOffset: number): string {
  const m = serveAt.match(/([+-])(\d{2}):(\d{2})$/);
  const offset = m ? (m[1] === "-" ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 0;
  return new Date(Date.parse(serveAt) + (simOffset + offset) * 60000).toISOString().slice(11, 16);
}

export function stateDir(workspaceDir: string): string {
  const dir = join(workspaceDir, "dinner-rush");
  mkdirSync(join(dir, "recipes"), { recursive: true });
  return dir;
}

export function hashSchedule(schedule: Schedule): string {
  return createHash("sha256").update(JSON.stringify(schedule)).digest("hex");
}

export function readPlan(workspaceDir: string): PlanState | undefined {
  const file = join(stateDir(workspaceDir), "plan.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as PlanState;
}

export function writePlan(workspaceDir: string, plan: PlanState): void {
  writeFileSync(join(stateDir(workspaceDir), "plan.json"), JSON.stringify(plan, null, 2));
}

export function writeArtifact(workspaceDir: string, name: string, content: string): string {
  const file = join(stateDir(workspaceDir), name);
  writeFileSync(file, content);
  return file;
}

export function readKitchen(workspaceDir: string): KitchenProfile | undefined {
  const file = join(stateDir(workspaceDir), "kitchen.json");
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as KitchenProfile;
}

export function writeKitchen(workspaceDir: string, kitchen: Kitchen): void {
  const profile: KitchenProfile = { ...kitchen, updatedAt: new Date().toISOString() };
  writeFileSync(join(stateDir(workspaceDir), "kitchen.json"), JSON.stringify(profile, null, 2));
}

export function readUserRecipes(workspaceDir: string): Dish[] {
  const dir = join(stateDir(workspaceDir), "recipes");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Dish);
}

export function writeUserRecipe(workspaceDir: string, dish: Dish): void {
  writeFileSync(join(stateDir(workspaceDir), "recipes", `${dish.id}.json`), JSON.stringify(dish, null, 2));
}
