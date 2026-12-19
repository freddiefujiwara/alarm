import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The page wires the write tools to its own session: they act only
// while the signed-in view shows the session saved on this device (or
// the share link still in the address and not expired). fetch is
// mocked; nothing reaches alarm-gas.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

const bodies = (fetchMock) => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
const ok = (payload = {}) => ({ json: async () => ({ ok: true, alarms: [], rules: [], ...payload }) });

describe("boot WebMCP write tools", () => {
  it("write only as the session on screen and saved on this device", async () => {
    document.documentElement.innerHTML = html
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<!doctype html>/i, "");
    localStorage.clear();
    window.location.hash = "";
    const registered = {};
    document.modelContext = { registerTool: (tool) => (registered[tool.name] = tool) };
    const fetchMock = vi.fn(async () => ok());
    vi.stubGlobal("fetch", fetchMock);
    await import("../src/main.js");
    const del = registered.delete_alarm;
    const delRule = registered.delete_recurring_rule;

    // Not signed in: nothing is sent.
    expect((await del.execute({ time: "20261224-06:30" })).error).toMatch(/Not signed in/);
    expect(fetchMock).not.toHaveBeenCalled();

    // Signed in with the saved session: the delete goes out with it and
    // the list reloads the way the screen does after its own delete.
    localStorage.setItem("alarm-session-token", "saved-session");
    window.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockClear();
    expect(await del.execute({ time: "20261224-06:30" })).toMatchObject({ ok: true });
    expect(bodies(fetchMock)[0]).toEqual({
      idToken: null,
      action: "delete",
      time: "20261224-06:30",
      session_token: "saved-session",
    });
    await vi.waitFor(() => expect(bodies(fetchMock).map((b) => b.action)).toContain("list"));

    // Another tab signed in with a different session, or signed out:
    // the page's session is no longer the saved one.
    fetchMock.mockClear();
    localStorage.setItem("alarm-session-token", "other-session");
    expect((await delRule.execute({ id: "r1" })).error).toMatch(/Not signed in/);
    localStorage.removeItem("alarm-session-token");
    expect((await delRule.execute({ id: "r1" })).error).toMatch(/Not signed in/);
    expect(fetchMock).not.toHaveBeenCalled();
    localStorage.setItem("alarm-session-token", "saved-session");

    // Signed out while the request was in flight: no result, no reload.
    fetchMock.mockImplementationOnce(async () => {
      document.getElementById("logout").click();
      return ok();
    });
    fetchMock.mockClear();
    const out = await delRule.execute({ id: "r1" });
    expect(out.ok).toBeUndefined();
    expect(out.error).toMatch(/while the request was running/);
    expect(bodies(fetchMock).map((b) => b.action)).toEqual(["delete_rule", "revoke_session"]);
    expect(document.getElementById("gate").hidden).toBe(false);

    // A dead saved session found by a tool sends the page to the gate.
    localStorage.setItem("alarm-session-token", "saved-session");
    window.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(document.getElementById("gate").hidden).toBe(true));
    fetchMock.mockImplementationOnce(async () => ({
      json: async () => ({ ok: false, error: "session expired or invalid" }),
    }));
    expect((await delRule.execute({ id: "r1" })).error).toMatch(/expired/);
    expect(document.getElementById("gate").hidden).toBe(false);
    expect(localStorage.getItem("alarm-session-token")).toBeNull();

    // A share link works while it is the one in the address...
    window.location.hash = "#share=share-a";
    fetchMock.mockImplementation(async () =>
      ok({ _share: { expires_at: new Date(Date.now() + 3600e3).toISOString() } }),
    );
    window.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(document.getElementById("share-banner").hidden).toBe(false));
    fetchMock.mockClear();
    expect(await delRule.execute({ id: "r1" })).toEqual({ ok: true, deleted: "r1" });
    expect(bodies(fetchMock)[0]).toMatchObject({ action: "delete_rule", share_token: "share-a" });

    // ...not after the address switched to another link...
    window.location.hash = "#share=share-b";
    fetchMock.mockClear();
    expect((await delRule.execute({ id: "r1" })).error).toMatch(/Not signed in/);
    expect(fetchMock).not.toHaveBeenCalled();

    // ...and not once it has run out.
    window.location.hash = "#share=share-a";
    fetchMock.mockImplementation(async () =>
      ok({ _share: { expires_at: new Date(Date.now() - 1000).toISOString() } }),
    );
    document.getElementById("reload").click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 0));
    fetchMock.mockClear();
    expect((await delRule.execute({ id: "r1" })).error).toMatch(/Not signed in/);
    expect(fetchMock).not.toHaveBeenCalled();

    window.location.hash = "";
    delete document.modelContext;
  });
});
