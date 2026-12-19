import { Type, type Static } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { REMINDER_MARKER, findJob, guardAutomationsCall, reminderText } from "./src/plugin/automations.ts";
import type { Scheduler } from "./src/plugin/scheduler.ts";
import { readPlan } from "./src/plugin/state.ts";
import {
  type DinnerRushConfig,
  ToolInputError,
  toolCheck,
  toolPlan,
  toolRecipeAdd,
  toolRecipes,
  toolReplan,
} from "./src/plugin/tools.ts";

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
  event: Type.String(),
  dish: Type.Optional(Type.String()),
  minutes: Type.Optional(Type.Integer()),
  equipment: Type.Optional(Type.String()),
  count: Type.Optional(Type.Integer({ minimum: 1 })),
});

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** Run a tool body and turn input errors into corrective text the model can act on. */
async function run(fn: () => string | Promise<string>) {
  try {
    return text(await fn());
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
    const cfg: DinnerRushConfig = api.pluginConfig ?? {};
    // Workspace per agent, learned from tool calls; hooks run without a workspace in context.
    const workspaces = new Map<string, string>();
    const planFor = (agentId?: string) => {
      const agents = api.config.agents;
      const workspace =
        (agentId && workspaces.get(agentId)) || (agentId && agents?.entries?.[agentId]?.workspace) || agents?.defaults?.workspace;
      return workspace ? readPlan(workspace) : undefined;
    };
    const remember = (ctx: { agentId?: string; workspaceDir?: string }): string => {
      if (!ctx.workspaceDir) throw new Error("Dinner Rush needs an agent workspace.");
      if (ctx.agentId) workspaces.set(ctx.agentId, ctx.workspaceDir);
      return ctx.workspaceDir;
    };
    // OpenClaw's scheduler, handed to plugins when the Gateway starts.
    let scheduler: Scheduler | undefined;
    api.on("gateway_start", (_event, ctx) => {
      const cron = ctx.getCron?.();
      if (!cron) return;
      scheduler = {
        // The hook-facing type only spells out cron-expression schedules; the scheduler also accepts one-shot "at" jobs.
        add: (input) => cron.add(input as unknown as Parameters<typeof cron.add>[0]),
        remove: (id) => cron.remove(id),
      };
    });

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
      parameters: RecipeAddParams,
      async execute(_id: string, params: Static<typeof RecipeAddParams>) {
        return run(() => toolRecipeAdd(remember(ctx), params.name, params.steps).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_plan",
      label: "Dinner Rush plan",
      description:
        "Build a conflict-free backward cooking schedule so every dish is ready at serveAt, and save one OpenClaw automation per reminder. Kitchen values are remembered between plans.",
      parameters: PlanParams,
      async execute(_id: string, params: Static<typeof PlanParams>) {
        return run(async () => (await toolPlan(remember(ctx), params, cfg, scheduler)).text);
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_check",
      label: "Dinner Rush check",
      description: "Re-check the current plan against the kitchen rules. Rarely needed: dinner_plan and dinner_replan already check.",
      parameters: Type.Object({}),
      async execute() {
        return run(() => toolCheck(remember(ctx)));
      },
    }));

    api.registerTool((ctx) => ({
      name: "dinner_replan",
      label: "Dinner Rush replan",
      description:
        'Replan from now after something changed and move the saved reminders. event: "delay" (dish + minutes), "equipment_down" (equipment oven|burner + count), "serve_shift" (minutes, positive = later), "step_done" (dish).',
      parameters: ReplanParams,
      async execute(_id: string, params: Static<typeof ReplanParams>) {
        return run(async () => (await toolReplan(remember(ctx), params, scheduler)).text);
      },
    }));

    // Guard: the agent cannot create, edit or delete cooking reminders behind the planner's back.
    api.on(
      "before_tool_call",
      (event, ctx) => {
        if (cfg.guard === false) return undefined;
        const decision = guardAutomationsCall(event.params ?? {}, planFor(ctx.agentId));
        if (decision.kind === "allow") return undefined;
        api.logger.info(`dinner-rush guard blocked automations ${String(event.params?.action)}`);
        return { block: true, blockReason: decision.note };
      },
      { matcher: ["automations"], priority: 50 },
    );

    // When a reminder fires, answer with the planned text instead of a model turn.
    api.on(
      "before_agent_reply",
      (event, ctx) => {
        const body = event.cleanedBody ?? "";
        const at = body.indexOf(REMINDER_MARKER);
        if (at < 0) return undefined;
        const name = body.slice(at + REMINDER_MARKER.length).trim().split(/\s+/)[0];
        const plan = planFor(ctx.agentId);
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
