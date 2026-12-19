import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";
import {
  check,
  ganttSvg,
  ganttText,
  minutesBetween,
  plan,
  replan,
  simulatedMinute,
  toReminders,
  validateInput,
  type Dish,
  type PlanInput,
  type ReplanEvent,
  type Schedule,
  type ScheduledStep,
  type ViolationKind,
} from "../src/engine/index.ts";

const dataDir = new URL("../data/", import.meta.url);
const readJson = <T>(rel: string): T => JSON.parse(readFileSync(new URL(rel, dataDir), "utf8")) as T;
const listJson = (dir: string) =>
  readdirSync(new URL(dir, dataDir))
    .filter((f) => f.endsWith(".json"))
    .sort();

const menus = listJson("menus/").map((f) => ({ id: f.replace(/\.json$/, ""), input: readJson<PlanInput>(`menus/${f}`) }));
const recipes = listJson("recipes/").map((f) => readJson<Dish>(`recipes/${f}`));

interface Scenario {
  id: string;
  menu: string;
  nowOffsetMinutes: number;
  event: ReplanEvent;
}
const scenarios = listJson("scenarios/").map((f) => readJson<Scenario>(`scenarios/${f}`));

const kinds = (input: PlanInput, schedule: Schedule) => new Set(check(input, schedule).map((v) => v.kind));

describe("data", () => {
  it("has at least 12 valid recipes and 20 valid menus split 7/7/6", () => {
    assert.ok(recipes.length >= 12);
    for (const r of recipes) assert.deepEqual(validateInput({ title: "r", serveAt: "2026-12-24T18:00:00+09:00", kitchen: { ovens: 1, burners: 1, cooks: ["A"] }, dishes: [r] }), []);
    assert.equal(menus.length, 20);
    for (const m of menus) assert.deepEqual(validateInput(m.input), [], m.id);
    const count = (p: string) => menus.filter((m) => m.id.startsWith(p)).length;
    assert.deepEqual([count("easy-"), count("medium-"), count("hard-")], [7, 7, 6]);
  });

  it("hard menus use one oven with conflicting temperatures, 4 burners and 1-2 cooks", () => {
    for (const m of menus.filter((x) => x.id.startsWith("hard-"))) {
      const k = m.input.kitchen;
      assert.equal(k.ovens, 1, m.id);
      assert.equal(k.burners, 4, m.id);
      assert.ok(k.cooks.length >= 1 && k.cooks.length <= 2, m.id);
      assert.ok(m.input.dishes.length >= 6 && m.input.dishes.length <= 8, m.id);
      const temps = new Set(m.input.dishes.flatMap((d) => d.steps.filter((s) => s.equipment === "oven").map((s) => s.ovenTempC)));
      assert.ok(temps.size >= 2, m.id);
    }
  });
});

