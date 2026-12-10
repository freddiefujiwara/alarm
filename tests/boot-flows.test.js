import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Runtime flows through main.js: list/rule loading and deleting,
// error and expired-session handling, and the share-link card.
// Dummy data only; fetch is a local router keyed by action.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

const json = (data) => ({ ok: true, json: async () => data, text: async () => JSON.stringify(data) });

async function until(fn, timeoutMs = 4000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function boot(handlers, { saved = true, hash = "" } = {}) {
  vi.resetModules();
  document.documentElement.innerHTML = html
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<!doctype html>/i, "");
  localStorage.clear();
  sessionStorage.clear();
  if (saved) {
    localStorage.setItem("alarm-session-token", "saved-session");
    localStorage.setItem("alarm-session-email", "owner@example.com");
  }
  window.location.hash = hash;
  const calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const h = handlers[body.action] ?? (() => ({ ok: true, alarms: [], rules: [] }));
      const out = h(body);
      if (out instanceof Error) throw out;
      return json(out);
    }),
  );
  await import("../src/main.js");
  window.dispatchEvent(new Event("load"));
  return calls;
}

const $ = (id) => document.getElementById(id);
const btn = (container, text) => [...container.querySelectorAll("button")].find((b) => b.textContent === text);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("one-shot alarm list", () => {
  it("shows the empty message", async () => {
    await boot({});
    await until(() => $("list-status").textContent === "設定中のアラームはありません。");
  });

  it("renders alarms, skipping non-object entries and tolerating non-array commands", async () => {
    await boot({
      list: () => ({ ok: true, alarms: [null, "junk", { time: "2026-12-20T07:00:00+09:00", commands: "oops" }, { time: "2026-12-21T07:00:00+09:00", commands: ["cmd-a"] }] }),
    });
    await until(() => $("alarm-list").children.length === 2);
    expect($("list-status").textContent).toBe("");
  });

  it("deletes an alarm by time and reloads", async () => {
    let alarms = [{ time: "2026-12-20T07:00:00+09:00", commands: ["cmd-a"] }];
    const calls = await boot({
      list: () => ({ ok: true, alarms }),
      delete: () => { alarms = []; return { ok: true }; },
    });
    await until(() => $("alarm-list").children.length === 1);
    btn($("alarm-list"), "削除").click();
    await until(() => $("list-status").textContent === "設定中のアラームはありません。");
    expect(calls.find((c) => c.action === "delete").time).toBe("2026-12-20T07:00:00+09:00");
  });

  it("shows a delete failure and re-enables the button", async () => {
    await boot({
      list: () => ({ ok: true, alarms: [{ time: "2026-12-20T07:00:00+09:00", commands: [] }] }),
      delete: () => ({ ok: false, error: "nope" }),
    });
    await until(() => $("alarm-list").children.length === 1);
    const del = btn($("alarm-list"), "削除");
    del.click();
    await until(() => $("list-status").textContent.includes("削除に失敗しました: nope"));
    expect(del.disabled).toBe(false);
  });

  it("shows load failures (server error and network error)", async () => {
    await boot({ list: () => ({ ok: false, error: "boom" }) });
    await until(() => $("list-status").textContent.includes("取得に失敗しました: boom"));
    await boot({ list: () => new Error("offline") });
    await until(() => $("list-status").textContent.includes("取得に失敗しました"));
  });
});

describe("recurring rule list", () => {
  const rule = { id: "r1", weekdays: [1, 2, 3], time: "07:30", commands: ["cmd-a"] };

  it("shows the empty message and load failures", async () => {
    await boot({});
    await until(() => $("rule-status").textContent === "設定中の繰り返しはありません。");
    await boot({ list_rules: () => ({ ok: false, error: "bad" }) });
    await until(() => $("rule-status").textContent.includes("取得に失敗しました: bad"));
  });

  it("renders a rule with delete, edit and exception buttons; delete sends the rule id", async () => {
    let rules = [rule];
    const calls = await boot({
      list_rules: () => ({ ok: true, rules }),
      delete_rule: () => { rules = []; return { ok: true }; },
    });
    await until(() => $("rule-list").children.length === 1);
    for (const label of ["削除", "編集", "除外日"]) expect(btn($("rule-list"), label)).toBeTruthy();
    btn($("rule-list"), "削除").click();
    await until(() => $("rule-status").textContent === "設定中の繰り返しはありません。");
    expect(calls.find((c) => c.action === "delete_rule").id).toBe("r1");
  });

  it("shows a rule delete failure", async () => {
    await boot({
      list_rules: () => ({ ok: true, rules: [rule] }),
      delete_rule: () => ({ ok: false, error: "locked" }),
    });
    await until(() => $("rule-list").children.length === 1);
    btn($("rule-list"), "削除").click();
    await until(() => $("rule-status").textContent.includes("削除に失敗しました: locked"));
  });

  it("toggles the exception editor", async () => {
    await boot({ list_rules: () => ({ ok: true, rules: [rule] }) });
    await until(() => $("rule-list").children.length === 1);
    const editor = $("rule-list").querySelector("[hidden]");
    expect(editor).toBeTruthy();
    btn($("rule-list"), "除外日").click();
    expect(editor.hidden).toBe(false);
    btn($("rule-list"), "除外日").click();
    expect(editor.hidden).toBe(true);
  });
});

