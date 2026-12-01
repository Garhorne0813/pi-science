import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import type { SettingsSection } from "../../lib/settings/settings-sections";

/** Unsaved settings state that must survive switching between the drawer and
 *  the desktop dialog: the active tab, the mobile menu branch, and the API-key
 *  draft. The host swaps shells on resize; contents remount, this does not. */
export interface SettingsDraft {
  tab: SettingsSection;
  setTab: Dispatch<SetStateAction<SettingsSection>>;
  mobileMenuOpen: boolean;
  setMobileMenuOpen: Dispatch<SetStateAction<boolean>>;
  apiKeyInput: Record<string, string>;
  setApiKeyInput: Dispatch<SetStateAction<Record<string, string>>>;
  showKey: Record<string, boolean>;
  setShowKey: Dispatch<SetStateAction<Record<string, boolean>>>;
}

const SettingsDraftContext = createContext<SettingsDraft | null>(null);

interface SettingsSessionStore {
  values: ReadonlyMap<string, unknown>;
  setValues: Dispatch<SetStateAction<Map<string, unknown>>>;
}

const SettingsSessionContext = createContext<SettingsSessionStore | null>(null);

/** State owned by one settings session rather than by a tab component.
 *
 *  Drawer and Dialog are different hosts: switching the breakpoint replaces the
 *  host, so everything rendered inside it remounts. Tab-local `useState` would
 *  lose unsaved forms and in-flight saves at that moment. The session store sits
 *  above the host swap, so a remounted tab reads the same draft back. It resets
 *  when the settings session itself changes (the provider is keyed by scope,
 *  section and open state). */
export function useSettingsSessionState<T>(
  key: string,
  initial: T | (() => T),
): [T, Dispatch<SetStateAction<T>>] {
  const store = useContext(SettingsSessionContext);
  if (!store) throw new Error("useSettingsSessionState must be used inside SettingsDraftProvider");
  const { values, setValues } = store;
  const initialRef = useRef<T | (() => T)>(initial);
  const resolveInitial = useCallback(
    () => (typeof initialRef.current === "function" ? (initialRef.current as () => T)() : initialRef.current),
    [],
  );
  const value = values.has(key) ? (values.get(key) as T) : resolveInitial();
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      setValues((current) => {
        const previous = current.has(key) ? (current.get(key) as T) : resolveInitial();
        const resolved = typeof next === "function" ? (next as (prev: T) => T)(previous) : next;
        const updated = new Map(current);
        updated.set(key, resolved);
        return updated;
      });
    },
    [key, resolveInitial, setValues],
  );
  return [value, setValue];
}

export function SettingsDraftProvider({
  initialTab,
  children,
}: {
  initialTab: SettingsSection;
  children: ReactNode;
}) {
  const [tab, setTab] = useState<SettingsSection>(initialTab);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(initialTab === "general");
  const [apiKeyInput, setApiKeyInput] = useState<Record<string, string>>({});
  const [showKey, setShowKey] = useState<Record<string, boolean>>({});
  const [sessionValues, setSessionValues] = useState<Map<string, unknown>>(() => new Map());
  const value = useMemo<SettingsDraft>(
    () => ({
      tab,
      setTab,
      mobileMenuOpen,
      setMobileMenuOpen,
      apiKeyInput,
      setApiKeyInput,
      showKey,
      setShowKey,
    }),
    [tab, mobileMenuOpen, apiKeyInput, showKey],
  );
  const session = useMemo<SettingsSessionStore>(
    () => ({ values: sessionValues, setValues: setSessionValues }),
    [sessionValues],
  );
  return (
    <SettingsDraftContext.Provider value={value}>
      <SettingsSessionContext.Provider value={session}>{children}</SettingsSessionContext.Provider>
    </SettingsDraftContext.Provider>
  );
}

export function useSettingsDraft(): SettingsDraft {
  const draft = useContext(SettingsDraftContext);
  if (!draft) throw new Error("useSettingsDraft must be used inside SettingsDraftProvider");
  return draft;
}
