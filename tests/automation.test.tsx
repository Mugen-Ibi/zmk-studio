import { afterEach, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import { fakeDevice } from "./fake-device";
import { createConnection } from "../src/rpc/connection";
import { createEditor } from "../src/automation/editor";
import { useUndoRedo } from "../src/undoRedo";
import {
  exportTemplate,
  importTemplate,
  templateSchema,
  type Snapshot,
  type Template,
} from "../src/templates/model";

const controllers: AbortController[] = [];
afterEach(() => {
  controllers.splice(0).forEach((c) => c.abort());
  vi.unstubAllGlobals();
});
export function setupEditor() {
  vi.stubGlobal("crypto", webcrypto);
  const device = fakeDevice();
  const controller = new AbortController();
  controllers.push(controller);
  const conn = createConnection(device.transport, controller);
  const hook = renderHook(() => useUndoRedo());
  const update = vi.fn();
  const api = createEditor(
    conn,
    {
      run: (f) => hook.result.current[7](f),
      edit: (f) => hook.result.current[0](f),
      undo: (guard) => hook.result.current[1](guard),
      redo: (guard) => hook.result.current[2](guard),
      reset: () => hook.result.current[5](),
    },
    update,
  );
  const call = async (name: string, args: unknown = {}) => {
    let result: unknown;
    await act(async () => {
      result = await api.call(name, args);
    });
    return result;
  };
  return { device, call, api, update, hook };
}
it("round trips a template, applies a batch with one undo, redoes, then explicitly saves", async () => {
  const { call, device, hook } = setupEditor();
  const exported = (await call("export_template")) as { template: Template };
  exported.template.layers[0].name = "Edited";
  exported.template.layers[0].bindings[0].param1 = 0x70005;
  const preview = (await call("preview_template", {
    template: exported.template,
  })) as { revision: string; changes: unknown[] };
  expect(preview.changes).toHaveLength(2);
  expect(device.requests.some((r) => r.keymap?.setLayerBinding)).toBe(false);
  await call("apply_template", {
    revision: preview.revision,
    template: exported.template,
  });
  expect(device.working.layers[0].name).toBe("Edited");
  expect(device.saved.layers[0].name).toBe("Base");
  expect(hook.result.current[3]).toBe(true);
  await call("undo");
  expect(device.working.layers[0].name).toBe("Base");
  await call("redo");
  expect(device.working.layers[0].name).toBe("Edited");
  const s = (await call("get_state")) as Snapshot;
  await call("save_changes", { revision: s.revision });
  expect(device.saved.layers[0].bindings[0].param1).toBe(0x70005);
});
it("rejects stale revisions, invalid parameters, incompatible geometry and locked firmware before writing", async () => {
  const { call, device } = setupEditor();
  const s = (await call("get_state")) as Snapshot;
  const args = {
    revision: s.revision,
    bindings: [
      {
        layerId: 0,
        keyPosition: 0,
        binding: { behaviorId: 7, param1: 0x70005, param2: 0 },
      },
    ],
  };
  await call("set_bindings", args);
  await expect(call("set_bindings", args)).rejects.toThrow("Stale revision");
  const current = (await call("get_state")) as Snapshot;
  await expect(
    call("set_bindings", {
      ...args,
      revision: current.revision,
      bindings: [
        {
          ...args.bindings[0],
          binding: { behaviorId: 7, param1: 0x90001, param2: 0 },
        },
      ],
    }),
  ).rejects.toThrow("Unsupported");
  const t = exportTemplate(current);
  t.layout.keys[0].x++;
  await expect(call("preview_template", { template: t })).rejects.toThrow(
    "Physical layout",
  );
  device.fail.locked = true;
  await expect(call("get_state")).rejects.toThrow("Unlock");
  expect(device.requests.filter((r) => r.keymap?.setLayerBinding)).toHaveLength(
    1,
  );
});
it("rolls back a partially rejected batch and does not create undo history", async () => {
  const { call, device, hook, update } = setupEditor();
  const s = (await call("get_state")) as Snapshot;
  device.fail.bindingAt = 2;
  await expect(
    call("set_bindings", {
      revision: s.revision,
      bindings: [0, 3].map((layerId) => ({
        layerId,
        keyPosition: 0,
        binding: { behaviorId: 7, param1: 0x70005, param2: 0 },
      })),
    }),
  ).rejects.toThrow("Device rejected");
  expect(device.working).toEqual(device.saved);
  expect(hook.result.current[3]).toBe(false);
  expect(update).toHaveBeenCalled();
});
it("remaps behavior and layer IDs from metadata instead of blindly copying source IDs", async () => {
  const { call } = setupEditor();
  const s = (await call("get_state")) as Snapshot;
  const t = exportTemplate(s);
  t.layers[0].bindings[0] = { behaviorId: 9, param1: 3, param2: 0 };
  t.behaviors.push(
    templateSchema.shape.behaviors.element.parse(
      s.behaviors.find((b) => b.id === 9),
    ),
  );
  const other = structuredClone(s);
  other.keymap.layers[0].id = 10;
  other.keymap.layers[1].id = 20;
  other.behaviors = other.behaviors.map((b) => ({ ...b, id: b.id + 100 }));
  const target = importTemplate(t, other);
  expect(target.layers[0].bindings[0]).toEqual({
    behaviorId: 109,
    param1: 20,
    param2: 0,
  });
  t.layers[0].bindings[0].param1 = 20;
  expect(() => importTemplate(t, other)).toThrow(
    "Unsupported template parameter or layer reference",
  );
});

it("does not execute queued cancelled requests or undo while locked", async () => {
  const { call, api, device, hook } = setupEditor();
  const s = (await call("get_state")) as Snapshot;
  const args = {
    revision: s.revision,
    bindings: [
      {
        layerId: 0,
        keyPosition: 0,
        binding: { behaviorId: 7, param1: 0x70005, param2: 0 },
      },
    ],
  };
  await act(async () => {
    let release!: () => void;
    const blocker = hook.result.current[7](
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    await Promise.resolve();
    const controller = new AbortController();
    const request = api.call("set_bindings", args, controller.signal);
    controller.abort(Error("Cancelled"));
    release();
    await blocker;
    await expect(request).rejects.toThrow("Cancelled");
  });
  expect(device.requests.some((r) => r.keymap?.setLayerBinding)).toBe(false);
  await call("set_bindings", args);
  device.fail.locked = true;
  await expect(call("undo")).rejects.toThrow("Unlock");
  expect(device.working.layers[0].bindings[0].param1).toBe(0x70005);
  expect(hook.result.current[3]).toBe(true);
});

it("keeps completed edits undoable and redoable when the original client cancels before its reply", async () => {
  const { call, api, device, update, hook } = setupEditor();
  const s = (await call("get_state")) as Snapshot;
  const controller = new AbortController();
  update.mockImplementationOnce(() =>
    controller.abort(Error("Client disconnected")),
  );
  await act(async () => {
    await expect(
      api.call(
        "set_bindings",
        {
          revision: s.revision,
          bindings: [
            {
              layerId: 0,
              keyPosition: 0,
              binding: { behaviorId: 7, param1: 0x70005, param2: 0 },
            },
          ],
        },
        controller.signal,
      ),
    ).rejects.toThrow("Client disconnected");
  });
  expect(hook.result.current[3]).toBe(true);
  await call("undo");
  expect(device.working.layers[0].bindings[0].param1).toBe(0x70004);
  await call("redo");
  expect(device.working.layers[0].bindings[0].param1).toBe(0x70005);
});
