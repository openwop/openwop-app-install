import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { setNavSource } from '../chrome/navSource.js';
import { useFocusTrap } from './useFocusTrap.js';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { type IconCmp } from '../chrome/navItems.js';
import { useResolvedNav } from '../chrome/navConfig/NavConfigProvider.js';
import { useFeatureVisible, useFeatureBadge, useFeatureLocked } from '../featureToggles/FeatureAccessContext.js';
import { useLockedNav } from '../featureToggles/lockedTargets.js';
import { SearchIcon, PlayIcon, BotIcon, ScaleIcon, DatabaseIcon, LockIcon } from './icons/index.js';
import { getContributedCommands, getQueryCommandSources, routeCommandsFor, subscribeCommandSources, subscribeQueryCommandSources } from './commandContributions.js';
import { navGroupTitle, navHint, navLabel } from '../chrome/navText.js';

/**
 * <CommandPalette> — the app-wide ⌘K / Ctrl+K jump-to-anything (gap #2).
 * Opens over any surface, fuzzy-substring filters across every nav
 * destination + a few quick actions, full keyboard control (↑↓ + Enter,
 * Esc to dismiss). Token-only styling under `.cmdk-*` in global.css.
 * Mounted once at the app shell; manages its own open state + hotkey.
 */

interface Command {
  id: string;
  label: string;
  hint: string;
  group: string;
  icon: IconCmp;
  /** Navigation target — set for nav/action rows; absent for `run` commands. */
  to?: string;
  /** In-place action (ADR 0334 3b-3) — contributed by a mounted surface;
   *  invoked instead of navigating. */
  run?: () => void;
  /** One of many: shown once something is typed. */
  onSearch?: true;
  /** Toggle id this command belongs to — hidden unless enabled (ADR §3.4). */
  featureId?: string;
}

// Quick actions beyond raw navigation — the verbs an operator reaches for.
// Labels/hints carry their ui-catalog keys; resolved per render so they
// follow the active locale (the `group` label is shared across these rows).
interface ActionSpec { id: string; labelKey: string; hintKey: string; icon: IconCmp; to: string; admin?: boolean }
const ACTIONS: readonly ActionSpec[] = [
  { id: 'act-new-run', labelKey: 'cmdkActNewRunLabel', hintKey: 'cmdkActNewRunHint', icon: PlayIcon, to: '/runs', admin: true },
  { id: 'act-new-agent', labelKey: 'cmdkActNewAgentLabel', hintKey: 'cmdkActNewAgentHint', icon: BotIcon, to: '/agents/new' },
  { id: 'act-compare', labelKey: 'cmdkActCompareLabel', hintKey: 'cmdkActCompareHint', icon: ScaleIcon, to: '/compare', admin: true },
  { id: 'act-reseed', labelKey: 'cmdkActReseedLabel', hintKey: 'cmdkActReseedHint', icon: DatabaseIcon, to: '/example-data', admin: true },
];

