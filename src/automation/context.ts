import { createContext } from "react";
import type { DoCallback } from "../undoRedo";
export type Actions = {
  run: (operation: () => Promise<void>) => Promise<void>;
  edit: (operation: DoCallback) => Promise<void>;
  undo: (guard?: () => void | Promise<void>) => Promise<void>;
  redo: (guard?: () => void | Promise<void>) => Promise<void>;
  reset: () => void;
};
export const ActionsContext = createContext<Actions | null>(null);
export type AutomationApi = {
  call: (name: string, args: unknown, signal?: AbortSignal) => Promise<unknown>;
};
