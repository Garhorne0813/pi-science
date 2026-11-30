import { buttonClass, inputClass } from "../ui/controls";
export const memoryInput = inputClass + " w-full";
export const memoryButton = buttonClass;
export const memoryPrimary =
  "inline-flex min-h-control items-center justify-center gap-2 rounded-input border border-transparent bg-accent-fill px-3.5 py-2 text-ui-label font-medium text-accent-fg shadow-sm transition-[background-color,opacity,box-shadow] duration-fast ease-standard hover:bg-accent-fill/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-50";
export type MemoryCategory = { id: string; name: string };
