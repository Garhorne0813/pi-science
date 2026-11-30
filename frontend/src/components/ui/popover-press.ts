/** Keeps a trigger control marked as the native popover invoker from pointerdown
 *  through pointerup so Chromium's native `popover="auto"` light dismiss does
 *  not immediately close a popover opened on pointerdown. */
export function holdPopoverInvoker(control: HTMLElement, popoverId: string | undefined): () => void {
  if (!popoverId) return () => {};
  const doc = control.ownerDocument;
  control.setAttribute("popovertarget", popoverId);
  let timerId = 0;
  const onPressEnd = () => {
    doc.removeEventListener("pointerup", onPressEnd, true);
    doc.removeEventListener("pointercancel", onPressEnd, true);
    timerId = doc.defaultView?.setTimeout(() => {
      control.removeAttribute("popovertarget");
    }, 0) ?? 0;
  };
  doc.addEventListener("pointerup", onPressEnd, true);
  doc.addEventListener("pointercancel", onPressEnd, true);
  return () => {
    if (timerId) doc.defaultView?.clearTimeout(timerId);
    doc.removeEventListener("pointerup", onPressEnd, true);
    doc.removeEventListener("pointercancel", onPressEnd, true);
    control.removeAttribute("popovertarget");
  };
}
