import { clockAt } from "../engine/index.ts";
import type { PlanState } from "./state.ts";

interface Row {
  clock: string;
  dish: string;
  label: string;
  where: string;
}

function rowsByCook(state: PlanState): Map<string, Row[]> {
  const names = new Map(state.input.dishes.map((d) => [d.id, d.name]));
  const byCook = new Map<string, Row[]>();
  const steps = [...state.schedule.steps].sort((a, b) => a.start - b.start);
  for (const s of steps) {
    const cook = s.cook ?? "(no cook needed)";
    const where =
      s.equipment === "oven"
        ? `oven ${(s.unit ?? 0) + 1} at ${s.ovenTempC}C`
        : s.equipment === "burner"
          ? `burner ${(s.unit ?? 0) + 1}`
          : s.equipment;
    const list = byCook.get(cook) ?? [];
    list.push({
      clock: clockAt(state.schedule.serveAt, s.start),
      dish: names.get(s.dishId) ?? s.dishId,
      label: `${s.label} (${s.end - s.start} min)`,
      where,
    });
    byCook.set(cook, list);
  }
  return byCook;
}

export function runSheetMarkdown(state: PlanState): string {
  const out: string[] = [`Run sheet — ${state.input.title} (serve ${clockAt(state.schedule.serveAt, 0)})`];
  for (const [cook, rows] of rowsByCook(state)) {
    out.push("", `${cook}:`);
    for (const r of rows) out.push(`- ${r.clock}  ${r.dish}: ${r.label} — ${r.where}`);
  }
  return out.join("\n");
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export function runSheetHtml(state: PlanState): string {
  const sections = [...rowsByCook(state)]
    .map(
      ([cook, rows]) =>
        `<section><h2>${escape(cook)}</h2><table><tr><th>Time</th><th>Dish</th><th>Step</th><th>Where</th></tr>${rows
          .map((r) => `<tr><td>${r.clock}</td><td>${escape(r.dish)}</td><td>${escape(r.label)}</td><td>${escape(r.where)}</td></tr>`)
          .join("")}</table></section>`,
    )
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(state.input.title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem}table{border-collapse:collapse;margin-bottom:1.5rem}td,th{border:1px solid #999;padding:.3rem .6rem;text-align:left}section{page-break-inside:avoid}</style>
</head><body><h1>${escape(state.input.title)}</h1><p>Serve at ${escape(state.schedule.serveAt)} · plan ${state.planId} rev ${state.revision}</p>
${sections}</body></html>`;
}
