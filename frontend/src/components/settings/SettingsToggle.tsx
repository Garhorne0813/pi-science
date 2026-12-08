import { useLayoutEffect, useRef } from "react";
import { Switch } from "@astryxdesign/core/Switch";

export function SettingsToggle({
  label,
  checked,
  disabled,
  pending = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  pending?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);

  useLayoutEffect(() => {
    // A DOM move can blur the switch even when React keeps the same input.
    if (restoreFocus.current && document.activeElement === document.body) {
      input.current?.focus({ preventScroll: true });
    }
    if (!pending) restoreFocus.current = false;
  });

  return (
    <Switch
      ref={input}
      label={label}
      isLabelHidden
      value={checked}
      isDisabled={disabled}
      isLoading={pending}
      onBlur={(event) => {
        if (event.relatedTarget) restoreFocus.current = false;
      }}
      onChange={(next, event) => {
        restoreFocus.current = document.activeElement === event.target;
        onChange(next);
      }}
    />
  );
}
