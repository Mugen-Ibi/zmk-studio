import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AutomationApi } from "./context";

export function McpControls({
  api,
}: {
  api: React.MutableRefObject<AutomationApi | undefined>;
}) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const pending = useRef(new Map<string, AbortController>());
  const active = useRef(false);
  const ready = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    let stopped = false;
    const cleanups: (() => void)[] = [];
    const requests = pending.current;
    const own = async (p: Promise<() => void>) => {
      const f = await p;
      if (stopped) f();
      else cleanups.push(f);
    };
    ready.current = (async () => {
      await own(
        listen<{ id: string; name: string; args: unknown; deadline: number }>(
          "mcp_request",
          ({ payload: p }) => {
            if (stopped || !active.current) return;
            const controller = new AbortController();
            requests.set(p.id, controller);
            const delay = p.deadline - Date.now();
            if (delay <= 0) controller.abort(Error("Request expired"));
            const timer = setTimeout(
              () =>
                controller.abort(
                  Error("Request expired; inspect state before retrying"),
                ),
              Math.max(0, delay),
            );
            const editor = api.current;
            const task = editor
              ? editor.call(p.name, p.args, controller.signal)
              : p.name === "get_state"
                ? Promise.resolve({ connected: false })
                : Promise.reject(Error("Connect and unlock a keyboard first"));
            void task
              .then(
                (result) => ({ result }),
                (error) => ({
                  error: error instanceof Error ? error.message : String(error),
                }),
              )
              .then(async (result) => {
                clearTimeout(timer);
                requests.delete(p.id);
                if (!stopped && active.current)
                  await invoke("mcp_reply", { id: p.id, result });
              })
              .catch((error) => {
                if (!stopped) setMessage(String(error));
              });
          },
        ),
      );
      if (stopped) return;
      await own(
        listen<string>("mcp_cancel", ({ payload: id }) =>
          requests.get(id)?.abort(Error("MCP client cancelled")),
        ),
      );
    })();
    void ready.current.catch((error) => {
      if (!stopped) setMessage(String(error));
    });
    return () => {
      stopped = true;
      cleanups.forEach((f) => f());
      requests.forEach((c) => c.abort(Error("MCP disabled")));
      requests.clear();
      if (active.current) {
        active.current = false;
        void invoke("mcp_stop").catch(() => {});
      }
    };
  }, [api]);
  if (!window.__TAURI_INTERNALS__) return null;
  return (
    <div className="px-2 py-1 text-sm border-t">
      <button
        disabled={busy}
        className="rounded bg-base-200 px-2 py-1"
        onClick={async () => {
          setBusy(true);
          try {
            await ready.current;
            if (enabled) {
              active.current = false;
              pending.current.forEach((c) => c.abort(Error("MCP disabled")));
              await invoke("mcp_stop");
              setEnabled(false);
              setMessage("MCP disabled.");
            } else {
              active.current = true;
              const path = await invoke<string>("mcp_start");
              if (!active.current) {
                await invoke("mcp_stop");
                return;
              }
              setEnabled(true);
              setMessage(`MCP enabled. Bridge file: ${path}`);
            }
          } catch (e) {
            active.current = false;
            setMessage(String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {enabled ? "Disable Codex MCP" : "Enable Codex MCP"}
      </button>
      <span role="status" className="ml-2 break-all">
        {message}
      </span>
    </div>
  );
}
