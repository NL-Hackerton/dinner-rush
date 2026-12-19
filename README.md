# Dinner Rush

An [OpenClaw](https://github.com/openclaw/openclaw) plugin and skill that gets every dish of a multi-dish meal on the table at the same time.

Tell your OpenClaw agent what you are cooking, when you want to eat, and what the kitchen has. Dinner Rush plans the cooking backwards from serving time without oven, burner or cook conflicts, saves one OpenClaw automation per reminder, and when you say "the turkey is running 30 minutes late" it replans from now and moves the reminders.

It runs fully local with a 4B model (`qwen3:4b-instruct` on Ollama). No API key is needed.

## What OpenClaw does here

| OpenClaw feature | Used for | What breaks without it |
|---|---|---|
| Skill (`skills/dinner-rush/SKILL.md`) | Tells the agent when to plan, when to replan, and to take times only from the tools | The agent invents its own timeline |
| Plugin tools (`dinner_plan`, `dinner_replan`, `dinner_recipe_add`, `dinner_recipes`, `dinner_check`) | Deterministic backward planner and checker; the model only maps words to arguments | Schedules break kitchen rules (see Benchmarks) |
| Automations (Gateway scheduler via the `gateway_start` and `cron_reconciled` hooks) | One one-shot job per reminder; replans delete outdated jobs and save new ones | No timers, or timers that no longer match the plan |
| `before_agent_reply` hook (cron trigger) | When a reminder fires, the plugin answers with the planned text; no model call | Each reminder costs a model turn and can be reworded wrongly |
| `before_tool_call` hook on `automations` | Blocks the agent from creating, editing or deleting Dinner Rush reminders itself, or copying them by hand | Hand-made reminders drift from the checked plan |
| Agent workspace state | `dinner-rush/plan.json`, `kitchen.json`, printable run sheet and Gantt SVG | Kitchen setup must be repeated; replans have nothing to start from |
| Channels / Control UI / TUI | The same conversation on WebChat, the terminal UI, or any connected chat app | — |

The language model decides what the user means: which dishes, which serve time, which event ("running late", "oven died", "guests are late"). The tools and hooks guarantee that every schedule and every reminder obeys the kitchen rules.

```mermaid
flowchart LR
  U[User in WebChat / TUI / chat app] -->|"Christmas dinner at 18:00 ..."| A[OpenClaw agent + dinner-rush skill]
  A -->|dinner_plan| P[Planner + checker]
  P -->|0-violation schedule| S[(workspace: plan.json, run sheet, Gantt)]
  P -->|save / delete jobs| C[OpenClaw automations]
  C -->|reminder fires| H[before_agent_reply hook]
  H -->|"Reminder 13:45 — put the turkey in (175°C)"| U
  A -.->|automations add/remove dr-*| G[before_tool_call guard]
  G -.->|blocked| A
  U -->|"turkey is 30 min late"| A -->|dinner_replan| P
```

## Quick start

Requirements: Node 24.16+ or 26.1+, [OpenClaw 2026.12.15](https://docs.openclaw.ai/start/getting-started), and a model. The commands below use [Ollama](https://ollama.com) with `qwen3:4b-instruct`; any OpenClaw model provider works.

```bash
# 1. OpenClaw with a local model
npm install -g openclaw@2026.12.15
ollama pull qwen3:4b-instruct
openclaw onboard --non-interactive --accept-risk --auth-choice ollama \
  --custom-base-url http://localhost:11434 --custom-model-id qwen3:4b-instruct --skip-channels

# 2. Dinner Rush
git clone https://github.com/NL-Hackerton/dinner-rush && cd dinner-rush && npm install
openclaw plugins install --link . --accept-capabilities
openclaw plugins enable dinner-rush

# 3. Run and chat
openclaw gateway run          # in one terminal
openclaw tui                  # in another (or: openclaw dashboard for WebChat)
```

Then type:

```text
Christmas dinner at 18:00: roast turkey, stuffing, mashed potatoes, green beans,
gravy and pumpkin pie. One oven, four burners. Alex and Sam are cooking.
```

Expected answer (abridged):

```text
Plan 0ba9ec rev 1: serve at 18:00. Start cooking 275 minutes before serving (13:25).
17 steps, 0 rule violations (checked).
Reminders: 17 saved in OpenClaw automations. First: 13:25 kitchen time.

                          14:00   15:00   16:00   17:00
Roast turkey        CCCCOOOOOOOOOOOOOOOOOOOOOOOOOOOO....CC|
Herb stuffing       ............................CCBBOOOOOO|
Mashed potatoes     ..........................CCCCBBBBCC..|
Garlic green beans  ..................................CCBB|
Gravy               ..................................BBBB|
Pumpkin pie         ....................CCOOOOOOOO........|
O oven  B burner  C counter  . idle  | serve
```

`openclaw automations list` now shows seventeen `dr-…` jobs, one per reminder (steps that start together share one). Later in the day:

```text
> The turkey is running 30 minutes late.
Reminders: 15 saved in OpenClaw automations, 15 outdated removed.
Replanned after delay (roast-turkey): rev 2, 0 rule violations (checked).
Serving moves to 18:30 (was 18:00).
```

Reminders that already fired are not touched, so the counts after a replan depend on the time of day.

### Settings

```bash
# Recommended for small local models: keep the Dinner Rush tools directly visible
openclaw config set tools.toolSearch '{"exclude":[{"name":"dinner_*"},{"name":"automations"}]}' --strict-json

# Demo mode: one real minute = one kitchen hour, first reminder 2 minutes after planning
openclaw config set plugins.entries.dinner-rush.config '{"timeScale":60,"warpLeadSeconds":120}' --strict-json
```

| Key (`plugins.entries.dinner-rush.config`) | Default | Meaning |
|---|---|---|
| `timeScale` | `1` | Time-warp factor for demos; `1` is real time |
| `warpLeadSeconds` | `120` | Time-warp only: delay before the first reminder |
| `timeZone` | Gateway zone | IANA zone for "18:00"-style serve times |
| `sessionTarget` | the planning conversation | Automation session target for reminders (`main`, or `session:<key>`) |
| `guard` | `true` | Set `false` only to experiment without the reminder guard |

To get reminders on your phone, connect a chat channel to OpenClaw (for example [Telegram](https://docs.openclaw.ai/channels/telegram)) and plan the meal from there; reminders are posted back to the conversation that made the plan.

### Your own recipes

Paste a recipe and the agent calls `dinner_recipe_add` with one line per step:

```text
Roast the turkey; 3h 30m; oven 165C; hands-off; rest 30
Boil the potatoes; 25 min; pot
```

Fields: label; duration (`45 min`, `1h 30m`); equipment (`oven 180C` / `350F`, `burner`, `pan`, `pot`, `counter`); `hands-on` or `hands-off`; `rest N` (minutes before the next step); `hold N` (minutes the result may wait). Twenty-two recipes are bundled in `data/recipes/`.

## Benchmarks

All numbers come from the scripts in `bench/`; raw results are in `bench/results/`.

**Model-only baseline** (`bench/baseline.ts`). Twenty bundled menus (7 easy, 7 medium, 6 hard). The model receives the full recipe data, kitchen and rules, and returns a schedule as JSON or says the meal is impossible. The same `check()` that gates every Dinner Rush plan scores the answer.

| Planner | Menus answered wrongly |
|---|---|
| `qwen3:4b-instruct`, plain prompt | 17 / 20 |
| `qwen3:4b-instruct`, "work backwards and check every resource" prompt | 17 / 20 |
| `gpt-6.3-astra` via Codex CLI, plain prompt | 0 / 10 measured (easy-01–07, hard-01–03; the run stopped at a usage limit) |
| Dinner Rush planner | 0 / 20 |

With both prompts the 4B model declared all 20 menus impossible; it is "right" only on the three menus that really are impossible as asked. A frontier model handles the scheduling well. Dinner Rush's value is that the guarantee does not depend on the model: a 4B local model only has to pick the dishes and the serve time.

**End-to-end flow** (`bench/flow.ts`). Through a running Gateway with `qwen3:4b-instruct`: a fresh chat asks for one of five menus in plain English, then reports a 20-minute delay. A run counts only if the plan has 0 violations, every reminder exists in OpenClaw automations, and after the delay the plan revision advanced and the automations match it.

| Runs completed | Median plan turn | Median replan turn | Slowest turn |
|---|---|---|---|
| 15 / 15 | 19 s | 17 s | 34 s |

**Replanning** (`bench/scenarios.ts`). Ten scripted events in `data/scenarios/` applied mid-cook: 10/10 replans have 0 rule violations and keep every step that already started; requests that cannot be met (serving earlier, a hotter oven while it is busy) report why and the earliest workable time.

**Pasted recipes** (`bench/recipes.ts`). Ten recipes written as prose, turned into `dinner_recipe_add` arguments by `qwen3:4b-instruct` and parsed by the plugin: 10/10 parsed, 8/10 with the exact step structure, durations and equipment, 7/10 with every oven temperature right. A first run parsed only 6/10 because the model wrote resting as a separate step; the parser now folds stand-alone rest lines into the previous step.

## Limitations

- A small model can still pick the wrong dish or ask an unnecessary question; tools answer with corrective messages ("did you mean roast-turkey or turkey-gravy?") instead of failing.
- Bundled recipe times are estimates written for planning, not lab-tested.
- Reminders are posted to the conversation that made the plan. To get them on a phone, talk to the agent from a connected chat app.
- Time-warp (`timeScale`) is for demos; real use keeps the default of 1.

## Rules the planner enforces

- Steps of a dish run in order, with rest gaps and hold limits (food that must not sit too long).
- Each oven holds at most two dishes at a time, and only at the same temperature.
- One step per burner; one hands-on step per cook.
- Everything is ready at the serve time; if that is impossible, the planner says why and proposes the earliest workable time.
- In real-time mode nothing is scheduled in the past.

## Development

```bash
npm test            # engine and plugin tests (node --test)
npm run typecheck
node bench/baseline.ts --engine ollama --variant both   # model-only baseline
node bench/baseline.ts --engine codex --variant plain   # frontier-model baseline (Codex CLI)
node bench/flow.ts --profile <openclaw-profile> --reps 3 # end-to-end through a running Gateway
```

`bench/spike/README.md` records why the plugin saves reminders itself instead of asking the model to call the `automations` tool.

## License

MIT. See `LICENSE`.