export function CommandPalette({ openSignal }: { openSignal?: number } = {}): JSX.Element | null {
  const nav = useNavigate();
  const { t } = useTranslation('ui');
  const { t: tn } = useTranslation('nav');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  // DS-3: aria-modal without a real trap let Tab escape to the page.
  const trapRef = useFocusTrap<HTMLDivElement>(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const close = useCallback(() => { setOpen(false); setQuery(''); setActive(0); }, []);

  // Global hotkey: ⌘K / Ctrl+K toggles the palette from anywhere.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setOpen((v) => !v);
      }
    }
    // A discoverable entry point (the rail's "Search" button) dispatches this
    // so users who don't know the shortcut can still reach the palette.
    function onOpenEvent() { setOpen(true); }
    window.addEventListener('keydown', onKey);
    window.addEventListener('openwop:cmdk', onOpenEvent);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('openwop:cmdk', onOpenEvent);
    };
  }, []);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  // Escape closes from ANYWHERE while open, not only from the input. Focus
  // reaches the input in the effect above, a frame after the dialog paints, so
  // an Escape inside that gap (or with focus on an option) went nowhere and the
  // palette stayed open. MEASURED: the e2e "Escape closes the palette" went red
  // under load (dialog still open after 14 polls) and passed 3/3 alone.
  //
  // CORRECTED 2026-11-24: that fix narrowed the gap without closing it. The
  // listener was itself a passive `useEffect`, which runs AFTER paint, so on
  // the lazy-mount open (openSignal → setOpen in a passive effect, a
  // default-priority commit) the dialog was visible before any Escape listener
  // existed. A fast Escape was lost, and the palette stayed open (train 516's
  // e2e red, and DeckTalk's twice). It is now a LAYOUT effect, attached in
  // the same commit that inserts the dialog. The dialog's own onKeyDown below
  // also closes on Escape, since React's handler is live from the first commit.
  useLayoutEffect(() => {
    if (!open) return;
    function onEsc(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
    }
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [open, close]);
  useEffect(() => { setActive(0); }, [query]);
  // When lazily mounted by the app shell, an incrementing openSignal carries
  // the activation that triggered the mount (the keystroke fired before this
  // component's own listener was attached), so the first ⌘K still opens it.
  useEffect(() => { if (openSignal) setOpen(true); }, [openSignal]);

  // Hide commands for feature-gated, currently-disabled surfaces — same
  // predicate the Sidebar uses, so the palette can't navigate to a feature the
  // rail hides (ADR §3.4).
  const isVisible = useFeatureVisible();
  const badgeFor = useFeatureBadge();
  const lockedFor = useLockedNav(useFeatureLocked(), t('chrome:navLocked'), 'palette');
  // The palette mirrors the LIVE, resolved menu (ADR 0139): items already
  // reflect the tenant+user layout overrides and are feature-gated, so a hidden
  // or disabled destination is never jump-to-able.
  const { workspace, admin } = useResolvedNav();
  // `/admin` is always-on and cannot be hidden, so a non-empty resolved admin
  // projection is the same authority decision used by the rail. Avoid a second
  // permission predicate drifting from that projection.
  const canUseAdmin = admin.length > 0;
  // Live in-place commands contributed by whatever surface is currently mounted
  // (ADR 0334 3b-3) — e.g. the document editor's "Insert chart / Import Word".
  // Re-subscribed via useSyncExternalStore so mount/unmount re-renders the list.
  const contributed = useSyncExternalStore(subscribeCommandSources, getContributedCommands, getContributedCommands);
  // ADR 0785 P2 — route-aware contributions, evaluated against the page the palette opens over.
  const { pathname } = useLocation();
  const routeCommands = useMemo(() => routeCommandsFor(pathname), [pathname]);
  const commands = useMemo<Command[]>(() => [
    ...routeCommands.map((c) => ({ id: c.id, label: c.label, hint: c.hint, group: c.group, icon: c.icon, to: c.to, ...(c.featureId ? { featureId: c.featureId } : {}) })),
    ...contributed.map((c) => ({ id: c.id, label: c.label, hint: c.hint, group: c.group, icon: c.icon, run: c.run, ...(c.onSearch ? { onSearch: true as const } : {}) })),
    ...[...workspace, ...admin].flatMap((g) => g.items.map((it) => ({
      id: `nav-${it.to}`,
      label: navLabel(it, tn),
      hint: navHint(it, tn),
      group: navGroupTitle(g, tn),
      icon: it.icon, to: it.to,
      ...(it.featureId ? { featureId: it.featureId } : {}),
    }))),
    ...ACTIONS.filter((a) => !a.admin || canUseAdmin).map((a) => ({
      id: a.id, label: t(a.labelKey), hint: t(a.hintKey), group: t('cmdkActionsGroup'), icon: a.icon, to: a.to,
    })),
  ], [t, tn, workspace, admin, contributed, routeCommands, canUseAdmin]);
  const querySources = useSyncExternalStore(subscribeQueryCommandSources, getQueryCommandSources, getQueryCommandSources);
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const visible = commands.filter((c) => isVisible(c.featureId));
    if (!q) return visible.filter((c) => !c.onSearch);
    const matched = visible.filter((c) => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q) || c.group.toLowerCase().includes(q));
    // ADR 0773 G-01d — free-text rows (e.g. "Ask the Architect: …") come LAST,
    // so a typed command name still selects the command first.
    const raw = query.trim();
    const fromText: Command[] = raw.length >= 3
      ? querySources.flatMap((src) => { try { const c = src(raw); return c ? [{ id: c.id, label: c.label, hint: c.hint, group: c.group, icon: c.icon, run: c.run }] : []; } catch { return []; } })
      : [];
    return [...matched, ...fromText];
  }, [query, isVisible, commands, querySources]);

  const activate = useCallback((cmd: Command | undefined, keepOpen = false) => {
    if (!cmd) return;
    // ADR 0419 — a locked (paid-but-unbought) command upsells to the feature store
    // instead of running (its page/action would 403). False when billing off / entitled.
    const locked = lockedFor(cmd.featureId);
    if (locked) { locked.onClick(); close(); nav(locked.to); return; }
    // An in-place action always closes first (its own UI — a modal/menu — takes
    // over), then runs. Navigation supports Shift+Enter "keep open" so an
    // operator can jump again without re-opening (DS-3).
    if (cmd.run) { close(); cmd.run(); return; }
    if (!keepOpen) close();
    if (cmd.to) { setNavSource('palette'); nav(cmd.to); }
  }, [close, nav, lockedFor]);

  function onInputKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, results.length - 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); return; }
    if (e.key === 'Enter') { e.preventDefault(); activate(results[active], e.shiftKey); return; }
  }

  // Keep the active row scrolled into view.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  if (!open) return null;

  return (
    <div className="cmdk-scrim" onClick={close} role="presentation">
      {/* role="dialog" is a window/structure role the a11y plugin treats as
          non-interactive; the onClick only stops propagation to the backdrop
          so a click inside the panel doesn't close it. Escape closes from the
          panel's own onKeyDown, and from a window listener attached before
          paint for focus outside the panel. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        className="cmdk-panel"
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('cmdkLabel')}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } }}
      >
        <div className="cmdk-input-row">
          <span className="cmdk-input-icon" aria-hidden><SearchIcon size={16} /></span>
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            placeholder={t('cmdkPlaceholder')}
            aria-label={t('cmdkSearchLabel')}
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-listbox"
            aria-activedescendant={`cmdk-opt-${active}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKey}
            autoComplete="off"
            spellCheck={false}
          />
          <kbd className="cmdk-esc">{t('cmdkEsc')}</kbd>
        </div>
        {results.length === 0 ? (
          <div className="cmdk-empty">{t('cmdkNoMatches', { query })}</div>
        ) : (
          <ul id="cmdk-listbox" className="cmdk-list" ref={listRef} role="listbox" aria-label={t('cmdkListLabel')}>
            {results.map((cmd, idx) => {
              const Icon = cmd.icon;
              const badge = badgeFor(cmd.featureId);
              const locked = lockedFor(cmd.featureId);
              return (
                <li key={cmd.id} role="none">
                  <button
                    id={`cmdk-opt-${idx}`}
                    data-idx={idx}
                    role="option"
                    aria-selected={idx === active}
                    type="button"
                    className={`cmdk-item${idx === active ? ' is-active' : ''}`}
                    onMouseMove={() => setActive(idx)}
                    onClick={() => activate(cmd)}
                  >
                    <span className="cmdk-item-icon" aria-hidden><Icon size={15} /></span>
                    <span className="cmdk-item-label">{cmd.label}</span>
                    {locked ? <span role="img" className="app-nav-lock" aria-label={locked.label}><LockIcon size={13} /></span>
                      : badge ? <span className="nav-badge nav-badge--beta">{badge}</span> : null}
                    <span className="cmdk-item-group">{cmd.group}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="cmdk-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t('cmdkFootNavigate')}</span>
          <span><kbd>↵</kbd> {t('cmdkFootOpen')}</span>
          <span><kbd>⇧</kbd><kbd>↵</kbd> {t('cmdkFootOpenStay')}</span>
          <span><kbd>⌘</kbd><kbd>K</kbd> {t('cmdkFootToggle')}</span>
        </div>
      </div>
    </div>
  );
}
