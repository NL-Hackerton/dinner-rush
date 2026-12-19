import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { check } from "../src/engine/index.ts";
import { guardAutomationsCall, reminderText } from "../src/plugin/automations.ts";
import { allRecipes, findRecipe, parseStepLine, parseSteps, recipeId } from "../src/plugin/recipes.ts";
import type { Scheduler } from "../src/plugin/scheduler.ts";
import { readPlan, writePlan } from "../src/plugin/state.ts";
import { resolveServeAt, toolPlan, toolRecipeAdd, toolReplan } from "../src/plugin/tools.ts";

const workspaces: string[] = [];
const workspace = () => {
  const dir = mkdtempSync(join(tmpdir(), "dinner-rush-"));
  workspaces.push(dir);
  return dir;
};
after(() => workspaces.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** In-memory stand-in for OpenClaw's scheduler. */
function fakeScheduler() {
  const jobs = new Map<string, { name: string; at: string; text: string }>();
  let next = 0;
  const scheduler: Scheduler = {
    async add(input) {
      const id = `00000000-0000-0000-0000-${String(++next).padStart(12, "0")}`;
      jobs.set(id, { name: input.name, at: input.schedule.at, text: "text" in input.payload ? input.payload.text : input.payload.message });
      return { id };
    },
    async remove(id) {
      if (!jobs.delete(id)) throw new Error(`unknown job ${id}`);
      return { removed: true };
    },
  };
  return { scheduler, jobs };
}

const NOW = new Date("2026-12-24T09:00:00+09:00");
const MENU = {
  dishes: ["roast-turkey", "herb stuffing", "mashed potatoes", "green beans", "gravy", "pumpkin pie"],
  serveAt: "18:00",
  ovens: 1,
  burners: 4,
  cooks: ["Alex", "Sam"],
};

describe("parseStepLine", () => {
  it("reads hours, oven temperature, rest and hold", () => {
    const step = parseStepLine("Roast the turkey; 3h 30m; oven 165C; hands-off; rest 30; hold 20", 0);
    assert.deepEqual(step, {
      id: "s1",
      label: "Roast the turkey",
      minutes: 210,
      equipment: "oven",
      handsOn: false,
      ovenTempC: 165,
      minGapAfterMinutes: 30,
      maxHoldMinutes: 20,
    });
  });

  it("converts Fahrenheit and infers burner work as hands-on", () => {
    assert.equal(parseStepLine("Bake; 45 min; oven 350F", 0).ovenTempC, 175);
    const boil = parseStepLine("Boil the potatoes; 25 min; pot", 1);
    assert.equal(boil.equipment, "burner");
    assert.equal(boil.handsOn, true);
  });

  it("rejects a line without a duration with an example", () => {
    assert.throws(() => parseStepLine("Rest the dough; overnight", 2), /Step 3 .*no duration/);
  });
});

describe("resolveServeAt", () => {
  it("reads a clock time in the configured zone, rolling to tomorrow when past", () => {
    assert.equal(resolveServeAt("18:00", "Asia/Seoul", NOW), "2026-12-24T18:00:00+09:00");
    assert.equal(resolveServeAt("6pm", "Asia/Seoul", NOW), "2026-12-24T18:00:00+09:00");
    assert.equal(resolveServeAt("08:30", "Asia/Seoul", NOW), "2026-12-25T08:30:00+09:00");
  });
});

describe("dinner_plan", () => {
  it("saves a checked plan and one automation per distinct step start", async () => {
    const ws = workspace();
    const { scheduler, jobs } = fakeScheduler();
    const out = await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, scheduler, NOW);
    const plan = readPlan(ws)!;
    assert.equal(check(plan.input, plan.schedule).length, 0);
    const starts = new Set(plan.schedule.steps.map((st) => st.start));
    assert.equal(jobs.size, starts.size + (starts.has(0) ? 0 : 1), "one job per start time plus serving");
    assert.ok(plan.jobs.every((j) => j.jobId && jobs.has(j.jobId)));
    assert.match(out.text, new RegExp(`Reminders: ${jobs.size} saved`));
    // Real time: nothing may start before "now".
    assert.ok(plan.jobs.every((j) => Date.parse(j.reminder.at) > NOW.getTime()));
  });

  it("time-warp maps the whole kitchen day onto the next few real minutes", async () => {
    const ws = workspace();
    const { scheduler } = fakeScheduler();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul", timeScale: 60, warpLeadSeconds: 120 }, scheduler, NOW);
    const plan = readPlan(ws)!;
    const first = Date.parse(plan.jobs[0].reminder.at) - NOW.getTime();
    const last = Date.parse(plan.jobs.at(-1)!.reminder.at) - NOW.getTime();
    assert.equal(first, 120_000);
    assert.ok(last < 10 * 60_000, `last reminder ${last} ms after planning`);
  });

  it("asks for the kitchen instead of guessing", async () => {
    const out = await toolPlan(workspace(), { agentId: "main" }, { dishes: ["roast-turkey"], serveAt: "18:00" }, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    assert.match(out.text, /How many ovens/);
    assert.equal(out.state, undefined);
  });

  it("points unknown dishes to dinner_recipe_add", async () => {
    const out = await toolPlan(workspace(), { agentId: "main" }, { ...MENU, dishes: ["beef wellington"] }, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    assert.match(out.text, /Unknown dishes: beef wellington/);
  });

  it("plans a pasted recipe once it is saved", async () => {
    const ws = workspace();
    toolRecipeAdd(ws, "Beef Wellington", ["Sear the beef; 10 min; pan", "Wrap in pastry; 20 min; counter", "Bake; 40 min; oven 200C; rest 10"]);
    const out = await toolPlan(ws, { agentId: "main" }, { ...MENU, dishes: ["beef wellington", "green beans"] }, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    assert.ok(out.state);
    assert.ok(out.state.schedule.steps.some((s) => s.dishId === "beef-wellington"));
  });
});

describe("dinner_replan", () => {
  it("moves reminders: removes the outdated jobs and saves the new ones", async () => {
    const ws = workspace();
    const { scheduler, jobs } = fakeScheduler();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul", timeScale: 60 }, scheduler, NOW);
    const later = new Date(NOW.getTime() + 150_000);
    // Reminders that already fired delete themselves (deleteAfterRun); the rest must be removed by the replan.
    const before = new Set([...jobs].filter(([, j]) => Date.parse(j.at) > later.getTime()).map(([id]) => id));
    const out = await toolReplan(ws, { event: "delay", dish: "turkey", minutes: 30 }, scheduler, later);
    const plan = readPlan(ws)!;
    assert.equal(plan.revision, 2);
    assert.equal(check(plan.input, plan.schedule).length, 0);
    assert.ok([...jobs.keys()].every((id) => !before.has(id)), "old reminders are gone");
    assert.ok(plan.jobs.every((j) => j.jobId && jobs.has(j.jobId)));
    assert.equal(plan.retiredJobs.length, 0);
    assert.match(out.text, /outdated removed/);
  });

  it("rejects a dish that is not in the plan", async () => {
    const ws = workspace();
    const { scheduler } = fakeScheduler();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, scheduler, NOW);
    const out = await toolReplan(ws, { event: "delay", dish: "lasagna", minutes: 10 }, scheduler, NOW);
    assert.match(out.text, /not in this plan/);
  });
});

describe("guard", () => {
  it("blocks agent-made Dinner Rush reminders and edits of saved ones", async () => {
    const ws = workspace();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    const plan = readPlan(ws)!;
    const job = { name: "dr-abc123-r1-1", schedule: { kind: "at", at: "2026-12-24T12:00:00Z" }, sessionTarget: "main", payload: { kind: "systemEvent", text: "x" } };
    assert.equal(guardAutomationsCall({ action: "add", job }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "plan", names: ["dr-abc123-r1-1"] }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "remove", id: plan.jobs[0].jobId }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "list" }, plan).kind, "allow");
    assert.equal(guardAutomationsCall({ action: "add", job: { ...job, name: "Water the plants" } }, plan).kind, "allow");
  });
});

