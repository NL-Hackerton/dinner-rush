# Spike notes: who should save the reminders?

Recorded on 2026-12-19 with OpenClaw 2026.12.15 and `ollama/qwen3:4b-instruct`, before the current design.
These runs decided that `dinner_plan` / `dinner_replan` save reminders through the Gateway scheduler
instead of asking the model to call the `automations` tool itself.

## Attempt 1: the model registers each reminder with the `automations` tool

`dinner_plan` returned the exact calls to make (`{"action":"plan","names":[...]}` followed by one
`{"action":"add","position":N,"job":{...}}` per reminder).

Observed tool calls (abridged by hand from the session transcript; the full transcripts are not published because they contain local paths and session keys):

```text
CALL automations {"action":"plan","names":["dr-485c8f-r1-1", ... ,"dr-485c8f-r1-8"]}        -> ok
CALL automations {"action":"add","position":1,"job":{... exact copy ...}}                     -> saved
CALL automations {"action":"add","position":2,"job":{"deleteAfterRun":true,
     "failureAlert":{"accountId":"default","after":2,"channel":"main","mode":"announce","to":"default"},
     "sessionKey":"agent:main:t2"}}                                                           -> invalid cron.add params
CALL automations {"action":"add","position":2,"job":{... "schedule":{"at":"...","mode":"match"} ...}} -> saved
CALL automations {"action":"add","position":3,"job":{"deleteAfterRun":true,"failureAlert":{...}}}   -> invalid cron.add params (x3)
```

Result: 2 of 8 reminders saved, invented fields (`failureAlert`, `mode`), and a 5 min 48 s turn.

## Attempt 2: same, with a completion gate

A `before_agent_finalize` hook asked for another pass while reminders were missing. The model answered
without calling `automations` at all and listed the reminder times as if they were set
("All reminders are now set and active"). The runtime also declined to rewind a turn that already had
side effects.

## Current design

`dinner_plan` and `dinner_replan` save and delete the reminders themselves through OpenClaw's scheduler
(`gateway_start` hook → `getCron()`), and the guard hook blocks any agent-made `automations` call that
creates, edits or deletes a Dinner Rush reminder. Same model, same request:

```text
CALL dinner_plan {"dishes":["roast-turkey","stuffing","mashed-potatoes","green-beans","gravy","pumpkin-pie"],
                  "serveAt":"18:00","ovens":1,"burners":4,"cooks":["Alex","Sam"]}
RESULT ... Reminders: 17 saved in OpenClaw automations. First: 13:25 kitchen time ...
```

Turn time: 13–34 s, median 19 s over 15 runs (`bench/results/flow-dinner.json`). `openclaw automations list` shows all 17 `dr-…` jobs.
A follow-up "The turkey is running 30 minutes late" → `dinner_replan` → "15 saved, 15 outdated removed"
(reminders that already fired stay as they were).
