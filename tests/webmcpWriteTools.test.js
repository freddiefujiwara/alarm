import { describe, it, expect, vi } from "vitest";
import { buildAlarmWriteTools, resolveCommands } from "../src/webmcpWriteTools.js";

// All network is mocked: `api` is a vi.fn and never reaches alarm-gas
// or any device.
const catalog = {
  speech: [
    { id: "tatami", label: "Tatami", prefix: "/speak/-h/192.0.2.1/-v/60/-s/" },
    { id: "nest", label: "Nest", prefix: "/speak/-h/192.0.2.9/-v/40/-s/" },
  ],
  youtube: [{ id: "tv", label: "TV", prefix: "/youtube-play/-h/192.0.2.2/-v/10/-i/" }],
  devices: [
    { id: "fan", label: "Fan", actions: [{ label: "Off", commands: ["/fan/turnOff"] }] },
  ],
  groups: [{ id: "all", label: "All", actions: [{ label: "All off", commands: ["/hue/off", "/lamp/off"] }] }],
};

const SECRET_HOSTS = /192\.0\.2\.|speak|youtube-play|\/fan\/|hue|lamp|token/;

function setup({ apiImpl = async () => ({ ok: true }), epoch = 1 } = {}) {
  const state = { epoch };
  const api = vi.fn(apiImpl);
  const onAuthError = vi.fn((res) => Boolean(res && res.error === "session expired or invalid"));
  const refresh = vi.fn();
  const list = buildAlarmWriteTools({
    api,
    session: () => state.epoch,
    catalog,
    onAuthError,
    refresh,
  });
  const byName = Object.fromEntries(list.map((t) => [t.name, t]));
  return { api, state, onAuthError, refresh, list, byName };
}

const speech = { kind: "speech", speakers: ["Tatami"], text: "起きて" };

const validInputs = {
  add_alarm: { date: "2026-12-24", time: "06:30", commands: [speech] },
  delete_alarm: { time: "20261224-06:30" },
  add_recurring_rule: { time: "06:00", commands: [speech] },
  update_recurring_rule: { id: "r1", time: "07:00" },
  set_rule_exceptions: { id: "r1", exceptions: ["2026-12-31"] },
  delete_recurring_rule: { id: "r1" },
};

const storedRule = {
  id: "r1",
  time: "06:00",
  weekdays: [1, 2, 3, 4, 5],
  until: "20270131",
  exceptions: ["20261231", "bad"],
  commands: ["custom -d SECRET -c on", "speak -h 192.0.2.1 -v 60 -s x"],
};

