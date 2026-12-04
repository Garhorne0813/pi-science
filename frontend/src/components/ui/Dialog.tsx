export { Dialog, DialogHeader, useImperativeDialog } from "@astryxdesign/core/Dialog";
export type { DialogProps, DialogHeaderProps, DialogPurpose, DialogVariant, DialogPosition } from "@astryxdesign/core/Dialog";
export { Layout, LayoutContent, LayoutFooter, LayoutHeader } from "@astryxdesign/core/Layout";

import type { ComponentProps, CSSProperties } from "react";
import { DialogHeader } from "@astryxdesign/core/Dialog";

const HEADER_INSET_STYLE = {
  "--layout-padding-own-outer-x": "var(--spacing-4)",
  "--layout-padding-own-outer-y": "var(--spacing-5)",
  "--layout-padding-inner-y": "var(--spacing-5)",
} as CSSProperties;

/**
 * `DialogHeader` for dialogs that pass `padding={0}` to Astryx `Dialog`.
 * Zeroing the dialog's padding also zeroes the layout padding variables that
 * the header's own negative offsets are subtracted from, which lifts the title
 * and the close action out of the card. Restore only the header's padding;
 * content and footer keep their own.
 */
export function DialogHeaderInset({ style, ...props }: ComponentProps<typeof DialogHeader>) {
  return <DialogHeader {...props} style={{ ...HEADER_INSET_STYLE, ...style }} />;
}