describe("reminder text", () => {
  it("names the kitchen time, the step and the cook", async () => {
    const ws = workspace();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    const plan = readPlan(ws)!;
    const text = reminderText(plan, plan.jobs[0]);
    assert.match(text, /^Reminder \d\d:\d\d — /);
    assert.ok(text.includes(plan.jobs[0].reminder.text.split("\n")[0]));
    const saved = JSON.parse(readFileSync(join(ws, "dinner-rush", "plan.json"), "utf8"));
    assert.equal(saved.planId, plan.planId);
  });
});

describe("review regressions", () => {
  it("reads rest and hold clauses with units without adding them to the duration", () => {
    const step = parseStepLine("Roast it; 3h; oven 165C; hands-off; rest 30 min; hold 20 min", 0);
    assert.equal(step.minutes, 180);
    assert.equal(step.minGapAfterMinutes, 30);
    assert.equal(step.maxHoldMinutes, 20);
  });

  it("folds stand-alone rest lines into the previous step", () => {
    const steps = parseSteps(["Roast at 160C; 2h; oven 160C", "Rest 15 minutes", "Carve; 10 min; counter"]);
    assert.equal(steps.length, 2);
    assert.equal(steps[0].minGapAfterMinutes, 15);
    assert.equal(steps[1].id, "s2");
  });

  it("gives non-Latin dish names a stable id", () => {
    assert.match(recipeId("잡채"), /^recipe-[0-9a-f]{8}$/);
    assert.equal(recipeId("잡채"), recipeId(" 잡채 "));
  });

  it("matches 'turkey' to the roast, not to the turkey gravy", () => {
    const recipes = allRecipes(workspace());
    assert.equal(findRecipe(recipes, "turkey")?.id, "roast-turkey");
    assert.equal(findRecipe(recipes, "gravy")?.id, "turkey-gravy");
    assert.throws(() => findRecipe(recipes, "potatoes"), /could mean/);
  });

  it("reads ISO times without an offset in the configured zone and rejects bad clocks", () => {
    assert.equal(resolveServeAt("2026-12-24T18:00", "Asia/Seoul", NOW), "2026-12-24T18:00:00+09:00");
    assert.equal(resolveServeAt("2026-12-24T18:00:00Z", "Asia/Seoul", NOW), "2026-12-25T03:00:00+09:00");
    assert.throws(() => resolveServeAt("25:00", "Asia/Seoul", NOW), /not a valid clock time/);
    assert.throws(() => resolveServeAt("13pm", "Asia/Seoul", NOW), /not a valid clock time/);
  });

  it("uses the serve day's offset across a daylight-saving change", () => {
    // 2026-03-08 02:00 EST -> EDT. Planned at 00:30 EST for 18:00 the same day.
    const beforeSwitch = new Date("2026-03-08T05:30:00Z");
    assert.equal(resolveServeAt("18:00", "America/New_York", beforeSwitch), "2026-03-08T18:00:00-04:00");
  });

  it("asks for burners instead of reporting an impossible plan", async () => {
    const out = await toolPlan(workspace(), { agentId: "main" }, { dishes: ["roast-turkey", "mashed-potatoes"], serveAt: "18:00", ovens: 1, cooks: ["Alex"] }, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    assert.match(out.text, /How many burners/);
  });

  it("reports a finished dish instead of crashing on a second step_done", async () => {
    const ws = workspace();
    const { scheduler } = fakeScheduler();
    await toolPlan(ws, { agentId: "main" }, { ...MENU, dishes: ["green beans", "roast-turkey"] }, { timeZone: "Asia/Seoul" }, scheduler, NOW);
    const plan = readPlan(ws)!;
    plan.schedule.steps = plan.schedule.steps.filter((s) => s.dishId !== "green-beans");
    plan.input.dishes = plan.input.dishes.map((d) => (d.id === "green-beans" ? { ...d, steps: [] } : d));
    writePlan(ws, plan);
    const out = await toolReplan(ws, { event: "step_done", dish: "green beans" }, scheduler, NOW);
    assert.match(out.text, /already done/);
  });

  it("keeps each merged reminder line tied to steps that start at that exact time", async () => {
    const ws = workspace();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    const plan = readPlan(ws)!;
    for (const job of plan.jobs) {
      for (const id of job.reminder.id.split("+").filter((x) => x !== "serve")) {
        const [dishId, stepId] = id.split(":");
        const step = plan.schedule.steps.find((s) => s.dishId === dishId && s.stepId === stepId)!;
        assert.equal(Date.parse(plan.schedule.serveAt) + step.start * 60000, Date.parse(job.reminder.at));
      }
    }
  });

  it("guards jobId-style and flat automations calls", async () => {
    const ws = workspace();
    await toolPlan(ws, { agentId: "main" }, MENU, { timeZone: "Asia/Seoul" }, fakeScheduler().scheduler, NOW);
    const plan = readPlan(ws)!;
    const saved = plan.jobs[0].jobId!;
    assert.equal(guardAutomationsCall({ action: "remove", jobId: saved }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "update", jobId: saved, patch: { enabled: false } }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "runs", jobId: saved }, plan).kind, "allow");
    assert.equal(guardAutomationsCall({ action: "add", name: plan.jobs[0].name, payload: { kind: "systemEvent", text: "x" } }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "add", job: { name: "Check", payload: { kind: "agentTurn", message: "[dinner-rush] dr-abcdef-r1-1" } } }, plan).kind, "block");
    assert.equal(guardAutomationsCall({ action: "add", job: { name: "dr-appointment" } }, plan, NOW.getTime()).kind, "allow");
    // A hand-made reminder about a dish of the active plan would duplicate the saved ones.
    assert.equal(guardAutomationsCall({ action: "plan", names: ["Dinner Reminder - Roast Turkey"] }, plan, NOW.getTime()).kind, "block");
    assert.equal(guardAutomationsCall({ action: "add", job: { name: "Call grandma" } }, plan, NOW.getTime()).kind, "allow");
    // A distinctive word of the dish name is enough; cooking words alone are not.
    assert.equal(guardAutomationsCall({ action: "add", job: { name: "Baste", payload: { kind: "agentTurn", message: "Baste the turkey" } } }, plan, NOW.getTime()).kind, "block");
    assert.equal(guardAutomationsCall({ action: "add", job: { name: "Roast marshmallows for the kids" } }, plan, NOW.getTime()).kind, "allow");
  });
});

describe("reminder routing", () => {
  it("posts reminders back to the conversation that made the plan", async () => {
    const ws = workspace();
    const { scheduler } = fakeScheduler();
    const added: unknown[] = [];
    const spy: Scheduler = { add: async (input) => (added.push(input), scheduler.add(input)), remove: scheduler.remove };
    await toolPlan(ws, { agentId: "main", sessionKey: "agent:main:tui-1" }, MENU, { timeZone: "Asia/Seoul" }, spy, NOW);
    const job = added[0] as { sessionTarget: string; payload: { kind: string; message?: string } };
    assert.equal(job.sessionTarget, "session:agent:main:tui-1");
    assert.equal(job.payload.kind, "agentTurn");
    assert.match(job.payload.message!, /^\[dinner-rush\] dr-[0-9a-f]{6}-r1-1$/);
  });
});
