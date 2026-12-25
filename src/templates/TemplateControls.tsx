import { useRef, useState } from "react";
import type { AutomationApi } from "../automation/context";
import { templateSchema, type Template } from "./model";

export function TemplateControls({ api }: { api: AutomationApi }) {
  const file = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{
    template: Template;
    revision: string;
    changes: unknown[];
    descriptions: string[];
  }>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try {
      await action();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-2 text-sm">
      <span>Templates</span>
      <button
        disabled={busy}
        className="rounded bg-base-100 p-1"
        onClick={() =>
          void perform(async () => {
            const result = (await api.call("export_template", {})) as {
              template: Template;
            };
            const url = URL.createObjectURL(
              new Blob([JSON.stringify(result.template, null, 2)], {
                type: "application/json",
              }),
            );
            const link = document.createElement("a");
            link.href = url;
            link.download = "zmk-keymap.json";
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setMessage("Template exported.");
          })
        }
      >
        Export template
      </button>
      <button
        disabled={busy}
        className="rounded bg-base-100 p-1"
        onClick={() => file.current?.click()}
      >
        Import template
      </button>
      <input
        ref={file}
        className="sr-only"
        aria-label="Template JSON file"
        type="file"
        accept=".json,application/json"
        onChange={(e) => {
          const selected = e.target.files?.[0];
          e.target.value = "";
          setPending(undefined);
          if (selected)
            void perform(async () => {
              if (selected.size > 1_048_576)
                throw Error("Template must be at most 1 MiB");
              const template = templateSchema.parse(
                JSON.parse(await selected.text()),
              );
              const preview = (await api.call("preview_template", {
                template,
              })) as {
                revision: string;
                changes: unknown[];
                descriptions: string[];
              };
              setPending({ template, ...preview });
            });
        }}
      />
      {pending && (
        <div className="max-w-64">
          <p>
            {pending.changes.length} changes. Applying updates the working
            keymap; use Save to persist.
          </p>
          <details>
            <summary>Review changes</summary>
            <ul className="max-h-48 overflow-auto list-disc pl-5 space-y-2 break-words">
              {pending.descriptions.map((description, i) => (
                <li key={i}>{description}</li>
              ))}
            </ul>
          </details>
          <div className="flex flex-wrap gap-2 mt-2">
            <button
              disabled={busy || pending.changes.length === 0}
              className="rounded bg-primary text-primary-content p-1"
              onClick={() =>
                void perform(async () => {
                  await api.call("apply_template", {
                    template: pending.template,
                    revision: pending.revision,
                  });
                  setPending(undefined);
                  setMessage(
                    "Template applied. Use Save to persist or Undo to revert.",
                  );
                })
              }
            >
              Apply template
            </button>
            <button
              className="rounded bg-base-100 p-1"
              disabled={busy}
              onClick={() => setPending(undefined)}
            >
              Cancel import
            </button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className="max-w-64 break-words">
          {message}
        </p>
      )}
    </div>
  );
}
