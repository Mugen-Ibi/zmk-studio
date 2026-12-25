import { afterEach, expect, it, vi } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createServer, type Socket } from "node:net";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { webcrypto } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    name: string,
    callback: (event: { payload: unknown }) => void,
  ) => {
    native.listeners.set(name, callback);
    return () => native.listeners.delete(name);
  },
}));
import App from "../src/App";
import { fakeDevice } from "./fake-device";
import type { Snapshot, Template } from "../src/templates/model";
afterEach(() => {
  delete window.__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
  native.listeners.clear();
});
it("drives the real App and framed device through an MCP stdio subprocess and authenticated loopback bridge", async () => {
  vi.stubGlobal("crypto", webcrypto);
  window.__TAURI_INTERNALS__ = {};
  const directory = await mkdtemp(join(tmpdir(), "zmk-mcp-test-"));
  const file = join(directory, "bridge.json");
  const waiting = new Map<string, Socket>();
  let id = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk;
      if (!input.includes("\n")) return;
      const r = JSON.parse(input);
      if (r.token !== "test-token") {
        socket.destroy();
        return;
      }
      const requestId = String(++id);
      waiting.set(requestId, socket);
      native.listeners.get("mcp_request")?.({
        payload: {
          id: requestId,
          name: r.name,
          args: r.args,
          deadline: Date.now() + 30000,
        },
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No port");
  await writeFile(
    file,
    JSON.stringify({ port: address.port, token: "test-token" }),
  );
  native.invoke.mockImplementation(async (command, args) => {
    if (command === "mcp_start") return file;
    if (command === "mcp_reply") {
      waiting.get(args.id)?.end(JSON.stringify(args.result) + "\n");
      waiting.delete(args.id);
    }
  });
  const device = fakeDevice();
  const view = render(
    <App
      transports={[
        { label: "Fake USB", connect: async () => device.transport },
      ]}
    />,
  );
  const client = new Client({ name: "integration", version: "1.0.0" });
  async function call(name: string, args: Record<string, unknown> = {}) {
    let response: Awaited<ReturnType<typeof client.callTool>>;
    await act(async () => {
      response = await client.callTool({ name, arguments: args });
    });
    expect(response!.isError).not.toBe(true);
    return JSON.parse((response!.content as { text: string }[])[0].text);
  }
  try {
    await userEvent.click(screen.getByRole("button", { name: "Fake USB" }));
    await screen.findByRole("button", { name: "A" });
    await userEvent.click(
      screen.getByRole("button", { name: "Enable Codex MCP" }),
    );
    await screen.findByText(/MCP enabled/);
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve("mcp/server.mjs")],
        env: {
          ...(process.env as Record<string, string>),
          ZMK_STUDIO_BRIDGE_FILE: file,
        },
      }),
    );
    expect((await client.listTools()).tools).toHaveLength(8);
    const state = (await call("get_state")) as Snapshot;
    await call("set_bindings", {
      revision: state.revision,
      bindings: [
        {
          layerId: 0,
          keyPosition: 0,
          binding: { behaviorId: 42, param1: 2, param2: 0 },
        },
      ],
    });
    await screen.findByRole("button", { name: /MB2/ });
    const exported = (await call("export_template")) as { template: Template };
    expect(exported.template.layers[0].bindings[0].param1).toBe(2);
    await call("undo");
    await screen.findByRole("button", { name: "A" });
    await call("redo");
    await screen.findByRole("button", { name: /MB2/ });
    const latest = (await call("get_state")) as Snapshot;
    await call("save_changes", { revision: latest.revision });
    expect(device.saved.layers[0].bindings[0].behaviorId).toBe(42);
    exported.template.layers[0].name = "日本語レイヤー";
    const preview = await call("preview_template", {
      template: exported.template,
    });
    expect(preview.changes).toHaveLength(1);
    await call("apply_template", {
      template: exported.template,
      revision: preview.revision,
    });
    await screen.findByRole("button", { name: "Rename layer 日本語レイヤー" });
    expect(device.saved.layers[0].name).toBe("Base");
    await call("undo");
    await screen.findByRole("button", { name: "Rename layer Base" });
    await userEvent.click(
      screen.getByRole("button", { name: "Disable Codex MCP" }),
    );
    await waitFor(() => expect(native.invoke).toHaveBeenCalledWith("mcp_stop"));
  } finally {
    await client.close();
    view.unmount();
    device.end();
    sockets.forEach((s) => s.destroy());
    await new Promise<void>((r) => server.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);
