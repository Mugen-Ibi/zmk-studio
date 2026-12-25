import { z } from "zod";
import type {
  GetBehaviorDetailsResponse,
  BehaviorParameterValueDescription,
} from "@zmkfirmware/zmk-studio-ts-client/behaviors";
import type {
  Keymap,
  PhysicalLayout,
} from "@zmkfirmware/zmk-studio-ts-client/keymap";
import { validateValue } from "../behaviors/parameters";
import { bindingSummary } from "../keyboard/bindingSummary";

export const uint = z.number().int().min(0).max(0xffffffff);
export const bindingSchema = z
  .object({ behaviorId: uint, param1: uint, param2: uint })
  .strict();
const description = z
  .object({
    name: z.string().max(256),
    nil: z.object({}).optional(),
    constant: uint.optional(),
    range: z.object({ min: uint, max: uint }).optional(),
    hidUsage: z.object({ keyboardMax: uint, consumerMax: uint }).optional(),
    layerId: z.object({}).optional(),
  })
  .strict();
export const templateSchema = z
  .object({
    format: z.literal("zmk-studio-template"),
    version: z.literal(1),
    layout: z
      .object({
        name: z.string().max(256),
        keys: z
          .array(
            z
              .object({
                x: z.number().int(),
                y: z.number().int(),
                width: uint,
                height: uint,
                r: z.number().int(),
                rx: z.number().int(),
                ry: z.number().int(),
              })
              .strict(),
          )
          .min(1)
          .max(1024),
      })
      .strict(),
    behaviors: z
      .array(
        z
          .object({
            id: uint,
            displayName: z.string().max(256),
            metadata: z.array(
              z.object({
                param1: z.array(description),
                param2: z.array(description),
              }),
            ),
          })
          .strict(),
      )
      .max(512),
    layers: z
      .array(
        z
          .object({
            id: uint,
            name: z.string().max(64),
            bindings: z.array(bindingSchema).min(1).max(1024),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();
export type Template = z.infer<typeof templateSchema>;
export type Snapshot = {
  revision: string;
  keymap: Keymap;
  layout: PhysicalLayout;
  behaviors: GetBehaviorDetailsResponse[];
  device: string;
  unsavedChanges: boolean;
};
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
export function exportTemplate(s: Snapshot): Template {
  const ids = new Set(
    s.keymap.layers.flatMap((l) => l.bindings.map((b) => b.behaviorId)),
  );
  return templateSchema.parse({
    format: "zmk-studio-template",
    version: 1,
    layout: s.layout,
    behaviors: s.behaviors.filter((b) => ids.has(b.id)),
    layers: s.keymap.layers,
  });
}
export function validateBinding(
  binding: z.infer<typeof bindingSchema>,
  s: Snapshot,
) {
  const b = s.behaviors.find((b) => b.id === binding.behaviorId);
  const ids = s.keymap.layers.map((l) => l.id);
  if (
    !b ||
    !(b.metadata.length
      ? b.metadata.some(
          (m) =>
            validateValue(ids, binding.param1, m.param1) &&
            validateValue(ids, binding.param2, m.param2),
        )
      : binding.param1 === 0 && binding.param2 === 0)
  )
    throw new Error("Unsupported behavior or parameter value");
}
export function importTemplate(input: unknown, s: Snapshot): Keymap {
  const t = templateSchema.parse(input);
  if (canonical(t.layout.keys) !== canonical(s.layout.keys))
    throw new Error(
      "Physical layout does not match. Select the matching layout first.",
    );
  if (t.layers.length !== s.keymap.layers.length)
    throw new Error(
      "Layer count does not match. Add or remove layers in Studio first.",
    );
  if (
    new Set(t.layers.map((l) => l.id)).size !== t.layers.length ||
    new Set(t.behaviors.map((b) => b.id)).size !== t.behaviors.length
  )
    throw new Error("Duplicate template IDs");
  const target = structuredClone(s.keymap);
  const sourceIds = t.layers.map((l) => l.id);
  const remap = (
    value: number,
    descriptions: BehaviorParameterValueDescription[],
  ) => {
    if (!descriptions.some((d) => d.layerId)) return value;
    if (!descriptions.every((d) => d.layerId))
      throw new Error("Ambiguous layer parameter metadata");
    const index = sourceIds.indexOf(value);
    if (index < 0) throw new Error("Unknown template layer reference");
    return target.layers[index].id;
  };
  t.layers.forEach((layer, i) => {
    if (layer.bindings.length !== s.layout.keys.length)
      throw new Error("Template key count does not match");
    target.layers[i].name = layer.name;
    target.layers[i].bindings = layer.bindings.map((binding) => {
      const source = t.behaviors.find((b) => b.id === binding.behaviorId);
      if (!source) throw new Error("Missing behavior description");
      const matches = s.behaviors.filter(
        (b) =>
          b.displayName === source.displayName &&
          canonical(b.metadata) === canonical(source.metadata),
      );
      if (matches.length !== 1)
        throw new Error(
          `Behavior is missing or ambiguous: ${source.displayName}`,
        );
      const metadata = source.metadata.find(
        (m) =>
          validateValue(sourceIds, binding.param1, m.param1) &&
          validateValue(sourceIds, binding.param2, m.param2),
      );
      if (source.metadata.length && !metadata)
        throw new Error("Unsupported template parameter or layer reference");
      const result = {
        behaviorId: matches[0].id,
        param1: metadata
          ? remap(binding.param1, metadata.param1)
          : binding.param1,
        param2: metadata
          ? remap(binding.param2, metadata.param2)
          : binding.param2,
      };
      validateBinding(result, s);
      return result;
    });
  });
  return target;
}
export function changes(before: Keymap, after: Keymap) {
  return before.layers.flatMap((layer, i) => [
    ...(layer.name !== after.layers[i].name
      ? [
          {
            layer: i,
            kind: "name" as const,
            before: layer.name,
            after: after.layers[i].name,
          },
        ]
      : []),
    ...layer.bindings.flatMap((binding, key) =>
      canonical(binding) === canonical(after.layers[i].bindings[key])
        ? []
        : [
            {
              layer: i,
              key,
              kind: "binding" as const,
              before: binding,
              after: after.layers[i].bindings[key],
            },
          ],
    ),
  ]);
}

export function describeChanges(s: Snapshot, after: Keymap): string[] {
  const label = (
    binding: Keymap["layers"][number]["bindings"][number],
    keymap: Keymap,
  ) => {
    const behavior = s.behaviors.find((b) => b.id === binding.behaviorId);
    return `${behavior?.displayName ?? binding.behaviorId}: ${bindingSummary(binding, behavior, keymap.layers)}`;
  };
  return changes(s.keymap, after).map((c) =>
    c.kind === "name"
      ? `Layer ${c.layer + 1} name: ${c.before} → ${c.after}`
      : `Layer ${c.layer + 1}, key ${c.key + 1}: ${label(c.before, s.keymap)} → ${label(c.after, after)}`,
  );
}
