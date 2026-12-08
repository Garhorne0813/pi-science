import type { ReactNode } from "react";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import { LayerProvider } from "@astryxdesign/core/Layer";
import { Theme } from "@astryxdesign/core/theme";
import { piScienceTheme } from "../theme/pi-science.js";

/** Minimal Astryx provider wrapper for unit/component tests. */
export function AstryxTestWrapper({
  children,
  mode = "light",
  locale = "en",
}: {
  children: ReactNode;
  mode?: "light" | "dark";
  locale?: string;
}) {
  return (
    <Theme theme={piScienceTheme} mode={mode}>
      <InternationalizationProvider locale={locale}>
        <LayerProvider toast={{ position: "topEnd", maxVisible: 4 }}>
          {children}
        </LayerProvider>
      </InternationalizationProvider>
    </Theme>
  );
}
