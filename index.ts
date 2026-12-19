import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { REMINDER_MARKER, automationCalls, findJob, jobArgs, reminderText } from "./src/plugin/automations.ts";
import { readPlan, writePlan } from "./src/plugin/state.ts";
import {
  type DinnerRushConfig,
  ToolInputError,
  toolCheck,
  toolPlan,
  toolRecipeAdd,
  toolRecipes,
  toolReplan,
} from "./src/plugin/tools.ts";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** Run a tool body and turn input errors into corrective text the model can act on. */
function run(fn: () => string) {
  try {
    return text(fn());
  } catch (err) {
    if (err instanceof ToolInputError || err instanceof SyntaxError) return text(`Input problem: ${err.message}`);
    if (err instanceof Error && /^Step \d+/.test(err.message)) return text(`Input problem: ${err.message}`);
    throw err;
  }
}

export default definePluginEntry({
  id: "dinner-rush",
  name: "Dinner Rush",
  description: "Conflict-free backward cooking schedules with timed reminders and live replanning.",
  register(api) {
    const cfg = (api.pluginConfig ?? {}) as DinnerRushConfig;
    // Workspace per agent, learned from tool calls; hooks run without a workspace in context.
    const workspaces = new Map<string, string>();
    const workspaceFor = (agentId?: string): string | undefined => {
      if (agentId && workspaces.has(agentId)) return workspaces.get(agentId);
      const agents = (api.config as { agents?: { entries?: Record<string, { workspace?: string }>; defaults?: { workspace?: string } } })
        ?.agents;
      return (agentId && agents?.entries?.[agentId]?.workspace) || agents?.defaults?.workspace;
    };
    const remember = (ctx: { agentId?: string; workspaceDir?: string }): string => {
      if (!ctx.workspaceDir) throw new Error("Dinner Rush needs an agent workspace.");
      if (ctx.agentId) workspaces.set(ctx.agentId, ctx.workspaceDir);
      return ctx.workspaceDir;
    };

    api.registerTool((ctx) => ({
      name: "dinner_recipes",
      label: "Dinner Rush recipes",
      description: "List the recipe ids Dinner Rush knows (bundled and user-added). Call before dinner_plan if unsure of an id.",
      parameters: Type.Object({}),
      async execute() {
        return run(() => toolRecipes(remember(ctx)));
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_recipe_add",
      label: "Dinner Rush add recipe",
      description:
        'Save a recipe the user pasted. One string per step: "label; duration; equipment[ temp]; hands-on|hands-off; rest N; hold N". Example step: "Roast the turkey; 3h; oven 165C; hands-off; rest 30". Show the parsed steps to the user to confirm.',
      parameters: Type.Object({
        name: Type.String({ description: "Dish name, e.g. Grandma's stuffing" }),
        steps: Type.Array(Type.String(), { description: "Ordered step lines" }),
      }),
      async execute(_id, params) {
        return run(() => toolRecipeAdd(remember(ctx), params.name, params.steps).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_plan",
      label: "Dinner Rush plan",
      description:
        "Build a conflict-free backward cooking schedule so every dish is ready at serveAt, then return the exact automations calls that register the reminders. Kitchen values are remembered between plans.",
      parameters: Type.Object({
        dishes: Type.Array(Type.String(), { description: "Recipe ids or names, e.g. [\"roast-turkey\", \"mashed-potatoes\"]" }),
        serveAt: Type.String({ description: 'Serve time: "18:00", "6pm" or ISO date-time' }),
        title: Type.Optional(Type.String()),
        ovens: Type.Optional(Type.Integer({ minimum: 0 })),
        burners: Type.Optional(Type.Integer({ minimum: 0 })),
        cooks: Type.Optional(Type.Array(Type.String(), { description: "First names of the people cooking" })),
      }),
      async execute(_id, params) {
        return run(() => toolPlan(remember(ctx), params, cfg).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_check",
      label: "Dinner Rush check",
      description: "Check a schedule (JSON) against the kitchen rules of the current plan; without arguments re-checks the current plan.",
      parameters: Type.Object({ schedule: Type.Optional(Type.String({ description: "Schedule JSON" })) }),
      async execute(_id, params) {
        return run(() => toolCheck(remember(ctx), params.schedule));
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_replan",
      label: "Dinner Rush replan",
      description:
        'Replan from now after something changed, then return the automations calls that remove outdated reminders and add new ones. event: "delay" (dish + minutes), "equipment_down" (equipment oven|burner + count), "serve_shift" (minutes, positive = later), "step_done" (dish).',
      parameters: Type.Object({
        event: Type.String(),
        dish: Type.Optional(Type.String()),
        minutes: Type.Optional(Type.Integer()),
        equipment: Type.Optional(Type.String()),
        count: Type.Optional(Type.Integer({ minimum: 1 })),
      }),
      async execute(_id, params) {
        return run(() => toolReplan(remember(ctx), params).text);
      },
    }));

    // Guard: only reminders that belong to the current checked plan may be scheduled.
    api.on(
      "before_tool_call",
      (event, ctx) => {
        if (cfg.guard === false) return undefined;
        const params = (event.params ?? {}) as { action?: string; job?: Record<string, unknown> };
        if (params.action !== "add" || !params.job) return undefined;
        const job = params.job as { name?: unknown; payload?: { text?: unknown } };
        const payloadText = typeof job.payload?.text === "string" ? job.payload.text : "";
        const isOurs = (typeof job.name === "string" && job.name.startsWith("dr-")) || payloadText.includes(REMINDER_MARKER);
        if (!isOurs) return undefined;
        const workspace = workspaceFor(ctx.agentId);
        const plan = workspace ? readPlan(workspace) : undefined;
        const spec = findJob(plan, job.name);
        if (!plan || !spec) {
          const expected = plan ? automationCalls(plan).filter((c) => c.action === "add").map((c) => JSON.stringify(c)) : [];
          return {
            block: true,
            blockReason: `Dinner Rush guard: "${String(job.name)}" is not a reminder of the current checked plan${
              plan ? ` (${plan.planId} rev ${plan.revision})` : ""
            }. ${expected.length ? `Use exactly:\n${expected.join("\n")}` : "Call dinner_plan first."}`,
          };
        }
        const want = jobArgs(spec, plan.sessionTarget);
        const got = params.job as { schedule?: { at?: unknown }; sessionTarget?: unknown };
        const atMatches = typeof got.schedule?.at === "string" && Date.parse(got.schedule.at) === Date.parse(want.schedule.at);
        if (!atMatches || payloadText !== want.payload.text || got.sessionTarget !== want.sessionTarget) {
          return {
            block: true,
            blockReason: `Dinner Rush guard: reminder "${spec.name}" does not match the checked plan (expected at ${want.schedule.at}). Retry with exactly: ${JSON.stringify({ action: "add", job: want })}`,
          };
        }
        return undefined;
      },
      { matcher: ["automations"], priority: 50 },
    );

    // Record saved job ids so a later replan can remove outdated reminders.
    api.on(
      "after_tool_call",
      (event, ctx) => {
        const params = (event.params ?? {}) as { action?: string; job?: { name?: string } };
        if (params.action !== "add" || !params.job?.name?.startsWith("dr-") || event.error) return;
        const workspace = workspaceFor(ctx.agentId);
        const plan = workspace ? readPlan(workspace) : undefined;
        const spec = findJob(plan, params.job.name);
        if (!plan || !spec || !workspace) return;
        const raw = JSON.stringify(event.result ?? "");
        const id = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
        if (id) {
          spec.jobId = id;
          writePlan(workspace, plan);
        }
      },
      { matcher: ["automations"] },
    );

    // When a reminder fires, answer with the planned text instead of a model turn.
    api.on(
      "before_agent_reply",
      (event, ctx) => {
        const body = String((event as { cleanedBody?: string }).cleanedBody ?? "");
        const at = body.indexOf(REMINDER_MARKER);
        if (at < 0) return undefined;
        const name = body.slice(at + REMINDER_MARKER.length).trim().split(/\s+/)[0];
        const workspace = workspaceFor(ctx.agentId);
        const plan = workspace ? readPlan(workspace) : undefined;
        const spec = findJob(plan, name);
        if (!plan || !spec) {
          return { handled: true, reply: { text: `Skipped an outdated Dinner Rush reminder (${name}); the plan has changed since it was set.` } };
        }
        return { handled: true, reply: { text: reminderText(plan, spec) } };
      },
      { eligibleTriggers: ["cron"] },
    );
  },
});
