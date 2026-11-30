/** Section wrapper shared by settings pages: a soft card with a hairline
 *  border and a compact header, keeping the settings surface quiet instead of
 *  stacking full-width dividers. */
/** Unified studio card shared across settings pages: elevated crisp surface
 *  resting cleanly on the soft tinted settings canvas. */
export function Section({ title, children }: { title?: string; children: React.ReactNode }) {
  return (
    <section className="settings-studio-card overflow-hidden rounded-card">
      {title && (
        <header className="flex shrink-0 items-center justify-between gap-card border-b border-faint px-5 py-3.5">
          <h2 className="text-ui-body font-semibold tracking-[-0.015em] text-text">{title}</h2>
        </header>
      )}
      <div className="px-5 py-4">{children}</div>
    </section>
  );
}
