import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Booting the page registers the WebMCP tools once, and they read
// through the page's own signed-in API call.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

describe("boot WebMCP registration", () => {
  it("registers the tools at startup and uses the saved session", async () => {
    document.documentElement.innerHTML = html
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<!doctype html>/i, "");
    localStorage.clear();
    const registered = [];
    document.modelContext = { registerTool: (tool) => registered.push(tool) };
    const fetchMock = vi.fn(async () => ({ json: async () => ({ ok: true, alarms: [], rules: [] }) }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../src/main.js");
    expect(registered.map((t) => t.name)).toEqual([
      "list_alarms",
      "list_recurring_rules",
      "list_command_presets",
      "add_alarm",
      "delete_alarm",
      "add_recurring_rule",
      "update_recurring_rule",
      "set_rule_exceptions",
      "delete_recurring_rule",
    ]);
    const listAlarms = registered[0];
    expect((await listAlarms.execute({})).error).toMatch(/Not signed in/);

    localStorage.setItem("alarm-session-token", "saved-session");
    window.dispatchEvent(new Event("load"));
    fetchMock.mockClear();
    expect(await listAlarms.execute({})).toEqual({ total: 0, alarms: [] });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ action: "list", session_token: "saved-session" });

    // Logging out turns every tool off, presets included.
    document.getElementById("logout").click();
    fetchMock.mockClear();
    for (const tool of registered) {
      expect((await tool.execute({})).error).toMatch(/Not signed in/);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // A share link works while it is live...
    window.location.hash = "#share=share-tok";
    window.dispatchEvent(new Event("load"));
    expect((await registered[2].execute({})).error).toBeUndefined();

    // ...and once the screen shows the share as expired, the tools stop
    // answering too, without another backend call.
    fetchMock.mockImplementation(async () => ({
      json: async () => ({ ok: false, error: "invalid share session" }),
    }));
    document.getElementById("reload").click();
    await vi.waitFor(() => expect(document.getElementById("share-expired").hidden).toBe(false));
    fetchMock.mockClear();
    for (const tool of registered) {
      expect((await tool.execute({})).error).toMatch(/Not signed in/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    window.location.hash = "";
    delete document.modelContext;
  });
});