describe("plan", () => {
  it("produces a schedule with zero violations for every menu", () => {
    for (const m of menus) {
      const r = plan(m.input);
      assert.ok(r.schedule, `${m.id}: ${r.infeasible?.reason}`);
      assert.deepEqual(check(m.input, r.schedule), [], m.id);
      assert.deepEqual(r.violations, [], m.id);
      const delay = minutesBetween(m.input.serveAt, r.schedule.serveAt);
      if (r.ok) {
        assert.equal(delay, 0, m.id);
      } else {
        assert.ok(r.infeasible && r.infeasible.earliestServeDelayMinutes > 0, m.id);
        assert.equal(r.infeasible.earliestServeDelayMinutes % 5, 0, m.id);
        assert.equal(delay, r.infeasible.earliestServeDelayMinutes, m.id);
      }
      const steps = m.input.dishes.reduce((n, d) => n + d.steps.length, 0);
      assert.equal(r.schedule.steps.length, steps, m.id);
    }
  });

  it("is feasible at serve time for easy menus and delays at least two hard menus", () => {
    const results = menus.map((m) => ({ id: m.id, r: plan(m.input) }));
    for (const x of results.filter((x) => x.id.startsWith("easy-"))) assert.ok(x.r.ok, x.id);
    const delayed = results.filter((x) => x.id.startsWith("hard-") && (x.r.infeasible?.earliestServeDelayMinutes ?? 0) > 0);
    assert.ok(delayed.length >= 2);
    for (const x of delayed) assert.match(x.r.infeasible!.reason, /Earliest feasible serve time is \d\d:\d\d \(\+\d+ min\)/);
  });

  it("is deterministic", () => {
    for (const m of menus) {
      const a = plan(structuredClone(m.input));
      const b = plan(structuredClone(m.input));
      assert.equal(JSON.stringify(a), JSON.stringify(b), m.id);
    }
  });

  it("finds the minimal delay when the start time is too late", () => {
    const input: PlanInput = {
      title: "t",
      serveAt: "2026-12-24T18:00:00+09:00",
      startAt: "2026-12-24T17:00:00+09:00",
      kitchen: { ovens: 1, burners: 1, cooks: ["Alex"] },
      dishes: [{ id: "roast", name: "Roast", steps: [{ id: "r", label: "Roast", minutes: 72, equipment: "oven", ovenTempC: 200, handsOn: false }] }],
    };
    const r = plan(input);
    assert.equal(r.ok, false);
    assert.equal(r.infeasible?.earliestServeDelayMinutes, 15);
    assert.equal(r.schedule?.serveAt, "2026-12-24T18:15:00+09:00");
    assert.deepEqual(check(input, r.schedule!), []);
  });

  it("reports no schedule when holds pin two oven dishes at different temperatures to serving", () => {
    const oven = (id: string, temp: number): Dish => ({
      id,
      name: id,
      steps: [{ id: "bake", label: `Bake ${id}`, minutes: 30, equipment: "oven", ovenTempC: temp, handsOn: false, maxHoldMinutes: 0 }],
    });
    const r = plan({ title: "t", serveAt: "2026-12-24T18:00:00+09:00", kitchen: { ovens: 1, burners: 0, cooks: [] }, dishes: [oven("a", 180), oven("b", 220)] });
    assert.equal(r.ok, false);
    assert.equal(r.schedule, undefined);
    assert.equal(r.infeasible?.earliestServeDelayMinutes, -1);
  });

  it("rejects malformed input", () => {
    const bad = structuredClone(menus[0].input);
    delete bad.dishes[0].steps.find((s) => s.equipment === "oven")!.ovenTempC;
    assert.throws(() => plan(bad), /needs ovenTempC/);
  });
});

