// Gantt renderings of a schedule: fixed-width text for chat and a
// self-contained SVG for documents.

import { clockAt } from "./time.ts";
import type { Equipment, PlanInput, Schedule, ScheduledStep } from "./types.ts";

const COLUMN_MINUTES = 15;
const CELL_CHARS = 2;
const CELL_CHAR: Record<Equipment, string> = { oven: "O", burner: "B", counter: "C", none: "~" };

interface Row {
  id: string;
  name: string;
  steps: ScheduledStep[];
}

function rows(schedule: Schedule, input?: PlanInput): Row[] {
  const ids: string[] = input ? input.dishes.map((d) => d.id) : [];
  for (const s of schedule.steps) if (!ids.includes(s.dishId)) ids.push(s.dishId);
  return ids
    .map((id) => ({
      id,
      name: input?.dishes.find((d) => d.id === id)?.name ?? id,
      steps: schedule.steps.filter((s) => s.dishId === id).sort((a, b) => a.start - b.start),
    }))
    .filter((r) => r.steps.length > 0);
}

function span(schedule: Schedule): { from: number; to: number } {
  let from = 0;
  let to = 0;
  for (const s of schedule.steps) {
    from = Math.min(from, s.start);
    to = Math.max(to, s.end);
  }
  return { from: Math.floor(from / COLUMN_MINUTES) * COLUMN_MINUTES, to: Math.ceil(to / COLUMN_MINUTES) * COLUMN_MINUTES };
}

/** Fixed-width chart with 15-minute columns, followed by a step list. */
export function ganttText(schedule: Schedule, input?: PlanInput): string {
  const { from, to } = span(schedule);
  const cols = Math.max(1, (to - from) / COLUMN_MINUTES);
  const list = rows(schedule, input);
  const nameWidth = Math.min(24, Math.max(4, ...list.map((r) => r.name.length))) + 2;
  const serveCol = (0 - from) / COLUMN_MINUTES;
  const lines: string[] = [`${schedule.title} — serve ${clockAt(schedule.serveAt, 0)}`];

  // Clock labels on the hour (4 columns of 2 characters hold "HH:MM").
  let header = "";
  for (let c = 0; c < cols; c++) {
    const t = from + c * COLUMN_MINUTES;
    const pos = nameWidth + c * CELL_CHARS + (c >= serveCol ? 1 : 0);
    if (((t % 60) + 60) % 60 === 0 && header.length <= pos) header = header.padEnd(pos) + clockAt(schedule.serveAt, t);
  }
  lines.push(header);

  for (const row of list) {
    let line = row.name.slice(0, nameWidth - 2).padEnd(nameWidth);
    for (let c = 0; c < cols; c++) {
      if (c === serveCol) line += "|";
      const a = from + c * COLUMN_MINUTES;
      const b = a + COLUMN_MINUTES;
      let best: ScheduledStep | undefined;
      let bestOverlap = 0;
      for (const s of row.steps) {
        const overlap = Math.min(b, s.end) - Math.max(a, s.start);
        if (overlap > bestOverlap) {
          best = s;
          bestOverlap = overlap;
        }
      }
      line += (best ? CELL_CHAR[best.equipment] : ".").repeat(CELL_CHARS);
    }
    if (serveCol >= cols) line += "|";
    lines.push(line);
  }
  lines.push("", "O oven  B burner  C counter  ~ passive  . idle  | serve", "");

  const names = new Map(list.map((r) => [r.id, r.name]));
  const sorted = [...schedule.steps].sort((a, b) => a.start - b.start || a.end - b.end);
  for (const s of sorted) {
    const when = `${clockAt(schedule.serveAt, s.start)}-${clockAt(schedule.serveAt, s.end)}`;
    const where =
      s.equipment === "oven"
        ? `oven ${(s.unit ?? 0) + 1} ${s.ovenTempC ?? "?"}°C`
        : s.equipment === "burner"
          ? `burner ${(s.unit ?? 0) + 1}`
          : s.equipment;
    lines.push(`${when}  ${s.label} [${names.get(s.dishId) ?? s.dishId}; ${where}${s.cook ? `; ${s.cook}` : ""}]`);
  }
  return lines.join("\n");
}

