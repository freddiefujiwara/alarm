import { describe, it, expect, vi } from "vitest";
import { buildAlarmTools, clampLimit, commandLabel, CUSTOM_COMMAND_LABEL } from "../src/webmcpTools.js";
import { registerWebMcpTools } from "../src/webmcp.js";

const catalog = {
  speech: [{ id: "tatami", label: "Tatami", prefix: "/speak/-h/192.0.2.1/-v/60/-s/" }],
  youtube: [{ id: "tv", label: "TV", prefix: "/youtube-play/-h/192.0.2.2/-v/10/-i/" }],
  devices: [
    { id: "fan", label: "Fan", actions: [{ label: "Off", commands: ["/fan/turnOff"] }] },
  ],
  groups: [{ id: "all", label: "All off", actions: [{ label: "All off", commands: ["/hue/off"] }] }],
};

function tools(apiImpl, ready = true) {
  const api = vi.fn(apiImpl);
  const list = buildAlarmTools({ api, isReady: () => ready, catalog });
  const byName = Object.fromEntries(list.map((t) => [t.name, t]));
  return { api, list, byName };
}

describe("alarm WebMCP tools", () => {
  it("are all read-only, snake_case, with an object input schema", () => {
    const { list } = tools(async () => ({ ok: true }));
    expect(list.map((t) => t.name)).toEqual([
      "list_alarms",
      "list_recurring_rules",
      "list_command_presets",
    ]);
    for (const t of list) {
      expect(t.name).toMatch(/^[a-z_]+$/);
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.inputSchema.type).toBe("object");
      expect(typeof t.description).toBe("string");
    }
  });

  it("register all tools with a fake model context", () => {
    const calls = [];
    const mc = { registerTool: (tool) => calls.push(tool.name) };
    const { list } = tools(async () => ({ ok: true }));
    registerWebMcpTools(list, { scope: { document: { modelContext: mc } } });
    expect(calls).toEqual(list.map((t) => t.name));
  });

  it("list_alarms returns sorted alarms with described commands, limited", async () => {
    const { api, byName } = tools(async () => ({
      ok: true,
      alarms: [
        { time: "20261225-07:00", commands: ["fan turnOff"] },
        null,
        { time: "20261224-06:30", commands: ["speak -h 192.0.2.1 -v 60 -s %E8%B5%B7%E3%81%8D%E3%81%A6"] },
      ],
    }));
    const out = await byName.list_alarms.execute({ limit: 1 });
    expect(api).toHaveBeenCalledWith({ action: "list" });
    expect(out).toEqual({
      total: 2,
      alarms: [
        { time: "20261224-06:30", label: "12/24 06:30", commands: ["発話（Tatami・音量60）: 起きて"] },
      ],
    });
    const all = await byName.list_alarms.execute();
    expect(all.alarms[1].commands).toEqual(["Fan Off"]);
  });

  it("list_recurring_rules returns rule fields", async () => {
    const { api, byName } = tools(async () => ({
      ok: true,
      rules: [
        {
          id: "r1",
          time: "06:00",
          weekdays: [1, 2, 3, 4, 5],
          until: "20270131",
          exceptions: ["20261231"],
          commands: ["hue off"],
        },
        { id: "r2", time: "08:00", weekdays: [0, 6] },
      ],
    }));
    const out = await byName.list_recurring_rules.execute({});
    expect(api).toHaveBeenCalledWith({ action: "list_rules" });
    expect(out.total).toBe(2);
    expect(out.rules[0]).toEqual({
      id: "r1",
      time: "06:00",
      weekdays: [1, 2, 3, 4, 5],
      weekdays_label: "平日のみ",
      until: "2027/01/31",
      exceptions: "2026/12/31を除く",
      commands: ["All off All off"],
    });
    expect(out.rules[1]).toMatchObject({ until: null, exceptions: null, commands: [] });
  });

  it("list_command_presets returns labels only, never command paths", async () => {
    const { api, byName } = tools(async () => ({ ok: true }));
    const out = await byName.list_command_presets.execute({});
    expect(api).not.toHaveBeenCalled();
    expect(out).toEqual({
      speakers: ["Tatami"],
      youtube_targets: ["TV"],
      devices: [{ label: "Fan", actions: ["Off"] }],
      groups: [{ label: "All off", actions: ["All off"] }],
    });
    expect(JSON.stringify(out)).not.toContain("192.0.2");
  });

  it("list_command_presets tolerates an empty catalog", async () => {
    const [, , presets] = buildAlarmTools({ api: vi.fn(), isReady: () => true, catalog: null });
    expect(await presets.execute()).toEqual({ speakers: [], youtube_targets: [], devices: [], groups: [] });
  });

  it("return { error } when not signed in, on backend errors and on network errors", async () => {
    const notReady = tools(async () => ({ ok: true }), false);
    expect((await notReady.byName.list_alarms.execute({})).error).toMatch(/Not signed in/);
    expect(notReady.api).not.toHaveBeenCalled();

    const backend = tools(async () => ({ ok: false, error: "session expired or invalid" }));
    expect((await backend.byName.list_recurring_rules.execute({})).error).toMatch(/session expired/);

    const empty = tools(async () => null);
    expect((await empty.byName.list_alarms.execute({})).error).toMatch(/unknown error/);

    const network = tools(async () => {
      throw new Error("offline");
    });
    expect((await network.byName.list_alarms.execute({})).error).toMatch(/offline/);
  });

  it("trim very long command labels and tolerate odd payloads", async () => {
    const long = "x".repeat(500);
    const { byName } = tools(async () => ({
      ok: true,
      alarms: [{ time: "t", commands: ["speak -h 192.0.2.1 -v 60 -s " + long] }],
      rules: "nope",
    }));
    const out = await byName.list_alarms.execute({});
    expect(out.alarms[0].commands[0].length).toBe(301);
    expect(await byName.list_recurring_rules.execute({})).toEqual({ total: 0, rules: [] });
  });

  it("never return raw command paths, hosts or command strings", async () => {
    const raw = [
      "switchbot-command -d ABCDEF123 turnOn",
      "/speak/-h/198.51.100.7/-v/50/-s/secret",
      "/hue/off/-h/203.0.113.9",
    ];
    const { byName } = tools(async () => ({
      ok: true,
      alarms: [{ time: "20261224-06:30", commands: raw }],
      rules: [{ id: "r1", time: "06:00", weekdays: [1], commands: raw }],
    }));
    const alarms = await byName.list_alarms.execute({});
    const rules = await byName.list_recurring_rules.execute({});
    expect(alarms.alarms[0].commands).toEqual([
      CUSTOM_COMMAND_LABEL,
      CUSTOM_COMMAND_LABEL,
      CUSTOM_COMMAND_LABEL,
    ]);
    expect(rules.rules[0].commands).toEqual(alarms.alarms[0].commands);
    const text = JSON.stringify([alarms, rules]);
    for (const leak of ["ABCDEF123", "198.51.100", "203.0.113", "switchbot", "/hue"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("commandLabel keeps the page's display labels for known presets", () => {
    expect(commandLabel("/fan/turnOff", catalog)).toBe("Fan Off");
    expect(commandLabel("youtube-play -h 192.0.2.2 -v 30 -i abc123", catalog)).toBe("YouTube（TV・音量30）: abc123");
    expect(commandLabel("/unknown/path", catalog)).toBe(CUSTOM_COMMAND_LABEL);
    expect(commandLabel(null, catalog)).toBe(CUSTOM_COMMAND_LABEL);
  });

  it("every tool, presets included, returns { error } when not signed in", async () => {
    const { api, list } = tools(async () => ({ ok: true, alarms: [], rules: [] }), false);
    for (const t of list) {
      const out = await t.execute({});
      expect(out).toEqual({ error: expect.stringMatching(/Not signed in/) });
    }
    expect(api).not.toHaveBeenCalled();
  });

  it("drop the answer when the page signs out while a call is in flight", async () => {
    let ready = true;
    const api = vi.fn(async () => {
      ready = false;
      return { ok: true, alarms: [{ time: "t", commands: [] }], rules: [] };
    });
    const [listAlarms] = buildAlarmTools({ api, isReady: () => ready, catalog });
    expect((await listAlarms.execute({})).error).toMatch(/Not signed in/);
  });

  it("clampLimit keeps the limit between 1 and 100", () => {
    expect(clampLimit(undefined)).toBe(20);
    expect(clampLimit("abc")).toBe(20);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(500)).toBe(100);
    expect(clampLimit(7.9)).toBe(7);
  });
});
