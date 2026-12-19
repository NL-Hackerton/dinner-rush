---
name: dinner-rush
description: Plan a multi-dish meal so everything is ready at once, schedule cooking reminders, and replan when something runs late.
---

# Dinner Rush

Use this skill when the user wants to cook several dishes for one meal (holiday dinner, guests, meal prep) and have everything ready at the same time, or reports that something in the current cooking plan changed.

Scheduling and reminders are handled by the Dinner Rush tools. Never invent cooking times, a timeline, or reminders yourself; always use the tool output.

## 1. Collect the meal

You need: the dishes, the serve time, and the kitchen (ovens, burners, names of the cooks).

- Call `dinner_recipes` to see known recipe ids. Map each dish the user names to an id.
- If a dish is not known and the user pasted a recipe, call `dinner_recipe_add` with the dish name and one step line per step, for example `"Roast the turkey; 3h 30m; oven 175C; hands-off; rest 30"`. Show the parsed steps and ask the user to confirm before planning.
- The kitchen is remembered from the last plan. Only ask for ovens, burners or cooks if `dinner_plan` asks for them.

## 2. Plan

Call `dinner_plan` with `dishes` (ids), `serveAt` (for example `"18:00"`), and the kitchen values if known.

- If the tool says the meal is not possible in time, tell the user the reason and the earliest workable serve time, and ask what to do.
- Otherwise show the user the start time, the Gantt chart and each cook's run sheet, and say how many reminders were saved. `dinner_plan` saves the reminders itself as OpenClaw automations; do not create reminders with the `automations` tool.

## 3. Replan when something changes

When the user reports a change, call `dinner_replan`:

| User says | Arguments |
|---|---|
| "The turkey is running 30 minutes late" | `event: "delay", dish: "turkey", minutes: 30` |
| "One oven just died" | `event: "equipment_down", equipment: "oven", count: 1` |
| "Guests will be 20 minutes late" | `event: "serve_shift", minutes: 20` |
| "Potatoes are done" | `event: "step_done", dish: "potatoes"` |

`dinner_replan` moves the saved reminders. Tell the user what moved and whether the serve time changed.

## Rules

- Times, temperatures, assignments and reminders come only from the tools.
- Keep replies short: the cooks are busy. After `dinner_plan` or `dinner_replan`, show the tool's summary and chart as returned and add at most two sentences; do not rewrite the steps in your own words.
- Reminders belong to the plan. If the user wants a reminder changed or added for a planned dish, change the plan with `dinner_replan` instead of using the `automations` tool.
