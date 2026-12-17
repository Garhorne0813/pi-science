import { useTranslation } from "react-i18next";
import { SettingsSelectMenu } from "@/components/settings/SettingsSelectMenu";
import { ToggleButton, ToggleButtonGroup } from "@astryxdesign/core/ToggleButton";
import type { CoordinateHub, LinkState } from "./hub";

export function LinkControls({ hub, state }: { hub: CoordinateHub; state: LinkState }) {
  const { t } = useTranslation();
  if (!state.mappedChains.length) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <ToggleButtonGroup
        type="single"
        size="sm"
        label={t("science.linkMode")}
        value={state.mode}
        onChange={(next) => {
          if (next === "single" || next === "multi") hub.setMode(next);
        }}
      >
        <ToggleButton value="single" label={t("science.singleChain")} />
        <ToggleButton
          value="multi"
          label={t("science.multiChain")}
          isDisabled={!state.homomerEligible}
        />
      </ToggleButtonGroup>
      {state.mode === "single" && state.activeChain && (
        <SettingsSelectMenu
          value={state.activeChain}
          options={state.mappedChains.map((chain) => ({
            value: chain,
            label: t("science.chainOption", { chain }),
          }))}
          onSelect={(chain) => hub.setActiveChain(chain)}
          ariaLabel={t("science.activeChain")}
          variant="compact"
          className="h-7 min-w-0 px-2 text-xs"
        />
      )}
      {!state.homomerEligible && state.homomerReason && (
        <span
          className="text-ui-caption text-muted"
          title={t(state.homomerReason.key, state.homomerReason.params)}
        >
          {t(state.homomerReason.key, state.homomerReason.params)}
        </span>
      )}
    </div>
  );
}
