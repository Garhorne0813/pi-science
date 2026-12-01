import {
  createContext,
  useContext,
  useMemo,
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
  return <SettingsDraftContext.Provider value={value}>{children}</SettingsDraftContext.Provider>;
}

export function useSettingsDraft(): SettingsDraft {
  const draft = useContext(SettingsDraftContext);
  if (!draft) throw new Error("useSettingsDraft must be used inside SettingsDraftProvider");
  return draft;
}