describe("check", () => {
  const serveAt = "2026-12-24T18:00:00+09:00";
  const input: PlanInput = {
    title: "Check fixture",
    serveAt,
    startAt: "2026-12-24T15:30:00+09:00",
    kitchen: { ovens: 1, burners: 1, cooks: ["Alex"] },
    dishes: [
      {
        id: "roast",
        name: "Roast",
        steps: [
          { id: "prep", label: "Prep roast", minutes: 10, equipment: "counter", handsOn: true, maxHoldMinutes: 30 },
          { id: "roast", label: "Roast", minutes: 60, equipment: "oven", ovenTempC: 180, handsOn: false, minGapAfterMinutes: 15, maxHoldMinutes: 15 },
        ],
      },
      { id: "bread", name: "Bread", steps: [{ id: "bake", label: "Bake bread", minutes: 20, equipment: "oven", ovenTempC: 220, handsOn: false, maxHoldMinutes: 10 }] },
      { id: "pie", name: "Pie", steps: [{ id: "bake", label: "Bake pie", minutes: 40, equipment: "oven", ovenTempC: 180, handsOn: false, minGapAfterMinutes: 30 }] },
      { id: "soup", name: "Soup", steps: [{ id: "simmer", label: "Simmer soup", minutes: 20, equipment: "burner", handsOn: false, maxHoldMinutes: 10 }] },
    ],
  };
  const step = (dishId: string, stepId: string, start: number, end: number, extra: Partial<ScheduledStep> = {}): ScheduledStep => ({
    dishId,
    stepId,
    label: stepId,
    start,
    end,
    equipment: "counter",
    ...extra,
  });
  const valid: Schedule = {
    title: "Check fixture",
    serveAt,
    steps: [
      step("roast", "prep", -95, -85, { cook: "Alex" }),
      step("roast", "roast", -80, -20, { equipment: "oven", unit: 0, ovenTempC: 180 }),
      step("pie", "bake", -80, -40, { equipment: "oven", unit: 0, ovenTempC: 180 }),
      step("bread", "bake", -20, 0, { equipment: "oven", unit: 0, ovenTempC: 220 }),
      step("soup", "simmer", -20, 0, { equipment: "burner", unit: 0 }),
    ],
  };
  const edit = (fn: (s: ScheduledStep[]) => ScheduledStep[]): Schedule => ({ ...valid, steps: fn(structuredClone(valid.steps)) });
  const move = (dishId: string, stepId: string, start: number, end: number) =>
    edit((steps) => steps.map((s) => (s.dishId === dishId && s.stepId === stepId ? { ...s, start, end } : s)));
  const withDish = (dish: Dish): PlanInput => ({ ...input, dishes: [...input.dishes, dish] });

  it("accepts a valid hand-written schedule", () => {
    assert.deepEqual(check(input, valid), []);
  });

  const cases: [ViolationKind, () => Set<ViolationKind>][] = [
    ["missing_step", () => kinds(input, edit((s) => s.filter((x) => x.dishId !== "soup")))],
    ["step_order", () => kinds(input, move("roast", "prep", -75, -65))],
    ["duration_mismatch", () => kinds(input, move("soup", "simmer", -15, 0))],
    ["oven_temp_conflict", () => kinds(input, move("bread", "bake", -30, -10))],
    [
      "oven_overbooked",
      () =>
        kinds(
          withDish({ id: "pie2", name: "Pie 2", steps: [{ id: "bake", label: "Bake pie 2", minutes: 40, equipment: "oven", ovenTempC: 180, handsOn: false }] }),
          edit((s) => [...s, step("pie2", "bake", -80, -40, { equipment: "oven", unit: 0, ovenTempC: 180 })]),
        ),
    ],
    [
      "burner_overbooked",
      () =>
        kinds(
          withDish({ id: "sauce", name: "Sauce", steps: [{ id: "stir", label: "Stir sauce", minutes: 10, equipment: "burner", handsOn: false }] }),
          edit((s) => [...s, step("sauce", "stir", -15, -5, { equipment: "burner", unit: 0 })]),
        ),
    ],
    [
      "cook_overbooked",
      () =>
        kinds(
          withDish({ id: "salad", name: "Salad", steps: [{ id: "toss", label: "Toss salad", minutes: 10, equipment: "counter", handsOn: true }] }),
          edit((s) => [...s, step("salad", "toss", -90, -80, { cook: "Alex" })]),
        ),
    ],
    ["rest_gap_short", () => kinds(input, edit((s) => s.map((x) => (x.dishId === "pie" ? { ...x, start: -60, end: -20 } : x))))],
    ["hold_exceeded", () => kinds(input, move("soup", "simmer", -40, -20))],
    ["late_for_serving", () => kinds(input, move("soup", "simmer", -10, 10))],
    ["before_start", () => kinds(input, move("roast", "prep", -160, -150))],
  ];
  for (const [kind, run] of cases) {
    it(`reports ${kind}`, () => assert.ok(run().has(kind), `expected ${kind}, got ${[...run()].join(", ")}`));
  }

  it("counts unassigned oven steps against capacity and temperature", () => {
    const noUnits = edit((s) => s.map(({ unit: _unit, ...x }) => x));
    assert.deepEqual(check(input, noUnits), []);
    const clash = { ...noUnits, steps: noUnits.steps.map((s) => (s.dishId === "bread" ? { ...s, start: -30, end: -10 } : s)) };
    assert.ok(kinds(input, clash).has("oven_temp_conflict"));
  });

  it("applies equipment outages from their start time", () => {
    const down: PlanInput = { ...input, kitchen: { ...input.kitchen, outages: [{ equipment: "burner", count: 1, from: "2026-12-24T17:50:00+09:00" }] } };
    const v = check(down, valid);
    assert.deepEqual(
      v.map((x) => [x.kind, x.at]),
      [["burner_overbooked", -10]],
    );
  });

  it("ignores extra and duplicate steps and reports a moved serve time on request", () => {
    const extra = edit((s) => [...s, { ...s[0] }, step("unknown", "x", -5, 0)]);
    assert.deepEqual(check(input, extra), []);
    const late = { ...valid, serveAt: "2026-12-24T18:20:00+09:00" };
    const v = check(input, late, { expectedServeAt: serveAt });
    assert.ok(v.some((x) => x.kind === "late_for_serving" && /20 min after/.test(x.message)));
  });
});

