import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const bridgeFile =
  process.env.ZMK_STUDIO_BRIDGE_FILE ||
  path.join(
    process.env.APPDATA || "",
    "io.github.mugen-ibi.zmk-studio",
    "mcp-bridge.json",
  );
async function callBridge(name, args, signal) {
  const { port, token } = JSON.parse(
    await fs.readFile(bridgeFile, "utf8").catch(() => {
      throw Error(
        "Open ZMK Studio and enable Codex MCP first. Set ZMK_STUDIO_BRIDGE_FILE if its path differs.",
      );
    }),
  );
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof token !== "string"
  )
    throw Error("Invalid bridge descriptor");
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let text = "";
    const abort = () =>
      socket.destroy(
        new Error("MCP request cancelled; inspect state before retrying"),
      );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    socket.setTimeout(125000, () =>
      socket.destroy(
        new Error("Studio timed out; inspect state before retrying"),
      ),
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      const request = JSON.stringify({ token, name, args }) + "\n";
      if (Buffer.byteLength(request) > 1_048_576)
        socket.destroy(new Error("Request exceeds 1 MiB"));
      else socket.write(request);
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) {
        socket.destroy(new Error("Studio response too large"));
        return;
      }
      if (!text.includes("\n")) return;
      try {
        const response = JSON.parse(text.slice(0, text.indexOf("\n")));
        if (response.error) reject(Error(response.error));
        else resolve(response.result);
      } catch (e) {
        reject(e);
      }
      socket.end();
    });
    socket.on("error", reject);
    socket.on("close", () => {
      signal?.removeEventListener("abort", abort);
      reject(Error("Studio bridge closed"));
    });
  });
}
const revision = z.string().length(64);
const uint = z.number().int().min(0).max(0xffffffff);
const tools = [
  [
    "get_state",
    "Read connected keyboard, revision, unsavedChanges, full keymap, physical layout and behavior metadata.",
    {},
    true,
  ],
  [
    "export_template",
    "Export all layers as a versioned JSON template. Returns the template object; no filesystem access.",
    {},
    true,
  ],
  [
    "preview_template",
    "Validate compatibility and preview changes without writing to the keyboard.",
    { template: z.unknown() },
    true,
  ],
  [
    "apply_template",
    "Apply a previewed template to the working keymap as one undoable operation. Does not persist; call save_changes separately.",
    { revision, template: z.unknown() },
    false,
  ],
  [
    "set_bindings",
    "Change keys using IDs/positions and parameters from get_state. Unsaved and undoable. Re-read state after any error.",
    {
      revision,
      bindings: z
        .array(
          z.object({
            layerId: uint,
            keyPosition: uint,
            binding: z.object({ behaviorId: uint, param1: uint, param2: uint }),
          }),
        )
        .min(1)
        .max(1024),
    },
    false,
  ],
  [
    "save_changes",
    "Persist the current working keymap on the keyboard. Read state first and provide its revision.",
    { revision },
    false,
  ],
  [
    "undo",
    "Undo the most recent Studio edit, including manual edits. Does not save.",
    {},
    false,
  ],
  ["redo", "Redo the most recently undone edit. Does not save.", {}, false],
];
serveStdio(() => {
  const server = new McpServer({ name: "zmk-studio", version: "1.0.0" });
  for (const [name, description, schema, readOnly] of tools)
    server.registerTool(
      name,
      {
        description,
        inputSchema: z.object(schema).strict(),
        annotations: {
          readOnlyHint: readOnly,
          destructiveHint: !readOnly,
          openWorldHint: false,
        },
      },
      async (args, extra) => {
        try {
          const result = await callBridge(name, args, extra.signal);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: e instanceof Error ? e.message : String(e),
              },
            ],
          };
        }
      },
    );
  return server;
});
