import {
  createContext,
  useContext,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

/** Settings dialog state shared across tabs and responsive layouts. */
export interface SettingsDraft {
  apiKeyInput: Record<string, string>;
  setApiKeyInput: Dispatch<SetStateAction<Record<string, string>>>;
  showKey: Record<string, boolean>;
  setShowKey: Dispatch<SetStateAction<Record<string, boolean>>>;
}

const SettingsDraftContext = createContext<SettingsDraft | null>(null);

export function SettingsDraftProvider({ children }: { children: ReactNode }) {
  const [apiKeyInput, setApiKeyInput] = useState<Record<string, string>>({});
  const [showKey, setShowKey] = useState<Record<string, boolean>>({});
  const value = useMemo<SettingsDraft>(
    () => ({
      apiKeyInput,
      setApiKeyInput,
      showKey,
      setShowKey,
    }),
    [apiKeyInput, showKey],
  );
  return <SettingsDraftContext.Provider value={value}>{children}</SettingsDraftContext.Provider>;
}

export function useSettingsDraft(): SettingsDraft {
  const draft = useContext(SettingsDraftContext);
  if (!draft) throw new Error("useSettingsDraft must be used inside SettingsDraftProvider");
  return draft;
}
