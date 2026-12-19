import { Type, type Static } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { REMINDER_MARKER, findJob, guardAutomationsCall, reminderText } from "./src/plugin/automations.ts";
import { RECIPE_ADD_DESCRIPTION } from "./src/plugin/recipes.ts";
import type { Scheduler } from "./src/plugin/scheduler.ts";
import { readPlan } from "./src/plugin/state.ts";
import { type DinnerRushConfig, ToolInputError, toolCheck, toolPlan, toolRecipeAdd, toolRecipes, toolReplan } from "./src/plugin/tools.ts";

const RecipeAddParams = Type.Object({
  name: Type.String({ description: "Dish name, e.g. Grandma's stuffing" }),
  steps: Type.Array(Type.String(), { description: "Ordered step lines" }),
});

const PlanParams = Type.Object({
  dishes: Type.Array(Type.String(), { description: 'Recipe ids or names, e.g. ["roast-turkey", "mashed-potatoes"]' }),
  serveAt: Type.String({ description: 'Serve time: "18:00", "6pm" or ISO date-time' }),
  title: Type.Optional(Type.String()),
  ovens: Type.Optional(Type.Integer({ minimum: 0 })),
  burners: Type.Optional(Type.Integer({ minimum: 0 })),
  cooks: Type.Optional(Type.Array(Type.String(), { description: "First names of the people cooking" })),
});

const ReplanParams = Type.Object({
  event: Type.Union([Type.Literal("delay"), Type.Literal("equipment_down"), Type.Literal("serve_shift"), Type.Literal("step_done")]),
  dish: Type.Optional(Type.String()),
  minutes: Type.Optional(Type.Integer({ description: "delay: minutes late (> 0); serve_shift: minutes, positive = later" })),
  equipment: Type.Optional(Type.Union([Type.Literal("oven"), Type.Literal("burner")])),
  count: Type.Optional(Type.Integer({ minimum: 1 })),
});

/** The Gateway scheduler as handed to plugin hooks (`ctx.getCron()`), reduced to what Dinner Rush calls. */
interface GatewayCron {
  add(input: object): Promise<unknown>;
  remove(id: string): Promise<{ removed?: boolean }>;
}

const DEFAULT_AGENT = "main";
const REMINDER_IN_BODY = new RegExp(`${REMINDER_MARKER.replace(/[[\]]/g, "\\$&")} (dr-[0-9a-f]{6}-r\\d+-\\d+)`, "g");

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** Run a tool body and turn input errors into corrective text the model can act on. */
async function run(fn: () => string | Promise<string>) {
  try {
    return text(await fn());
  } catch (err) {
    if (err instanceof ToolInputError || err instanceof SyntaxError) return text(`Input problem: ${err.message}`);
    throw err;
  }
}

export default definePluginEntry({
  id: "dinner-rush",
  name: "Dinner Rush",
  description: "Conflict-free backward cooking schedules with timed reminders and live replanning.",
  register(api) {
    const cfg: DinnerRushConfig = api.pluginConfig ?? {};
    const workspaceOf = (agentId?: string) => api.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId ?? DEFAULT_AGENT);
    const workspaceFor = (ctx: { agentId?: string; workspaceDir?: string }) => ctx.workspaceDir ?? workspaceOf(ctx.agentId);

    // OpenClaw's scheduler. The Gateway hands the current instance to plugins once automations are
    // reconciled (and again after a reload); gateway_start is the fallback for hosts that already have it.
    let scheduler: Scheduler | undefined;
    // The hook-facing type only spells out cron-expression schedules; the scheduler also accepts one-shot "at" jobs.
    const adopt = (cron: GatewayCron | undefined) => {
      scheduler = cron && { add: (input) => cron.add(input), remove: (id) => cron.remove(id) };
    };
    api.on("gateway_start", (_event, ctx) => adopt(ctx.getCron?.()));
    api.on("cron_reconciled", (event, ctx) => adopt(event.enabled ? ctx.getCron?.() : undefined));

    api.registerTool((ctx) => ({
      name: "dinner_recipes",
      label: "Dinner Rush recipes",
      description: "List the recipe ids Dinner Rush knows (bundled and user-added). Call before dinner_plan if unsure of an id.",
      parameters: Type.Object({}),
      async execute() {
        return run(() => toolRecipes(workspaceFor(ctx)));
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_recipe_add",
      label: "Dinner Rush add recipe",
      description: RECIPE_ADD_DESCRIPTION,
      parameters: RecipeAddParams,
      async execute(_id: string, params: Static<typeof RecipeAddParams>) {
        return run(() => toolRecipeAdd(workspaceFor(ctx), params.name, params.steps).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_plan",
      label: "Dinner Rush plan",
      description:
        "Build a conflict-free backward cooking schedule so every dish is ready at serveAt, and save one OpenClaw automation per reminder. Kitchen values are remembered between plans.",
      parameters: PlanParams,
      async execute(_id: string, params: Static<typeof PlanParams>) {
        return run(async () => (await toolPlan(workspaceFor(ctx), { agentId: ctx.agentId ?? DEFAULT_AGENT, sessionKey: ctx.sessionKey }, params, cfg, scheduler)).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_check",
      label: "Dinner Rush check",
      description: "Re-check the current plan against the kitchen rules. Rarely needed: dinner_plan and dinner_replan already check.",
      parameters: Type.Object({}),
      async execute() {
        return run(() => toolCheck(workspaceFor(ctx)));
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_replan",
      label: "Dinner Rush replan",
      description:
        'Replan from now after something changed and move the saved reminders. event: "delay" (dish + minutes), "equipment_down" (equipment oven|burner + count), "serve_shift" (minutes, positive = later), "step_done" (dish).',
      parameters: ReplanParams,
      async execute(_id: string, params: Static<typeof ReplanParams>) {
        return run(async () => (await toolReplan(workspaceFor(ctx), params, scheduler)).text);
      },
    }));

    // Guard: the agent cannot create, edit or delete cooking reminders behind the planner's back.
    api.on(
      "before_tool_call",
      (event, ctx) => {
        if (cfg.guard === false) return undefined;
        const decision = guardAutomationsCall(event.params ?? {}, readPlan(workspaceOf(ctx.agentId)));
        if (decision.kind === "allow") return undefined;
        api.logger.info(`dinner-rush guard blocked automations ${String(event.params?.action)}`);
        return { block: true, blockReason: decision.note };
      },
      { matcher: ["automations"], priority: 50 },
    );

    // When reminders fire, answer with the planned text instead of a model turn.
    api.on(
      "before_agent_reply",
      (event, ctx) => {
        const names = [...(event.cleanedBody ?? "").matchAll(REMINDER_IN_BODY)].map((m) => m[1]);
        if (names.length === 0) return undefined;
        const plan = readPlan(workspaceOf(ctx.agentId));
        const lines = names.map((name) => {
          const spec = findJob(plan, name);
          return plan && spec ? reminderText(plan, spec) : `Skipped an outdated Dinner Rush reminder (${name}); the plan has changed since it was set.`;
        });
        return { handled: true, reply: { text: lines.join("\n\n") } };
      },
      { eligibleTriggers: ["cron"] },
    );
  },
});
