// WebMCP tools for the alarm page: read-only views of what the list
// tab already shows (one-time alarms, recurring rules) and the labels
// of the command presets the form offers. Nothing here registers,
// edits or deletes an alarm.
//
// The tools reuse the page's own API call (`api`, which carries the
// owner session token or the share token) and its catalog; they never
// see the tokens themselves.
import {
  describeCommand,
  describeExceptions,
  describeWeekdays,
  formatApiTime,
  formatUntilDate,
  fromWireCommand,
} from "./builder.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_TEXT = 300;
const NOT_READY = "Not signed in. Sign in on the alarm page (or open a share link) first.";
// What a command that matches no catalog preset is called. The page
// would show such a command as its raw path (which can carry device
// ids and LAN hosts); the tools never return that path.
export const CUSTOM_COMMAND_LABEL = "カスタムコマンド";

const limitSchema = {
  type: "integer",
  minimum: 1,
  maximum: MAX_LIMIT,
  default: DEFAULT_LIMIT,
  description: `Maximum number of entries to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
};

export function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

function trim(text) {
  const s = typeof text === "string" ? text : String(text ?? "");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
}

// A display label for one stored command: the speaker / YouTube /
// preset label the page shows, or CUSTOM_COMMAND_LABEL when the page
// would fall back to the raw command path.
export function commandLabel(command, catalog) {
  const raw = fromWireCommand(command);
  const label = describeCommand(raw, catalog);
  if (label === raw || label === String(command ?? "")) return CUSTOM_COMMAND_LABEL;
  return trim(label);
}

function describeCommands(commands, catalog) {
  return (Array.isArray(commands) ? commands : []).map((c) => commandLabel(c, catalog));
}

// Run one read action through the page's API and return its payload,
// or { error } for every failure (not signed in, expired session,
// backend error, network error).
async function read(api, isReady, body) {
  if (!isReady()) return { error: NOT_READY };
  try {
    const res = await api(body);
    // Signed out (logout, expired share) while the call was in flight.
    if (!isReady()) return { error: NOT_READY };
    if (!res || !res.ok) {
      return { error: `alarm-gas returned an error: ${(res && res.error) || "unknown error"}` };
    }
    return res;
  } catch (err) {
    return { error: `Request failed: ${err && err.message ? err.message : String(err)}` };
  }
}

/**
 * Build the alarm page's WebMCP tools.
 * @param {object} deps
 * @param {(body: object) => Promise<object>} deps.api  the page's authenticated API call
 * @param {() => boolean} deps.isReady  true only while the page shows the signed-in
 *   view (owner session or a live share link); every tool returns { error } otherwise
 * @param {object} deps.catalog  the command catalog (CONFIG.COMMANDS)
 */
export function buildAlarmTools({ api, isReady, catalog }) {
  return [
    {
      name: "list_alarms",
      description:
        "List the one-time alarms currently registered, soonest first, with each alarm's time and a short label for each command it runs.",
      inputSchema: {
        type: "object",
        properties: { limit: limitSchema },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      async execute(input = {}) {
        const res = await read(api, isReady, { action: "list" });
        if (res.error) return res;
        const alarms = (Array.isArray(res.alarms) ? res.alarms : [])
          .filter((a) => a && typeof a === "object")
          .sort((a, b) => String(a.time).localeCompare(String(b.time)));
        const limit = clampLimit(input.limit);
        return {
          total: alarms.length,
          alarms: alarms.slice(0, limit).map((a) => ({
            time: String(a.time ?? ""),
            label: formatApiTime(a.time),
            commands: describeCommands(a.commands, catalog),
          })),
        };
      },
    },
    {
      name: "list_recurring_rules",
      description:
        "List the recurring alarm rules: time of day, weekdays (0=Sunday..6=Saturday), optional end date, skipped dates, and a short label for each command.",
      inputSchema: {
        type: "object",
        properties: { limit: limitSchema },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      async execute(input = {}) {
        const res = await read(api, isReady, { action: "list_rules" });
        if (res.error) return res;
        const rules = (Array.isArray(res.rules) ? res.rules : []).filter(
          (r) => r && typeof r === "object",
        );
        const limit = clampLimit(input.limit);
        return {
          total: rules.length,
          rules: rules.slice(0, limit).map((r) => ({
            id: String(r.id ?? ""),
            time: String(r.time ?? ""),
            weekdays: Array.isArray(r.weekdays) ? r.weekdays : [],
            weekdays_label: describeWeekdays(r.weekdays),
            until: r.until ? formatUntilDate(r.until) : null,
            exceptions: describeExceptions(r.exceptions) || null,
            commands: describeCommands(r.commands, catalog),
          })),
        };
      },
    },
    {
      name: "list_command_presets",
      description:
        "List the names of the speakers, YouTube targets, devices and device groups (with their preset buttons) that the alarm form can use. Returns labels only.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      async execute() {
        if (!isReady()) return { error: NOT_READY };
        const cat = catalog || {};
        const labels = (items) => (Array.isArray(items) ? items : []).map((i) => String(i?.label ?? ""));
        const withActions = (items) =>
          (Array.isArray(items) ? items : []).map((g) => ({
            label: String(g?.label ?? ""),
            actions: labels(g?.actions),
          }));
        return {
          speakers: labels(cat.speech),
          youtube_targets: labels(cat.youtube),
          devices: withActions(cat.devices),
          groups: withActions(cat.groups),
        };
      },
    },
  ];
}