describe("expired sessions", () => {
  it("returns to the sign-in gate with an explanation and drops the saved session", async () => {
    await boot({
      list: () => ({ ok: false, error: "session expired or invalid" }),
      list_rules: () => ({ ok: false, error: "session expired or invalid" }),
    });
    await until(() => $("gate").hidden === false);
    expect($("gate-error").textContent).toContain("有効期限が切れました");
    expect(localStorage.getItem("alarm-session-token")).toBeNull();
  });

  it("shows the expired-link screen when a share link is rejected", async () => {
    await boot(
      { list: () => ({ ok: false, error: "invalid share session" }), list_rules: () => ({ ok: false, error: "invalid share session" }) },
      { saved: false, hash: "#share=abc" },
    );
    await until(() => $("share-expired").hidden === false);
  });
});

describe("share link card", () => {
  const issued = () => ({ ok: true, share_token: "tok123", expires_at: new Date(Date.now() + 3 * 24 * 3600e3).toISOString() });

  it("issues a link, shows the URL and countdown, then revokes it", async () => {
    const calls = await boot({ issue_share: issued, revoke_share: () => ({ ok: true }) });
    await until(() => $("share-issue").disabled === false);
    $("share-issue").click();
    await until(() => $("share-issued-view").hidden === false);
    expect($("share-url").value).toContain("#share=tok123");
    expect($("share-remaining").textContent.length).toBeGreaterThan(0);
    expect($("share-issue-view").hidden).toBe(true);
    expect(calls.some((c) => c.action === "issue_share" && c.session_token === "saved-session")).toBe(true);
    $("share-revoke").click();
    await until(() => $("share-issue-view").hidden === false);
    expect($("share-issued-view").hidden).toBe(true);
  });

  it("shows issue and revoke failures", async () => {
    await boot({ issue_share: () => ({ ok: false, error: "quota" }), revoke_share: () => new Error("offline") });
    await until(() => $("share-issue").disabled === false);
    $("share-issue").click();
    await until(() => $("share-card-error").textContent.includes("発行に失敗しました: quota"));
    expect($("share-issue").disabled).toBe(false);
    $("share-revoke").click();
    await until(() => $("share-card-error").textContent.includes("無効化に失敗しました"));
  });

  describe("copy button", () => {
    async function issueLink() {
      await boot({ issue_share: issued });
      await until(() => $("share-issue").disabled === false);
      $("share-issue").click();
      await until(() => $("share-issued-view").hidden === false);
    }
    const setClipboard = (writeText) => Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    afterEach(() => {
      delete navigator.clipboard;
      delete document.execCommand;
    });

    it("copies via the clipboard API and shows the confirmation", async () => {
      const writeText = vi.fn(async () => {});
      setClipboard(writeText);
      await issueLink();
      $("share-copy").click();
      await until(() => $("share-copy").textContent === "コピーしました");
      expect(writeText).toHaveBeenCalledWith($("share-url").value);
      expect($("share-card-error").textContent).toBe("");
    });

    it("falls back to execCommand when the clipboard API fails", async () => {
      setClipboard(async () => { throw new Error("denied"); });
      document.execCommand = vi.fn(() => true);
      await issueLink();
      $("share-copy").click();
      await until(() => $("share-copy").textContent === "コピーしました");
      expect(document.execCommand).toHaveBeenCalledWith("copy");
    });

    it("shows a manual-copy hint when every copy method fails", async () => {
      setClipboard(async () => { throw new Error("denied"); });
      document.execCommand = vi.fn(() => { throw new Error("unsupported"); });
      await issueLink();
      $("share-copy").click();
      await until(() => $("share-card-error").textContent.includes("コピーできませんでした"));
      expect($("share-copy").textContent).toBe("URLをコピー");
    });
  });
});
