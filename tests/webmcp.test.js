import { describe, it, expect, vi } from "vitest";
import { getModelContext, registerWebMcpTools } from "../src/webmcp.js";

// A fake WebMCP model context that records every registerTool call.
function fakeModelContext() {
  const calls = [];
  return {
    calls,
    registerTool(tool, options) {
      calls.push({ tool, options });
    },
  };
}

const tools = [
  { name: "tool_a", description: "a", execute: async () => ({}) },
  { name: "tool_b", description: "b", execute: async () => ({}) },
];

describe("webmcp helper", () => {
  it("does nothing when the browser has no WebMCP", () => {
    expect(getModelContext({ document: {}, navigator: {} })).toBe(null);
    expect(getModelContext(null)).toBe(null);
    expect(getModelContext({ navigator: { modelContext: {} } })).toBe(null);
    expect(registerWebMcpTools(tools, { scope: { document: {}, navigator: {} } })).toBe(null);
  });

  it("prefers document.modelContext over navigator.modelContext", () => {
    const fromDocument = fakeModelContext();
    const fromNavigator = fakeModelContext();
    const scope = {
      document: { modelContext: fromDocument },
      navigator: { modelContext: fromNavigator },
    };
    expect(getModelContext(scope)).toBe(fromDocument);
    registerWebMcpTools(tools, { scope });
    expect(fromDocument.calls).toHaveLength(2);
    expect(fromNavigator.calls).toHaveLength(0);
  });

  it("falls back to navigator.modelContext on older builds", () => {
    const fromNavigator = fakeModelContext();
    registerWebMcpTools(tools, { scope: { navigator: { modelContext: fromNavigator } } });
    expect(fromNavigator.calls.map((c) => c.tool.name)).toEqual(["tool_a", "tool_b"]);
  });

  it("registers every tool with one shared AbortSignal and aborts them together", () => {
    const mc = fakeModelContext();
    const controller = registerWebMcpTools(tools, { scope: { document: { modelContext: mc } } });
    expect(mc.calls.map((c) => c.tool.name)).toEqual(["tool_a", "tool_b"]);
    const signal = mc.calls[0].options.signal;
    expect(mc.calls[1].options.signal).toBe(signal);
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  it("follows an outer signal, including one that is already aborted", () => {
    const mc = fakeModelContext();
    const outer = new AbortController();
    registerWebMcpTools(tools, { scope: { document: { modelContext: mc } }, signal: outer.signal });
    const signal = mc.calls[0].options.signal;
    outer.abort();
    expect(signal.aborted).toBe(true);

    const mc2 = fakeModelContext();
    registerWebMcpTools(tools, { scope: { document: { modelContext: mc2 } }, signal: AbortSignal.abort() });
    expect(mc2.calls[0].options.signal.aborted).toBe(true);
  });

  it("keeps registering the other tools when one registration fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const names = [];
    const mc = {
      registerTool(tool) {
        names.push(tool.name);
        if (tool.name === "tool_a") throw new Error("boom");
        return Promise.reject(new Error("async boom"));
      },
    };
    registerWebMcpTools(tools, { scope: { document: { modelContext: mc } } });
    await new Promise((r) => setTimeout(r, 0));
    expect(names).toEqual(["tool_a", "tool_b"]);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
