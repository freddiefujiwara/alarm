// WebMCP write tools for the alarm page: the same writes the signed-in
// screen makes (register / delete a one-time alarm, register / edit /
// delete a recurring rule, save a rule's skipped dates), sent through
// the page's own API call with the same alarm-gas actions.
//
// Commands are chosen by the labels list_command_presets returns
// (speaker, YouTube target, device + preset button); the tools never
// take or return a raw command path, a host or a token.
//
// Session rule: every call takes the page's current session (an opaque
// number that changes on every sign-in, sign-out, share-link switch or
// expiry), checks right before each request that it is still the same,
// and checks again after each await before it returns a result or lets
// the page refresh. A changed session ends the call with { error }.
import {
  MAX_COMMANDS,
  VOLUME_STEPS,
  buildSpeechCommand,
  buildYouTubeCommand,
  formatApiTime,
  fromWireCommand,
  speechTextWithTime,
  toApiDate,
  toApiTime,
  toWireCommand,
  withVolume,
} from "./builder.js";
import { commandLabel } from "./webmcpTools.js";

const NOT_SIGNED_IN = "Not signed in. Sign in on the alarm page (or open a share link) first.";
const SESSION_CHANGED =
  "The session changed or ended (sign-out, another share link, or expiry). Sign in on the page again.";
const CHANGED_DURING =
  "The session changed or ended while the request was running. The change may or may not have been saved; sign in again and check the list.";
const AUTH_EXPIRED = "The sign-in has expired. Sign in on the page again.";
const MAX_SPEECH_TEXT = 500;

const DEVICE_NOTE =
  "This operates real home devices: at the alarm time the chosen speakers speak, YouTube plays, or the chosen device presets run.";

class SessionError extends Error {
  constructor(message) {
    super(message);
    this.sessionError = true;
  }
}

const text = (value) => (typeof value === "string" ? value : "");