describe("alarm WebMCP write tools", () => {
  it("are write tools with object schemas; deletes are destructive; device writes say so", () => {
    const { list } = setup();
    expect(list.map((t) => t.name)).toEqual(Object.keys(validInputs));
    for (const t of list) {
      expect(t.annotations.readOnlyHint).toBe(false);
      expect(t.inputSchema.type).toBe("object");
    }
    const destructive = list.filter((t) => t.annotations.destructiveHint).map((t) => t.name);
    expect(destructive).toEqual(["delete_alarm", "delete_recurring_rule"]);
    for (const name of ["add_alarm", "add_recurring_rule", "update_recurring_rule"]) {
      expect(list.find((t) => t.name === name).description).toMatch(/operates real home devices/);
    }
    for (const name of destructive) {
      expect(list.find((t) => t.name === name).description).toMatch(/cannot be undone/);
    }
  });

  it("refuse to do anything when not signed in", async () => {
    const { api, state, byName } = setup();
    state.epoch = null;
    for (const [name, input] of Object.entries(validInputs)) {
      expect((await byName[name].execute(input)).error).toMatch(/Not signed in/);
    }
    expect(api).not.toHaveBeenCalled();
  });

  it("send nothing when the session switched between the start and the request", async () => {
    const { api, state, byName } = setup();
    // The session reads 1 at the start of the call, then 2 when the
    // request is about to go out (another share link, sign-out...).
    for (const [name, input] of Object.entries(validInputs)) {
      let reads = 0;
      const session = () => (reads++ === 0 ? 1 : 2);
      const tools = buildAlarmWriteTools({ api, session, catalog });
      const tool = tools.find((t) => t.name === name);
      expect((await tool.execute(input)).error).toMatch(/session changed or ended/);
    }
    expect(api).not.toHaveBeenCalled();
    expect(state.epoch).toBe(1);
  });

  it("do not return or refresh when the session changed during the request", async () => {
    for (const [name, input] of Object.entries(validInputs)) {
      const { api, state, refresh, onAuthError, byName } = setup({
        apiImpl: async (body) => {
          state.epoch = 2;
          return body.action === "list_rules"
            ? { ok: true, rules: [storedRule] }
            : { ok: true, time: "20261224-06:30", rule: storedRule };
        },
      });
      const out = await byName[name].execute(input);
      expect(out.ok).toBeUndefined();
      expect(out.error).toMatch(/changed or ended while the request was running/);
      expect(api).toHaveBeenCalledTimes(1);
      expect(refresh).not.toHaveBeenCalled();
      expect(onAuthError).not.toHaveBeenCalled();
    }
  });

  it("let the page end a dead session and report it", async () => {
    const { byName, onAuthError, refresh } = setup({
      apiImpl: async () => ({ ok: false, error: "session expired or invalid" }),
    });
    const out = await byName.delete_alarm.execute(validInputs.delete_alarm);
    expect(out.error).toMatch(/expired/);
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("report backend and network errors", async () => {
    const { byName } = setup({ apiImpl: async () => ({ ok: false, error: "past time" }) });
    expect((await byName.add_alarm.execute(validInputs.add_alarm)).error).toBe(
      "Could not register the alarm: alarm-gas returned an error: past time",
    );
    const { byName: b2 } = setup({
      apiImpl: async () => {
        throw new Error("offline");
      },
    });
    expect((await b2.delete_recurring_rule.execute({ id: "r1" })).error).toBe(
      "Could not delete the rule: offline",
    );
  });

  it("add_alarm sends the set action with wire commands and returns labels only", async () => {
    const { api, refresh, byName } = setup({
      apiImpl: async () => ({ ok: true, time: "20261224-06:30" }),
    });
    const out = await byName.add_alarm.execute({
      date: "2026-12-24",
      time: "06:30",
      commands: [
        { ...speech, speakers: ["Nest", "Tatami"], volume: 30 },
        { kind: "youtube", target: "TV", url: "https://youtu.be/abc123" },
        { kind: "preset", device: "All", action: "All off" },
      ],
    });
    const body = api.mock.calls[0][0];
    expect(body.action).toBe("set");
    expect(body.time).toBe("20261224-06:30");
    expect(body.commands).toEqual([
      `speak -h 192.0.2.1 -v 30 -s ${encodeURIComponent("6時30分です。起きて")}`,
      `speak -h 192.0.2.9 -v 30 -s ${encodeURIComponent("6時30分です。起きて")}`,
      "youtube-play -h 192.0.2.2 -v 10 -i abc123",
      "hue off",
      "lamp off",
    ]);
    expect(out).toEqual({
      ok: true,
      time: "20261224-06:30",
      label: "12/24 06:30",
      commands: [
        "発話（Tatami・音量30）: 6時30分です。起きて",
        "発話（Nest・音量30）: 6時30分です。起きて",
        "YouTube（TV・音量10）: abc123",
        "All All off",
        "All All off",
      ],
    });
    expect(JSON.stringify(out)).not.toMatch(SECRET_HOSTS);
    expect(refresh).toHaveBeenCalledWith("alarms");
  });

  it("add_alarm validates its input before any request", async () => {
    const { api, byName } = setup();
    const bad = [
      [{ ...validInputs.add_alarm, time: "25:00" }, /time must be/],
      [{ ...validInputs.add_alarm, date: "2026-02-30" }, /date must be/],
      [{ ...validInputs.add_alarm, date: undefined }, /date must be/],
      [{ ...validInputs.add_alarm, commands: [] }, /commands is required/],
      [{ ...validInputs.add_alarm, commands: [null] }, /must be an object/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "raw", path: "/x" }] }, /kind must be/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "speech", speakers: [] }] }, /at least one speaker/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "speech", speakers: ["Kitchen"] }] }, /unknown speaker/],
      [{ ...validInputs.add_alarm, commands: [{ ...speech, volume: 35 }] }, /volume must be one of/],
      [{ ...validInputs.add_alarm, commands: [{ ...speech, text: "あ".repeat(501) }] }, /too long/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "youtube", target: "Radio", url: "https://youtu.be/a" }] }, /unknown YouTube target/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "youtube", target: "TV", url: "https://example.com/" }] }, /YouTube video URL/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "youtube", target: "TV", url: "https://youtu.be/a", volume: 7 }] }, /volume/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "preset", device: "Lamp", action: "On" }] }, /unknown device or group/],
      [{ ...validInputs.add_alarm, commands: [{ kind: "preset", device: "Fan", action: "On" }] }, /has no preset/],
      [{ ...validInputs.add_alarm, commands: Array(6).fill({ kind: "preset", device: "All", action: "All off" }) }, /Too many commands/],
    ];
    for (const [input, message] of bad) {
      expect((await byName.add_alarm.execute(input)).error).toMatch(message);
    }
    expect(api).not.toHaveBeenCalled();
  });

  it("speech without text uses the form's nudge and the catalog volume", () => {
    const out = resolveCommands([{ kind: "speech", speakers: ["Tatami", "Tatami"] }], "07:00", catalog);
    expect(out.commands).toHaveLength(1);
    expect(decodeURIComponent(out.commands[0])).toMatch(/^\/speak\/-h\/192\.0\.2\.1\/-v\/60\/-s\/7時ちょうどです。時間ですよ/);
  });

  it("delete_alarm sends the time key and validates it", async () => {
    const { api, refresh, byName } = setup();
    expect((await byName.delete_alarm.execute({ time: "12/24 06:30" })).error).toMatch(/time key/);
    expect(api).not.toHaveBeenCalled();
    expect(await byName.delete_alarm.execute({ time: "20261224-06:30" })).toEqual({
      ok: true,
      deleted: "20261224-06:30",
      label: "12/24 06:30",
    });
    expect(api).toHaveBeenCalledWith({ action: "delete", time: "20261224-06:30" });
    expect(refresh).toHaveBeenCalledWith("alarms");
  });

  it("add_recurring_rule sends set_rule with defaults and optional fields", async () => {
    const rule = { id: "r9", time: "06:00", weekdays: [1, 2], until: "20270131", exceptions: ["20261231"] };
    const { api, refresh, byName } = setup({ apiImpl: async () => ({ ok: true, rule }) });
    await byName.add_recurring_rule.execute({ time: "06:00", commands: [speech] });
    expect(api.mock.calls[0][0]).toMatchObject({ action: "set_rule", time: "06:00", weekdays: [0, 1, 2, 3, 4, 5, 6] });
    expect(api.mock.calls[0][0]).not.toHaveProperty("until");
    expect(api.mock.calls[0][0]).not.toHaveProperty("exceptions");
    const out = await byName.add_recurring_rule.execute({
      time: "06:00",
      weekdays: [2, 1, 2],
      until: "2027-01-31",
      exceptions: ["2026-12-31", "2026-12-31"],
      commands: [{ kind: "preset", device: "Fan", action: "Off" }],
    });
    expect(api.mock.calls[1][0]).toEqual({
      action: "set_rule",
      time: "06:00",
      weekdays: [1, 2],
      until: "20270131",
      exceptions: ["20261231"],
      commands: ["fan turnOff"],
    });
    expect(out).toEqual({ ok: true, rule: { ...rule }, commands: ["Fan Off"] });
    expect(refresh).toHaveBeenCalledWith("rules");
  });

  it("add_recurring_rule validates its input", async () => {
    const { api, byName } = setup();
    const base = validInputs.add_recurring_rule;
    expect((await byName.add_recurring_rule.execute({ ...base, time: "6:00" })).error).toMatch(/time/);
    expect((await byName.add_recurring_rule.execute({ ...base, weekdays: [] })).error).toMatch(/weekdays/);
    expect((await byName.add_recurring_rule.execute({ ...base, weekdays: [7] })).error).toMatch(/weekdays/);
    expect((await byName.add_recurring_rule.execute({ ...base, until: "tomorrow" })).error).toMatch(/until/);
    expect((await byName.add_recurring_rule.execute({ ...base, exceptions: "2026-12-31" })).error).toMatch(/exceptions/);
    expect((await byName.add_recurring_rule.execute({ ...base, exceptions: ["20261231"] })).error).toMatch(/exceptions/);
    expect((await byName.add_recurring_rule.execute({ ...base, commands: undefined })).error).toMatch(/commands/);
    expect(api).not.toHaveBeenCalled();
  });

  it("update_recurring_rule starts from the stored rule and keeps what is left out", async () => {
    const { api, refresh, byName } = setup({
      apiImpl: async (body) =>
        body.action === "list_rules"
          ? { ok: true, rules: [null, storedRule] }
          : { ok: true, rule: { ...storedRule, time: "07:00" } },
    });
    const out = await byName.update_recurring_rule.execute({ id: "r1", time: "07:00" });
    expect(api.mock.calls[0][0]).toEqual({ action: "list_rules" });
    expect(api.mock.calls[1][0]).toEqual({
      action: "update_rule",
      id: "r1",
      time: "07:00",
      weekdays: [1, 2, 3, 4, 5],
      until: "20270131",
      exceptions: ["20261231"],
      commands: ["custom -d SECRET -c on", "speak -h 192.0.2.1 -v 60 -s x"],
    });
    expect(out.ok).toBe(true);
    expect(out.changed).toEqual(["time"]);
    expect(out.commands).toEqual(["カスタムコマンド", "発話（Tatami・音量60）: x"]);
    expect(JSON.stringify(out)).not.toMatch(/SECRET|192\.0\.2/);
    expect(refresh).toHaveBeenCalledWith("rules");
  });

  it("update_recurring_rule replaces fields it is given and clears until with an empty string", async () => {
    const { api, byName } = setup({
      apiImpl: async (body) =>
        body.action === "list_rules" ? { ok: true, rules: [storedRule] } : { ok: true, rule: storedRule },
    });
    await byName.update_recurring_rule.execute({
      id: "r1",
      weekdays: [0, 6],
      until: "",
      exceptions: [],
      commands: [{ kind: "preset", device: "Fan", action: "Off" }],
    });
    expect(api.mock.calls[1][0]).toEqual({
      action: "update_rule",
      id: "r1",
      time: "06:00",
      weekdays: [0, 6],
      until: "",
      exceptions: [],
      commands: ["fan turnOff"],
    });
  });

  it("update_recurring_rule validates input and reports an unknown rule", async () => {
    const { api, byName } = setup({ apiImpl: async () => ({ ok: true, rules: [storedRule] }) });
    const tool = byName.update_recurring_rule;
    expect((await tool.execute({ time: "07:00" })).error).toMatch(/id is required/);
    expect((await tool.execute({ id: "r1" })).error).toMatch(/at least one/);
    expect((await tool.execute({ id: "r1", time: "x" })).error).toMatch(/time/);
    expect((await tool.execute({ id: "r1", weekdays: [9] })).error).toMatch(/weekdays/);
    expect((await tool.execute({ id: "r1", until: "2026/12/31" })).error).toMatch(/until/);
    expect((await tool.execute({ id: "r1", exceptions: ["x"] })).error).toMatch(/exceptions/);
    expect(api).not.toHaveBeenCalled();
    expect((await tool.execute({ id: "r1", commands: [{ kind: "nope" }] })).error).toMatch(/kind/);
    expect((await tool.execute({ id: "zz", time: "07:00" })).error).toMatch(/No recurring rule/);
    // Only the list read went out; no update was sent.
    expect(api.mock.calls.every(([body]) => body.action === "list_rules")).toBe(true);
  });

  it("update_recurring_rule checks the session again before the update", async () => {
    const api = vi.fn(async () => ({ ok: true, rules: [storedRule] }));
    // Reads 1-3 (start, before and after the list read) see the session;
    // a sign-out happens before the update would go out.
    let calls = 0;
    const session = () => (calls++ < 3 ? 1 : null);
    const tools = buildAlarmWriteTools({ api, session, catalog });
    const out = await tools.find((t) => t.name === "update_recurring_rule").execute({ id: "r1", time: "07:00" });
    expect(out.error).toMatch(/session changed or ended/);
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0].action).toBe("list_rules");
  });

  it("set_rule_exceptions sends the full sorted list", async () => {
    const { api, refresh, byName } = setup();
    expect((await byName.set_rule_exceptions.execute({ id: "r1" })).error).toMatch(/exceptions/);
    expect((await byName.set_rule_exceptions.execute({ exceptions: [] })).error).toMatch(/id is required/);
    expect(api).not.toHaveBeenCalled();
    const out = await byName.set_rule_exceptions.execute({ id: "r1", exceptions: ["2027-01-01", "2026-12-31"] });
    expect(api).toHaveBeenCalledWith({ action: "set_rule_exceptions", id: "r1", exceptions: ["20261231", "20270101"] });
    expect(out).toEqual({ ok: true, id: "r1", exceptions: ["20261231", "20270101"] });
    expect(refresh).toHaveBeenCalledWith("rules");
  });

  it("delete_recurring_rule sends delete_rule", async () => {
    const { api, refresh, byName } = setup();
    expect((await byName.delete_recurring_rule.execute({ id: " " })).error).toMatch(/id is required/);
    expect(await byName.delete_recurring_rule.execute({ id: "r1" })).toEqual({ ok: true, deleted: "r1" });
    expect(api).toHaveBeenCalledWith({ action: "delete_rule", id: "r1" });
    expect(refresh).toHaveBeenCalledWith("rules");
  });
});