describe("replan", () => {
  for (const sc of scenarios) {
    it(`scenario ${sc.id}: keeps frozen steps and has zero violations`, () => {
      const input = readJson<PlanInput>(`menus/${sc.menu}.json`);
      const planned = plan(input).schedule!;
      const now = sc.nowOffsetMinutes;
      const out = replan(input, planned, sc.event, now);
      const sched = out.result.schedule;
      assert.ok(sched, out.result.infeasible?.reason);
      assert.deepEqual(check(out.input, sched), []);
      assert.deepEqual(out.result.violations, []);

      const shift = minutesBetween(planned.serveAt, sched.serveAt);
      const after = new Map(sched.steps.map((s) => [`${s.dishId}:${s.stepId}`, { ...s, start: s.start + shift, end: s.end + shift }]));
      const touched = sc.event.type === "delay" || sc.event.type === "step_done" || sc.event.type === "equipment_down";
      for (const s of planned.steps.filter((x) => x.start < now)) {
        const key = `${s.dishId}:${s.stepId}`;
        if (sc.event.type === "step_done" && s.dishId === sc.event.dishId && !after.has(key)) continue;
        const a = after.get(key);
        assert.ok(a, `frozen step ${key} is missing`);
        assert.equal(a.start, s.start, key);
        assert.equal(a.unit, s.unit, key);
        assert.equal(a.cook, s.cook, key);
        if (!touched || s.end <= now) assert.equal(a.end, s.end, key);
      }
      const frozenKeys = new Set(planned.steps.filter((x) => x.start < now).map((s) => `${s.dishId}:${s.stepId}`));
      for (const [key, s] of after) if (!frozenKeys.has(key)) assert.ok(s.start >= now, `${key} starts before now`);
    });
  }

  it("extends a running step on delay and moves its reminders", () => {
    const sc = scenarios.find((s) => s.id === "01-turkey-late")!;
    const input = readJson<PlanInput>(`menus/${sc.menu}.json`);
    const planned = plan(input).schedule!;
    const out = replan(input, planned, sc.event, sc.nowOffsetMinutes);
    const before = planned.steps.find((s) => s.dishId === "roast-turkey" && s.stepId === "roast")!;
    const shift = minutesBetween(planned.serveAt, out.result.schedule!.serveAt);
    const after = out.result.schedule!.steps.find((s) => s.dishId === "roast-turkey" && s.stepId === "roast")!;
    assert.equal(after.end + shift, before.end + 30);
    assert.equal(out.input.dishes.find((d) => d.id === "roast-turkey")!.steps[1].minutes, 240);
    assert.ok(out.diff.moved.some((m) => m.id === "roast-turkey:carve"));
    assert.ok(out.diff.moved.some((m) => m.id === "serve"));
  });

  it("splits a step running in a failed oven into a continuation", () => {
    const sc = scenarios.find((s) => s.id === "03-oven-down-two-ovens")!;
    const input = readJson<PlanInput>(`menus/${sc.menu}.json`);
    const out = replan(input, plan(input).schedule!, sc.event, sc.nowOffsetMinutes);
    assert.ok(out.result.schedule!.steps.some((s) => s.stepId.endsWith("-cont")));
    assert.ok(out.diff.added.some((r) => r.id.endsWith("-cont")));
    assert.equal(out.input.kitchen.outages?.length, 1);
  });

  it("returns a best-effort schedule with listed violations when no plan satisfies every rule", () => {
    const input = readJson<PlanInput>("menus/medium-02.json");
    const out = replan(input, plan(input).schedule!, { type: "equipment_down", equipment: "oven", count: 1 }, -200);
    assert.equal(out.result.ok, false);
    assert.equal(out.result.infeasible?.earliestServeDelayMinutes, -1);
    assert.ok(out.result.schedule);
    assert.ok(out.result.violations.length > 0);
    assert.deepEqual(out.result.violations, check(out.input, out.result.schedule));
  });
});

