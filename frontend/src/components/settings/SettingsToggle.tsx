import { Switch } from "@astryxdesign/core/Switch";

export function SettingsToggle({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Switch
      label={label}
      isLabelHidden
      value={checked}
      isDisabled={disabled}
      onChange={(next) => onChange(next)}
    />
  );
}
