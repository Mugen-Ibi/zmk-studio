import { z } from "zod";
import type { RpcConnection } from "@zmkfirmware/zmk-studio-ts-client";
import { LockState } from "@zmkfirmware/zmk-studio-ts-client/core";
import type { GetBehaviorDetailsResponse } from "@zmkfirmware/zmk-studio-ts-client/behaviors";
import type { Keymap } from "@zmkfirmware/zmk-studio-ts-client/keymap";
import { call_rpc } from "../rpc/logging";
import {
  bindingSchema,
  canonical,
  changes,
  describeChanges,
  exportTemplate,
  importTemplate,
  uint,
  validateBinding,
  type Snapshot,
} from "../templates/model";
import type { Actions, AutomationApi } from "./context";

export function createEditor(
  conn: RpcConnection,
  actions: Actions,
  update: (keymap: Keymap) => void,
): AutomationApi {
  const session = crypto.randomUUID();
  const check = (signal?: AbortSignal) => {
    signal?.throwIfAborted();
  };
  async function snapshot(signal?: AbortSignal): Promise<Snapshot> {
    check(signal);
    const lock = (await call_rpc(conn, { core: { getLockState: true } })).core
      ?.getLockState;
    if (lock !== LockState.ZMK_STUDIO_CORE_LOCK_STATE_UNLOCKED)
      throw Error("Unlock the keyboard in Studio first");
    const keymap = (await call_rpc(conn, { keymap: { getKeymap: true } }))
      .keymap?.getKeymap;
    const layouts = (
      await call_rpc(conn, { keymap: { getPhysicalLayouts: true } })
    ).keymap?.getPhysicalLayouts;
    const device =
      (await call_rpc(conn, { core: { getDeviceInfo: true } })).core
        ?.getDeviceInfo?.name ?? conn.label;
    if (!keymap || !layouts?.layouts[layouts.activeLayoutIndex])
      throw Error("Keyboard data unavailable");
    const ids = (
      await call_rpc(conn, { behaviors: { listAllBehaviors: true } })
    ).behaviors?.listAllBehaviors?.behaviors;
    if (!ids || ids.length > 512)
      throw Error("Behavior metadata unavailable or too large");
    const behaviors: GetBehaviorDetailsResponse[] = [];
    for (const behaviorId of ids) {
      check(signal);
      const b = (
        await call_rpc(conn, {
          behaviors: { getBehaviorDetails: { behaviorId } },
        })
      ).behaviors?.getBehaviorDetails;
      if (!b) throw Error("Incomplete behavior metadata");
      behaviors.push(b);
    }
    const layout = layouts.layouts[layouts.activeLayoutIndex];
    const unsavedChanges = (
      await call_rpc(conn, { keymap: { checkUnsavedChanges: true } })
    ).keymap?.checkUnsavedChanges;
    if (typeof unsavedChanges !== "boolean")
      throw Error("Save state unavailable");
    check(signal);
    return {
      revision: await revision(keymap, layout, behaviors),
      keymap,
      layout,
      behaviors,
      device,
      unsavedChanges,
    };
  }
  async function revision(
    keymap: Keymap,
    layout: Snapshot["layout"],
    behaviors: Snapshot["behaviors"],
  ) {
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        canonical({ session, keymap, layout, behaviors }),
      ),
    );
    return Array.from(new Uint8Array(hash), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
  }
  async function replace(
    before: Snapshot,
    target: Keymap,
    signal?: AbortSignal,
  ) {
    const undo: (() => Promise<void>)[] = [];
    async function binding(
      layerId: number,
      keyPosition: number,
      value: Keymap["layers"][number]["bindings"][number],
    ) {
      if (
        (
          await call_rpc(conn, {
            keymap: {
              setLayerBinding: { layerId, keyPosition, binding: value },
            },
          })
        ).keymap?.setLayerBinding !== 0
      )
        throw Error("Device rejected binding");
    }
    async function name(layerId: number, value: string) {
      if (
        (
          await call_rpc(conn, {
            keymap: { setLayerProps: { layerId, name: value } },
          })
        ).keymap?.setLayerProps !== 0
      )
        throw Error("Device rejected layer name");
    }
    try {
      for (let i = 0; i < target.layers.length; i++) {
        const old = before.keymap.layers[i],
          next = target.layers[i];
        check(signal);
        if (old.name !== next.name) {
          await name(old.id, next.name);
          undo.push(() => name(old.id, old.name));
        }
        for (let k = 0; k < next.bindings.length; k++) {
          check(signal);
          if (canonical(old.bindings[k]) === canonical(next.bindings[k]))
            continue;
          await binding(old.id, k, next.bindings[k]);
          undo.push(() => binding(old.id, k, old.bindings[k]));
        }
      }
      const actual = (await call_rpc(conn, { keymap: { getKeymap: true } }))
        .keymap?.getKeymap;
      if (canonical(actual) !== canonical(target))
        throw Error("Readback does not match requested changes");
      check(signal);
      update(actual!);
    } catch (error) {
      let recovered = true;
      for (const revert of undo.reverse()) {
        try {
          await revert();
        } catch {
          recovered = false;
        }
      }
      try {
        const actual = (await call_rpc(conn, { keymap: { getKeymap: true } }))
          .keymap?.getKeymap;
        if (actual) update(actual);
        if (canonical(actual) !== canonical(before.keymap)) recovered = false;
      } catch {
        recovered = false;
      }
      if (!recovered) {
        actions.reset();
        throw Error(
          "Partial operation: recovery could not be verified. Reconnect and inspect the keyboard; history was cleared. " +
            String(error),
        );
      }
      throw error;
    }
  }
  const revisionSchema = z.object({ revision: z.string().length(64) });
  return {
    async call(tool, input, signal) {
      check(signal);
      let result: unknown;
      if (tool === "undo" || tool === "redo") {
        let checked = false;
        await actions[tool](async () => {
          await snapshot(signal);
          check(signal);
          checked = true;
        });
        check(signal);
        if (!checked) throw Error("Operation cancelled by a session reset");
        return { ok: true };
      }
      const modifying = tool === "apply_template" || tool === "set_bindings";
      if (modifying) {
        const args = revisionSchema.parse(input);
        let initialExecution = true;
        await actions.edit(async () => {
          // Redo belongs to a new action, not the original MCP request lifetime.
          const operationSignal = initialExecution ? signal : undefined;
          initialExecution = false;
          const before = await snapshot(operationSignal);
          if (args.revision !== before.revision)
            throw Error(
              "Stale revision. Read or preview the current keymap again.",
            );
          let target: Keymap;
          if (tool === "apply_template")
            target = importTemplate(
              z.object({ template: z.unknown() }).parse(input).template,
              before,
            );
          else {
            const { bindings } = z
              .object({
                bindings: z
                  .array(
                    z
                      .object({
                        layerId: uint,
                        keyPosition: uint,
                        binding: bindingSchema,
                      })
                      .strict(),
                  )
                  .min(1)
                  .max(1024),
              })
              .parse(input);
            target = structuredClone(before.keymap);
            const seen = new Set<string>();
            for (const b of bindings) {
              const layer = target.layers.find((l) => l.id === b.layerId);
              if (
                !layer ||
                b.keyPosition >= layer.bindings.length ||
                seen.has(`${b.layerId}:${b.keyPosition}`)
              )
                throw Error("Invalid or duplicate key location");
              seen.add(`${b.layerId}:${b.keyPosition}`);
              validateBinding(b.binding, before);
              layer.bindings[b.keyPosition] = b.binding;
            }
          }
          await replace(before, target, operationSignal);
          const after = {
            ...before,
            keymap: target,
            revision: await revision(target, before.layout, before.behaviors),
          };
          result = {
            ok: true,
            revision: after.revision,
            changes: changes(before.keymap, target),
            saved: false,
          };
          return async () => {
            const current = await snapshot();
            if (current.revision !== after.revision)
              throw Error(
                "Keyboard changed since this operation; cannot undo safely",
              );
            await replace(current, before.keymap);
          };
        });
      } else
        await actions.run(async () => {
          const current = await snapshot(signal);
          if (tool === "get_state") result = { connected: true, ...current };
          else if (tool === "export_template")
            result = {
              revision: current.revision,
              template: exportTemplate(current),
            };
          else if (tool === "preview_template") {
            const target = importTemplate(
              z.object({ template: z.unknown() }).parse(input).template,
              current,
            );
            result = {
              revision: current.revision,
              changes: changes(current.keymap, target),
              descriptions: describeChanges(current, target),
              compatible: true,
            };
          } else if (tool === "save_changes") {
            if (revisionSchema.parse(input).revision !== current.revision)
              throw Error("Stale revision. Read the keymap before saving.");
            check(signal);
            const saved = (
              await call_rpc(conn, { keymap: { saveChanges: true } })
            ).keymap?.saveChanges;
            if (!saved?.ok || saved.err)
              throw Error("Device could not save changes");
            result = { ok: true, saved: true };
          } else throw Error("Unknown editor operation");
        });
      check(signal);
      if (result === undefined)
        throw Error("Operation cancelled by a session reset");
      return result;
    },
  };
}
