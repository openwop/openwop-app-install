/**
 * StudioActionBar — the bar that closes a Campaign Studio page (ADR 1246 P9):
 * what comes next on the leading side, the ways out on the trailing side.
 *
 * It only lays out what it is given. `label` is its accessible name; `hint` is
 * text (it may hold a link); `children` are links or buttons.
 *
 * @see docs/adr/1246-campaign-studio-design-gaps.md
 */
import type { ReactNode } from 'react';

export function StudioActionBar({ label, hint, children }: { label: string; hint?: ReactNode; children?: ReactNode }): JSX.Element {
  return (
    <div className="studio-action-bar" role="group" aria-label={label}>
      {hint ? <div className="studio-action-bar__hint">{hint}</div> : null}
      {children ? <div className="studio-action-bar__actions">{children}</div> : null}
    </div>
  );
}