const COLORS: Record<Equipment, string> = { oven: "#c0392b", burner: "#d68910", counter: "#1f7a8c", none: "#95a5a6" };

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Self-contained SVG: one row per dish, bars colored by equipment, oven temperatures, serve line. */
export function ganttSvg(schedule: Schedule, input: PlanInput): string {
  const { from, to } = span(schedule);
  const minutes = Math.max(COLUMN_MINUTES, to - from);
  const px = Math.min(4, 960 / minutes);
  const left = 180;
  const top = 56;
  const rowH = 32;
  const barH = 20;
  const list = rows(schedule, input);
  const width = Math.ceil(left + minutes * px + 40);
  const height = top + list.length * rowH + 64;
  const x = (t: number) => (left + (t - from) * px).toFixed(1);
  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Helvetica, Arial, sans-serif" font-size="12">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="16" y="24" font-size="16" font-weight="bold" fill="#222">${esc(schedule.title)} — serve ${clockAt(schedule.serveAt, 0)}</text>`,
  );
  for (let t = from; t <= to; t += 30) {
    out.push(
      `<line x1="${x(t)}" y1="${top - 8}" x2="${x(t)}" y2="${top + list.length * rowH}" stroke="#e3e3e3"/>`,
      `<text x="${x(t)}" y="${top - 12}" text-anchor="middle" fill="#555">${clockAt(schedule.serveAt, t)}</text>`,
    );
  }
  list.forEach((row, i) => {
    const y = top + i * rowH;
    if (i % 2 === 0) out.push(`<rect x="0" y="${y}" width="${width}" height="${rowH}" fill="#f7f7f7"/>`);
    out.push(`<text x="16" y="${y + rowH / 2 + 4}" fill="#222">${esc(row.name)}</text>`);
    const by = y + (rowH - barH) / 2;
    row.steps.forEach((s, j) => {
      const prev = row.steps[j - 1];
      if (prev && s.start > prev.end) {
        out.push(`<line x1="${x(prev.end)}" y1="${by + barH / 2}" x2="${x(s.start)}" y2="${by + barH / 2}" stroke="#999" stroke-dasharray="3 3"/>`);
      }
      const w = Math.max(1, (s.end - s.start) * px);
      const where = s.equipment === "oven" ? ` (oven ${(s.unit ?? 0) + 1}, ${s.ovenTempC}°C)` : s.equipment === "burner" ? ` (burner ${(s.unit ?? 0) + 1})` : "";
      const tip = `${s.label}${where} ${clockAt(schedule.serveAt, s.start)}-${clockAt(schedule.serveAt, s.end)}${s.cook ? ` — ${s.cook}` : ""}`;
      out.push(
        `<rect x="${x(s.start)}" y="${by}" width="${w.toFixed(1)}" height="${barH}" rx="3" fill="${COLORS[s.equipment]}"><title>${esc(tip)}</title></rect>`,
      );
      if (s.equipment === "oven" && s.ovenTempC !== undefined && w >= 40) {
        out.push(`<text x="${(Number(x(s.start)) + w / 2).toFixed(1)}" y="${by + barH / 2 + 4}" text-anchor="middle" fill="#fff" font-size="11">${s.ovenTempC}°C</text>`);
      }
    });
  });
  const sx = x(0);
  out.push(
    `<line x1="${sx}" y1="${top - 8}" x2="${sx}" y2="${top + list.length * rowH + 4}" stroke="#8e44ad" stroke-width="2" stroke-dasharray="6 4"/>`,
    `<text x="${sx}" y="${top + list.length * rowH + 18}" text-anchor="middle" fill="#8e44ad" font-weight="bold">Serve ${clockAt(schedule.serveAt, 0)}</text>`,
  );
  const ly = height - 18;
  (["oven", "burner", "counter", "none"] as Equipment[]).forEach((eq, i) => {
    const lx = 16 + i * 110;
    out.push(
      `<rect x="${lx}" y="${ly - 10}" width="14" height="12" rx="2" fill="${COLORS[eq]}"/>`,
      `<text x="${lx + 20}" y="${ly}" fill="#333">${eq === "none" ? "passive" : eq}</text>`,
    );
  });
  out.push("</svg>");
  return out.join("\n");
}