describe("toReminders", () => {
  const input = menus.find((m) => m.id === "medium-01")!.input;
  const schedule = plan(input).schedule!;
  const first = Math.min(...schedule.steps.map((s) => s.start));

  it("uses the real serve time without a time scale", () => {
    const rs = toReminders(input, schedule);
    assert.equal(rs.length, schedule.steps.length + 1);
    const serve = rs.find((r) => r.id === "serve")!;
    assert.equal(serve.at, "2026-12-24T18:00:00+09:00");
    const s = schedule.steps[0];
    assert.equal(Date.parse(rs.find((r) => r.id === `${s.dishId}:${s.stepId}`)!.at), Date.parse(schedule.serveAt) + s.start * 60000);
    const turkey = rs.find((r) => r.id === "roast-turkey:roast")!;
    assert.equal(turkey.text, "Put the turkey in the oven (175°C)");
    const carve = rs.find((r) => r.id === "roast-turkey:carve")!;
    assert.match(carve.text, /^Carve the turkey — (Alex|Sam)$/);
  });

  it("divides offsets by the time scale and fires the first step one real minute from now", () => {
    const now = new Date("2026-12-20T10:00:00Z");
    const rs = toReminders(input, schedule, { timeScale: 60, now });
    const firstMs = now.getTime() + 60000;
    const byId = new Map(rs.map((r) => [r.id, Date.parse(r.at)]));
    for (const s of schedule.steps) assert.equal(byId.get(`${s.dishId}:${s.stepId}`), firstMs + ((s.start - first) * 60000) / 60);
    assert.equal(byId.get("serve"), firstMs + (-first * 60000) / 60);
    assert.equal(simulatedMinute(schedule, new Date(firstMs), { timeScale: 60, now }), first);
  });

  it("keeps the time-warp anchor across a replan", () => {
    const now = new Date("2026-12-20T10:00:00Z");
    const opts = { timeScale: 60, now };
    const out = replan(input, schedule, { type: "serve_shift", minutes: 20 }, -90, opts);
    assert.ok(out.diff.moved.length > 0);
    // Frozen steps keep their real fire time; moved steps shift by 20 simulated minutes = 20 real seconds.
    const moved = new Map(out.diff.moved.map((m) => [m.id, m]));
    for (const s of schedule.steps.filter((x) => x.start < -90)) assert.ok(!moved.has(`${s.dishId}:${s.stepId}`));
    for (const m of out.diff.moved) assert.equal(Date.parse(m.to) - Date.parse(m.from), 20000, m.id);
  });
});

describe("gantt", () => {
  const input = menus.find((m) => m.id === "medium-01")!.input;
  const schedule = plan(input).schedule!;

  it("renders one text row per dish with a serve marker", () => {
    const text = ganttText(schedule, input);
    for (const d of input.dishes) assert.ok(text.split("\n").some((l) => l.startsWith(d.name) && l.includes("|")), d.name);
  });

  it("renders a self-contained SVG with a bar per step and the serve line", () => {
    const svg = ganttSvg({ ...schedule, title: "Fish & chips <test>" }, input);
    assert.ok(svg.startsWith("<svg") && svg.trimEnd().endsWith("</svg>"));
    assert.equal((svg.match(/<title>/g) ?? []).length, schedule.steps.length);
    assert.ok(svg.includes("Serve 18:00"));
    assert.ok(svg.includes("Fish &amp; chips &lt;test&gt;"));
    assert.ok(svg.includes("175°C"));
  });
});