// "HH:MM" with a real hour and minute, else null.
function timeOf(value) {
  const m = /^(\d{2}):(\d{2})$/.exec(text(value).trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1]}:${m[2]}`;
}

// "YYYY-MM-DD" that is a real calendar date -> "YYYYMMDD", else null.
function dateKeyOf(value) {
  const s = text(value).trim();
  const key = toApiDate(s);
  if (!key) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s) ? key : null;
}

function weekdaysOf(value) {
  if (!Array.isArray(value) || !value.length) return null;
  if (!value.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return null;
  return [...new Set(value)].sort((a, b) => a - b);
}

function exceptionsOf(value) {
  if (!Array.isArray(value)) return null;
  const keys = value.map(dateKeyOf);
  if (keys.some((k) => k === null)) return null;
  return [...new Set(keys)].sort();
}

// A stored rule's skipped dates ("YYYYMMDD" keys), as the edit form
// loads them.
function storedExceptions(rule) {
  const list = Array.isArray(rule.exceptions) ? rule.exceptions : [];
  return [...new Set(list.filter((d) => typeof d === "string" && /^\d{8}$/.test(d)))].sort();
}

function volumeOf(value) {
  if (value === undefined || value === null) return { volume: null };
  if (!VOLUME_STEPS.includes(value)) {
    return { error: `volume must be one of ${VOLUME_STEPS.join(", ")}.` };
  }
  return { volume: value };
}

const findByLabel = (items, label) =>
  (Array.isArray(items) ? items : []).find((i) => i && i.label === label);

// The command list the form would build from these choices, in path
// form, or { error }. `time` is "HH:MM": speech is prefixed with it
// the same way the form does.
export function resolveCommands(specs, time, catalog) {
  if (!Array.isArray(specs) || !specs.length) {
    return { error: "commands is required: give at least one command." };
  }
  const cat = catalog || {};
  const out = [];
  for (const [i, spec] of specs.entries()) {
    const where = `commands[${i}]`;
    if (!spec || typeof spec !== "object") return { error: `${where} must be an object.` };
    if (spec.kind === "speech") {
      const speakers = Array.isArray(spec.speakers) ? spec.speakers : [];
      if (!speakers.length) return { error: `${where}.speakers needs at least one speaker name.` };
      const spoken = text(spec.text).trim();
      if (spoken.length > MAX_SPEECH_TEXT) {
        return { error: `${where}.text is too long (max ${MAX_SPEECH_TEXT} characters).` };
      }
      const { volume, error } = volumeOf(spec.volume);
      if (error) return { error: `${where}: ${error}` };
      // One command per speaker, in catalog order, like the form.
      const picked = [];
      for (const name of speakers) {
        const index = (cat.speech || []).findIndex((s) => s && s.label === name);
        if (index < 0) return { error: `${where}: unknown speaker "${text(name)}". See list_command_presets.` };
        if (!picked.includes(index)) picked.push(index);
      }
      picked.sort((a, b) => a - b);
      const words = speechTextWithTime(time, spoken);
      for (const index of picked) {
        const prefix = cat.speech[index].prefix;
        out.push(buildSpeechCommand(volume === null ? prefix : withVolume(prefix, volume), words));
      }
    } else if (spec.kind === "youtube") {
      const target = findByLabel(cat.youtube, spec.target);
      if (!target) return { error: `${where}: unknown YouTube target "${text(spec.target)}". See list_command_presets.` };
      const { volume, error } = volumeOf(spec.volume);
      if (error) return { error: `${where}: ${error}` };
      const prefix = volume === null ? target.prefix : withVolume(target.prefix, volume);
      const cmd = buildYouTubeCommand(prefix, text(spec.url).trim());
      if (!cmd) return { error: `${where}.url must be a YouTube video URL.` };
      out.push(cmd);
    } else if (spec.kind === "preset") {
      const group = findByLabel([...(cat.devices || []), ...(cat.groups || [])], spec.device);
      if (!group) return { error: `${where}: unknown device or group "${text(spec.device)}". See list_command_presets.` };
      const action = findByLabel(group.actions, spec.action);
      const cmds = action && Array.isArray(action.commands) ? action.commands : [];
      if (!cmds.length) return { error: `${where}: "${text(spec.device)}" has no preset "${text(spec.action)}".` };
      out.push(...cmds);
    } else {
      return { error: `${where}.kind must be "speech", "youtube" or "preset".` };
    }
  }
  if (out.length > MAX_COMMANDS) {
    return { error: `Too many commands (${out.length}); the maximum is ${MAX_COMMANDS}.` };
  }
  return { commands: out };
}

const commandsSchema = {
  type: "array",
  minItems: 1,
  description:
    `What runs at the alarm time, by the names list_command_presets returns (at most ${MAX_COMMANDS} commands in all). ` +
    'Each item is one of: { "kind": "speech", "speakers": [speaker names], "text": what to say (the time is said first), "volume"?: 0-100 in steps of 10 }, ' +
    '{ "kind": "youtube", "target": YouTube target name, "url": YouTube video URL, "volume"?: 0-100 in steps of 10 }, ' +
    '{ "kind": "preset", "device": device or group name, "action": preset button name }.',
  items: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["speech", "youtube", "preset"] },
      speakers: { type: "array", items: { type: "string" } },
      text: { type: "string" },
      volume: { type: "integer", enum: VOLUME_STEPS },
      target: { type: "string" },
      url: { type: "string" },
      device: { type: "string" },
      action: { type: "string" },
    },
    required: ["kind"],
  },
};
const timeSchema = { type: "string", description: "Time of day as HH:MM (24-hour)." };
const weekdaysSchema = {
  type: "array",
  items: { type: "integer", minimum: 0, maximum: 6 },
  description: "Weekdays it fires on, 0=Sunday .. 6=Saturday. At least one.",
};
const exceptionsSchema = {
  type: "array",
  items: { type: "string" },
  description: "Dates it skips, each YYYY-MM-DD.",
};
const ruleIdSchema = { type: "string", description: "Rule id from list_recurring_rules." };

/**
 * Build the alarm page's WebMCP write tools.
 * @param {object} deps
 * @param {(body: object) => Promise<object>} deps.api  the page's authenticated API call
 * @param {() => (number|null)} deps.session  the page's current session (an opaque
 *   number), or null when not signed in, signed in with a session that is not the
 *   one saved on this device / in the address, or expired
 * @param {object} deps.catalog  the command catalog (CONFIG.COMMANDS)
 * @param {(res: object) => boolean} [deps.onAuthError]  lets the page react to a
 *   dead session the way the screen does; true when it was one
 * @param {(what: "alarms"|"rules") => void} [deps.refresh]  reload what the list
 *   shows, the way the screen does after the same write
 */
export function buildAlarmWriteTools({ api, session, catalog, onAuthError, refresh }) {
  // One request as `epoch`: checked right before it goes out and again
  // after it comes back, before anything is returned or shown.
  async function send(epoch, body) {
    if (session() !== epoch) throw new SessionError(SESSION_CHANGED);
    const res = await api(body);
    if (session() !== epoch) throw new SessionError(CHANGED_DURING);
    if (onAuthError && onAuthError(res)) throw new SessionError(AUTH_EXPIRED);
    if (!res || !res.ok) {
      throw new Error(`alarm-gas returned an error: ${(res && res.error) || "unknown error"}`);
    }
    return res;
  }

  function failure(err, what) {
    if (err && err.sessionError) return { error: err.message };
    return { error: `Could not ${what}: ${err && err.message ? err.message : String(err)}` };
  }

  function after(epoch, what) {
    if (refresh && session() === epoch) refresh(what);
  }

  const labels = (commands) => commands.map((c) => commandLabel(c, catalog));

  function describeRule(rule) {
    return {
      id: text(rule && rule.id),
      time: text(rule && rule.time),
      weekdays: Array.isArray(rule && rule.weekdays) ? rule.weekdays : [],
      until: text(rule && rule.until) || null,
      exceptions: Array.isArray(rule && rule.exceptions) ? rule.exceptions : [],
    };
  }

  // Start of every tool: the session to act as, or { error }.
  function begin() {
    const epoch = session();
    return epoch === null || epoch === undefined ? { error: NOT_SIGNED_IN } : { epoch };
  }

  return [
    {
      name: "add_alarm",
      description:
        `Register a one-time alarm as the signed-in user, like the form's 登録する button. ${DEVICE_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          date: { type: "string", description: "Date as YYYY-MM-DD." },
          time: timeSchema,
          commands: commandsSchema,
        },
        required: ["date", "time", "commands"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const time = timeOf(input.time);
        if (!time) return { error: "time must be HH:MM (24-hour)." };
        if (!dateKeyOf(input.date)) return { error: "date must be a date like 2026-12-31." };
        const apiTime = toApiTime(text(input.date).trim(), time);
        const resolved = resolveCommands(input.commands, time, catalog);
        if (resolved.error) return resolved;
        try {
          const res = await send(epoch, {
            action: "set",
            time: apiTime,
            commands: resolved.commands.map(toWireCommand),
          });
          after(epoch, "alarms");
          const saved = text(res.time) || apiTime;
          return { ok: true, time: saved, label: formatApiTime(saved), commands: labels(resolved.commands) };
        } catch (err) {
          return failure(err, "register the alarm");
        }
      },
    },
    {
      name: "delete_alarm",
      description:
        "Delete a one-time alarm as the signed-in user, like its 削除 button. This cannot be undone.",
      inputSchema: {
        type: "object",
        properties: {
          time: { type: "string", description: 'The alarm\'s time key from list_alarms, like "20261224-06:30".' },
        },
        required: ["time"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const time = text(input.time).trim();
        if (!/^\d{8}-\d{2}:\d{2}$/.test(time)) {
          return { error: 'time must be the time key from list_alarms, like "20261224-06:30".' };
        }
        try {
          await send(epoch, { action: "delete", time });
          after(epoch, "alarms");
          return { ok: true, deleted: time, label: formatApiTime(time) };
        } catch (err) {
          return failure(err, "delete the alarm");
        }
      },
    },
    {
      name: "add_recurring_rule",
      description:
        `Register a recurring alarm rule as the signed-in user, like the form's 繰り返し mode. ${DEVICE_NOTE}`,
      inputSchema: {
        type: "object",
        properties: {
          time: timeSchema,
          weekdays: { ...weekdaysSchema, description: `${weekdaysSchema.description} Default: every day.` },
          until: { type: "string", description: "Last date it runs, YYYY-MM-DD. Leave out for no end." },
          exceptions: exceptionsSchema,
          commands: commandsSchema,
        },
        required: ["time", "commands"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const time = timeOf(input.time);
        if (!time) return { error: "time must be HH:MM (24-hour)." };
        const weekdays = input.weekdays === undefined ? [0, 1, 2, 3, 4, 5, 6] : weekdaysOf(input.weekdays);
        if (!weekdays) return { error: "weekdays must be a non-empty list of 0 (Sunday) .. 6 (Saturday)." };
        const body = { action: "set_rule", time, weekdays };
        if (input.until !== undefined && input.until !== "") {
          const until = dateKeyOf(input.until);
          if (!until) return { error: "until must be a date like 2026-12-31." };
          body.until = until;
        }
        if (input.exceptions !== undefined) {
          const exceptions = exceptionsOf(input.exceptions);
          if (!exceptions) return { error: "exceptions must be a list of dates like 2026-12-31." };
          if (exceptions.length) body.exceptions = exceptions;
        }
        const resolved = resolveCommands(input.commands, time, catalog);
        if (resolved.error) return resolved;
        body.commands = resolved.commands.map(toWireCommand);
        try {
          const res = await send(epoch, body);
          after(epoch, "rules");
          return { ok: true, rule: describeRule(res.rule), commands: labels(resolved.commands) };
        } catch (err) {
          return failure(err, "register the rule");
        }
      },
    },
    {
      name: "update_recurring_rule",
      description:
        "Change a recurring alarm rule as the signed-in user, like its 編集 button. Fields you leave out stay as they are " +
        "(leaving out commands keeps the rule's current commands, custom ones included). " +
        DEVICE_NOTE,
      inputSchema: {
        type: "object",
        properties: {
          id: ruleIdSchema,
          time: timeSchema,
          weekdays: weekdaysSchema,
          until: { type: "string", description: 'Last date it runs, YYYY-MM-DD, or "" for no end.' },
          exceptions: { ...exceptionsSchema, description: "Dates it skips, each YYYY-MM-DD. Replaces the current list; [] clears it." },
          commands: { ...commandsSchema, description: `Replaces every command of the rule. ${commandsSchema.description}` },
        },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const id = text(input.id).trim();
        if (!id) return { error: "id is required (from list_recurring_rules)." };
        const changes = ["time", "weekdays", "until", "exceptions", "commands"].filter(
          (k) => input[k] !== undefined,
        );
        if (!changes.length) return { error: "Give at least one of time, weekdays, until, exceptions or commands." };
        let time = null;
        if (input.time !== undefined) {
          time = timeOf(input.time);
          if (!time) return { error: "time must be HH:MM (24-hour)." };
        }
        let weekdays = null;
        if (input.weekdays !== undefined) {
          weekdays = weekdaysOf(input.weekdays);
          if (!weekdays) return { error: "weekdays must be a non-empty list of 0 (Sunday) .. 6 (Saturday)." };
        }
        let until = null;
        if (input.until !== undefined) {
          until = input.until === "" ? "" : dateKeyOf(input.until);
          if (until === null) return { error: 'until must be a date like 2026-12-31, or "" for no end.' };
        }
        let exceptions = null;
        if (input.exceptions !== undefined) {
          exceptions = exceptionsOf(input.exceptions);
          if (!exceptions) return { error: "exceptions must be a list of dates like 2026-12-31." };
        }
        try {
          // The edit form starts from the rule as stored; so does this.
          const listed = await send(epoch, { action: "list_rules" });
          const rule = (Array.isArray(listed.rules) ? listed.rules : []).find(
            (r) => r && typeof r === "object" && String(r.id) === id,
          );
          if (!rule) return { error: `No recurring rule with id "${id}". See list_recurring_rules.` };
          const finalTime = time || text(rule.time);
          let commands;
          if (input.commands !== undefined) {
            const resolved = resolveCommands(input.commands, finalTime, catalog);
            if (resolved.error) return resolved;
            commands = resolved.commands;
          } else {
            commands = (Array.isArray(rule.commands) ? rule.commands : []).map(fromWireCommand);
          }
          if (!commands.length) return { error: "The rule has no commands; give commands." };
          const body = {
            action: "update_rule",
            id,
            time: finalTime,
            weekdays: weekdays || weekdaysOf(rule.weekdays) || [0, 1, 2, 3, 4, 5, 6],
            until: until !== null ? until : text(rule.until),
            exceptions: exceptions || storedExceptions(rule),
            commands: commands.map(toWireCommand),
          };
          const res = await send(epoch, body);
          after(epoch, "rules");
          return { ok: true, rule: describeRule(res.rule), changed: changes, commands: labels(commands) };
        } catch (err) {
          return failure(err, "update the rule");
        }
      },
    },
    {
      name: "set_rule_exceptions",
      description:
        "Replace the dates a recurring rule skips, as the signed-in user, like the rule's 除外日 editor and its 保存 button.",
      inputSchema: {
        type: "object",
        properties: {
          id: ruleIdSchema,
          exceptions: { ...exceptionsSchema, description: "The full list of dates to skip, each YYYY-MM-DD. [] clears it." },
        },
        required: ["id", "exceptions"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const id = text(input.id).trim();
        if (!id) return { error: "id is required (from list_recurring_rules)." };
        const exceptions = exceptionsOf(input.exceptions);
        if (!exceptions) return { error: "exceptions must be a list of dates like 2026-12-31." };
        try {
          await send(epoch, { action: "set_rule_exceptions", id, exceptions });
          after(epoch, "rules");
          return { ok: true, id, exceptions };
        } catch (err) {
          return failure(err, "save the skipped dates");
        }
      },
    },
    {
      name: "delete_recurring_rule",
      description:
        "Delete a recurring alarm rule as the signed-in user, like its 削除 button. This cannot be undone.",
      inputSchema: {
        type: "object",
        properties: { id: ruleIdSchema },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      async execute(input = {}) {
        const { epoch, error } = begin();
        if (error) return { error };
        const id = text(input.id).trim();
        if (!id) return { error: "id is required (from list_recurring_rules)." };
        try {
          await send(epoch, { action: "delete_rule", id });
          after(epoch, "rules");
          return { ok: true, deleted: id };
        } catch (err) {
          return failure(err, "delete the rule");
        }
      },
    },
  ];
}
