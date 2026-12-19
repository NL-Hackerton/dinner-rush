// Wall-clock helpers. The engine works in integer minutes relative to a serve
// time; these functions convert at the edges while keeping the UTC offset of
// the serve time string, so output stays readable in the kitchen's time zone.

const OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

export function parseIso(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO-8601 time: ${iso}`);
  return ms;
}

/** UTC offset of an ISO string in minutes ("Z" or missing = 0). */
export function offsetMinutesOf(iso: string): number {
  const m = OFFSET_RE.exec(iso);
  if (!m || m[1].toUpperCase() === "Z") return 0;
  const s = m[1].replace(":", "");
  const sign = s[0] === "-" ? -1 : 1;
  return sign * (Number(s.slice(1, 3)) * 60 + Number(s.slice(3, 5)));
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function offsetSuffix(offsetMin: number): string {
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Formats an epoch-ms instant as ISO-8601 in the same offset as `likeIso`. */
export function formatIso(ms: number, likeIso: string): string {
  const offsetMin = offsetMinutesOf(likeIso);
  const rounded = Math.round(ms);
  const d = new Date(rounded + offsetMin * 60000);
  const millis = d.getUTCMilliseconds();
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  const frac = millis ? `.${pad(millis, 3)}` : "";
  const zone = /Z$/i.test(likeIso) ? "Z" : offsetSuffix(offsetMin);
  return `${date}T${time}${frac}${zone}`;
}

/** Minutes from `fromIso` to `toIso` (may be fractional). */
export function minutesBetween(fromIso: string, toIso: string): number {
  return (parseIso(toIso) - parseIso(fromIso)) / 60000;
}

/** `iso` moved by `minutes`, keeping its offset. */
export function shiftIso(iso: string, minutes: number): string {
  return formatIso(parseIso(iso) + minutes * 60000, iso);
}

/** Wall-clock "HH:MM" at `minutes` relative to `iso`, in its offset. */
export function clockAt(iso: string, minutes: number): string {
  const d = new Date(parseIso(iso) + minutes * 60000 + offsetMinutesOf(iso) * 60000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** "17:10 (T-50)" style label for a minute relative to the serve time. */
export function describeMinute(serveAt: string, minutes: number): string {
  const rel = minutes === 0 ? "T" : `T${minutes > 0 ? "+" : ""}${minutes}`;
  return `${clockAt(serveAt, minutes)} (${rel})`;
}
