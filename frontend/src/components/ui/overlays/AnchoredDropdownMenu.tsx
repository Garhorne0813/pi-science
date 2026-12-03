import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import type { LayerAlignment, LayerPlacement } from "@astryxdesign/core/Layer";

/** Attaches Astryx DropdownMenu's internal anchor ref and aria-controls to an
 *  existing external element without replacing or remounting that element.
 *  React executes child layout effects before parent layout effects, so the
 *  anchor is wired before DropdownMenu's controlled-open effect calls show(). */
function ExternalAnchorBinder({
  anchorRef,
  triggerRef,
  ariaControls,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  triggerRef: (el: HTMLElement | null) => void;
  ariaControls: string;
}) {
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    triggerRef(anchor);
    if (anchor && ariaControls) {
      anchor.setAttribute("aria-controls", ariaControls);
    }
    return () => {
      if (anchor && anchor.getAttribute("aria-controls") === ariaControls) {
        anchor.removeAttribute("aria-controls");
      }
      triggerRef(null);
    };
  }, [anchorRef, triggerRef, ariaControls]);

  return null;
}

/** Lazy Astryx DropdownMenu anchored to an existing trigger button or cursor
 *  point. Mounted only while open so large lists (sessions, project cards, file
 *  trees) pay zero closed-overlay cost while sharing the exact Astryx
 *  DropdownMenu surface, keyboard navigation, and top-layer positioning. */
export function AnchoredDropdownMenu({
  anchorRef,
  focusMode = "container",
  ariaLabel,
  placement = "below",
  alignment = "end",
  menuWidth = 208,
  menuMaxHeight,
  onClose,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  focusMode?: "first" | "last" | "container";
  ariaLabel: string;
  placement?: LayerPlacement;
  alignment?: LayerAlignment;
  menuWidth?: number | string;
  menuMaxHeight?: number;
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  const menuIdRef = useRef<string | null>(null);
  const closedByTabRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!opened) return;
    const menuId = menuIdRef.current;
    if (!menuId) return;
    const menu = document.getElementById(menuId);
    if (!menu) return;
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])'),
    );
    if (focusMode === "first") {
      (items[0] ?? menu).focus();
    } else if (focusMode === "last") {
      (items.at(-1) ?? menu).focus();
    } else {
      menu.focus();
    }
  }, [opened, focusMode]);

  return (
    <DropdownMenu
      isMenuOpen
      placement={placement}
      alignment={alignment}
      menuWidth={menuWidth}
      menuMaxHeight={menuMaxHeight}
      aria-label={ariaLabel}
      onKeyDownCapture={(event) => {
        if (event.key === "Tab") {
          closedByTabRef.current = true;
        }
      }}
      onOpenChange={(next) => {
        if (next) {
          setOpened(true);
          return;
        }
        if (closedByTabRef.current) {
          closedByTabRef.current = false;
          onCloseRef.current(false);
          return;
        }
        const menu = menuIdRef.current ? document.getElementById(menuIdRef.current) : null;
        const active = document.activeElement;
        const movedElsewhere =
          active instanceof HTMLElement &&
          active !== document.body &&
          active !== anchorRef.current &&
          !menu?.contains(active);
        onCloseRef.current(!movedElsewhere);
      }}
      renderTrigger={(triggerProps) => {
        menuIdRef.current = triggerProps["aria-controls"];
        return (
          <ExternalAnchorBinder
            anchorRef={anchorRef}
            triggerRef={triggerProps.ref}
            ariaControls={triggerProps["aria-controls"]}
          />
        );
      }}
    >
      {children}
    </DropdownMenu>
  );
}
