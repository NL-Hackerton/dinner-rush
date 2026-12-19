---
name: dinner-rush
description: Plan a multi-dish meal so everything is ready at once, schedule cooking reminders, and replan when something runs late.
---

# Dinner Rush

Use this skill when the user wants to cook several dishes for one meal (holiday dinner, guests, meal prep) and have everything ready at the same time, or reports that something in the current cooking plan changed.

The scheduling is done by the `dinner_plan` and `dinner_replan` tools. Never invent cooking times or a timeline yourself; always use the tool output.

## 1. Collect the meal

You need: the dishes, the serve time, and the kitchen (ovens, burners, names of the cooks).

- Call `dinner_recipes` to see known recipe ids. Map each dish the user names to an id.
- If a dish is not known and the user pasted a recipe, call `dinner_recipe_add` with the dish name and one step line per step, for example `"Roast the turkey; 3h; oven 165C; hands-off; rest 30"`. Show the parsed steps and ask the user to confirm before planning.
- The kitchen is remembered from the last plan. Only ask for ovens, burners or cooks if `dinner_plan` asks for them.
- Save the kitchen and any household preferences (for example "Sam does not handle the oven") to memory so the next meal starts with fewer questions.

## 2. Plan

Call `dinner_plan` with `dishes` (ids), `serveAt` (for example `"18:00"`), and the kitchen values if known.

- If the tool says the meal is not possible in time, tell the user the reason and the earliest workable serve time, and ask what to do.
- Otherwise show the user: the start time, the Gantt chart, and each cook's run sheet, exactly as returned.

## 3. Register the reminders

The `dinner_plan` result ends with a numbered list of `automations` calls. Make every call in order, copying the JSON arguments exactly. Do not change times, names or text.

If a call is blocked by the Dinner Rush guard, the block message contains the exact arguments to use. Retry once with those arguments.

Then tell the user how many reminders are scheduled and when the first one fires.

## 4. Replan when something changes

When the user reports a change, call `dinner_replan`:

| User says | Arguments |
|---|---|
| "The turkey is running 30 minutes late" | `event: "delay", dish: "turkey", minutes: 30` |
| "One oven just died" | `event: "equipment_down", equipment: "oven", count: 1` |
| "Guests will be 20 minutes late" | `event: "serve_shift", minutes: 20` |
| "Potatoes are done" | `event: "step_done", dish: "potatoes"` |

Then make the `automations` calls listed at the end of the result, in order (they remove outdated reminders and add the new ones), and summarise what moved.

## Rules

- Times, temperatures and assignments come only from the tools.
- Reminders are registered only through the calls the tools list.
- Keep replies short: the cooks are busy.
