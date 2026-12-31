/**
 * ADR 0139 Phase 4 — the Menu-settings editor (admin surface).
 *
 * Edits one overlay layer at a time — the caller's personalization ("My layout")
 * or the shared workspace default ("Workspace default", superadmin). Both sit on
 * the adopter's build-time base layer (ADR 1106 D2), which the editor shows
 * through and never writes: "Reset" clears the edited layer, so the menu goes
 * back to the layers beneath it (the adopter's menu, or the stock one). The display
 * groups every editable nav item by its DECLARED menu + effective header (so it includes
 * items the layer has hidden — you can re-show them); editing writes sparse
 * overrides into the active layer and saves via the NavConfig provider.
 *
 * Control-based (header dropdowns + a visibility toggle + header CRUD) —
 * fully keyboard-accessible. Per-item drag-reordering is deferred (ADR 0139
 * § correction); items keep their declared order within a header.
 *
 * @see docs/adr/0139-configurable-navigation-menu.md
 */
import { Button } from '../../ui/Button.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FEATURES, groupRank } from '../../chrome/features.js';
import type { FeatureTier } from '../../chrome/featureTypes.js';
import { useNavConfig } from '../../chrome/navConfig/NavConfigProvider.js';
import { effectiveMenuConfig, adopterNarrowed, adopterNav, adopterHeaderKeys, nextHeaderId, isCustomId, authorityAllows, heldByRight } from '../../chrome/navConfig/resolveNav.js';
import { ADOPTER_MENU_LAYER } from '../../chrome/navConfig/adopterMenu.js';
import { EMPTY_MENU_CONFIG, EMPTY_MENU_CONFIG_BUNDLE, type HeaderDef, type ItemOverride, type MenuConfig } from '../../chrome/navConfig/types.js';
import { useFeatureVisible } from '../../featureToggles/FeatureAccessContext.js';
import { PageHeader } from '../../ui/PageHeader.js';
import { Notice } from '../../ui/Notice.js';
import { StateCard } from '../../ui/StateCard.js';
import { SelectField, TextField, CheckboxField } from '../../ui/Field.js';
import { IconButton } from '../../ui/IconButton.js';
import { toast } from '../../ui/toast.js';
import { confirm } from '../../ui/confirm.js';
import { PlusIcon, TrashIcon, LockIcon, SettingsIcon } from '../../ui/icons/index.js';
import { useEffectiveAccess } from '../../client/useEffectiveAccess.js';
import { navAuthorityOf } from '../../chrome/navConfig/navAuthority.js';
import { listMyWorkspaces } from '../../client/workspaceClient.js';
import { useUnsavedRouteGuard } from '../../ui/useUnsavedChangesWarning.js';
import type { NavGroup } from '../../chrome/features.js';
import { resolveMenuPreview } from './menuPreview.js';
import { navGroupTitle, navLabel } from '../../chrome/navText.js';

type Scope = 'user' | 'tenant';
const EDIT_TIERS: FeatureTier[] = ['workspace', 'admin'];

interface EditableItem {
  path: string;
  label: string;
  declaredTier: FeatureTier;
  /** The stock declared group (`FEATURES[].nav.group`) — the resolver's fallback. */
  declaredGroup: string;
  alwaysOn: boolean;
  featureId?: string;
  /** An admin screen they have by a right of its own: it can be hidden, not moved. */
  inPlace?: boolean;
}

export function MenuSettingsPage(): JSX.Element {
  const { t } = useTranslation('navigation-settings');
  const { t: tn } = useTranslation('nav');
  const { bundle, loading, failed, saveTenant, saveUser } = useNavConfig();
  const isVisible = useFeatureVisible();
  const effectiveAccess = useEffectiveAccess();
  const authority = useMemo(() => navAuthorityOf(effectiveAccess), [effectiveAccess]);

  const [scope, setScope] = useState<Scope>('user');
  const [working, setWorking] = useState<MenuConfig>(EMPTY_MENU_CONFIG);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (scope === 'tenant' && !authority.superadmin) {
      setWorking(bundle.user);
      setScope('user');
    }
  }, [scope, authority.superadmin, bundle.user]);

  // Whose default this is. Not read (yet): the text says "this workspace" without a name.
  const [workspace, setWorkspace] = useState('');
  useEffect(() => {
    if (!authority.superadmin) return;
    let live = true;
    listMyWorkspaces()
      .then((w) => { if (live) setWorkspace(w.workspaces.find((x) => x.workspaceId === w.active)?.name ?? ''); })
      .catch(() => { /* the unnamed text stays */ });
    return () => { live = false; };
  }, [authority.superadmin]);

  const baseline = scope === 'tenant' ? bundle.tenant : bundle.user;
  const previousBaseline = useRef<MenuConfig>(EMPTY_MENU_CONFIG);
  // Adopt a fetched/saved baseline only while the draft still equals the
  // previous baseline. A background reload must never clobber local edits.
  useEffect(() => {
    setWorking((current) => JSON.stringify(current) === JSON.stringify(previousBaseline.current) ? baseline : current);
    previousBaseline.current = baseline;
  }, [baseline]);
  const dirty = useMemo(() => JSON.stringify(working) !== JSON.stringify(baseline), [working, baseline]);
  const confirmLeave = useUnsavedRouteGuard(dirty);

  const adopter = ADOPTER_MENU_LAYER;
  // What the edited layer sits on: the adopter layer, plus the tenant default
  // under a personal layout. A choice equal to it is stored as NO override, so
  // the layer stays sparse and follows later changes to the layers beneath.
  const beneath = useMemo<MenuConfig>(
    () => (scope === 'tenant' ? effectiveMenuConfig(adopter) : effectiveMenuConfig(adopter, bundle.tenant)),
    [scope, adopter, bundle.tenant],
  );
  // The effective config used for DISPLAY — the same three-layer merge the
  // rails resolve (`adopter ← tenant ← user`).
  const merged = useMemo<MenuConfig>(
    () => (scope === 'tenant' ? effectiveMenuConfig(adopter, working) : effectiveMenuConfig(adopter, bundle.tenant, working)),
    [scope, adopter, working, bundle.tenant],
  );
  const preview = useMemo(() => resolveMenuPreview(scope, working, bundle, isVisible, authority, adopter), [scope, working, bundle, isVisible, authority, adopter]);

  const switchScope = async (next: Scope) => {
    if (next === scope || !(await confirmLeave())) return;
    setWorking(next === 'tenant' ? bundle.tenant : bundle.user);
    setScope(next);
  };

  // Every nav item the caller could place (declared nav, in an editable tier,
  // and either always-on or an enabled feature — a disabled feature can't show).
  const items = useMemo<EditableItem[]>(() => {
    const out: EditableItem[] = [];
    for (const f of adopterNarrowed(FEATURES, adopter)) {
      if (!f.nav) continue;
      if (f.tier !== 'workspace' && f.tier !== 'admin') continue;
      if (!authorityAllows(f, authority)) continue;
      // One they have by a right of its own stands in the main menu (`resolveNav` 2b): it can be
      // hidden, and the administrator's arrangement of it does not apply.
      const own = heldByRight(f, authority);
      if (own && !f.nav.forOthers) continue;
      const nav = own ? { ...f.nav, ...f.nav.forOthers } : f.nav;
      if (f.nav.featureId && !isVisible(f.nav.featureId)) continue;
      out.push({
        path: f.path,
        label: navLabel(adopterNav(nav, adopter.items[f.path]), tn),
        declaredTier: own ? 'workspace' : f.tier,
        declaredGroup: nav.group,
        ...(own ? { inPlace: true } : {}),
        alwaysOn: f.nav.lockVisible === true,
        ...(f.nav.featureId ? { featureId: f.nav.featureId } : {}),
      });
    }
    return out;
  }, [isVisible, tn, authority, adopter]);

  const groupIn = (cfg: MenuConfig, it: EditableItem): string => {
    if (it.inPlace) return it.declaredGroup;
    const want = cfg.items[it.path]?.group;
    if (want && (want === it.declaredGroup || !isCustomId(want) || cfg.headers.some((h) => h.id === want))) return want;
    return it.declaredGroup;
  };
  const effGroup = (it: EditableItem): string => groupIn(merged, it);
  const isHidden = (it: EditableItem): boolean => !it.alwaysOn && merged.items[it.path]?.hidden === true;
  const hiddenBeneath = (it: EditableItem): boolean => beneath.items[it.path]?.hidden === true;
  // The value to store for a visibility choice. Hiding writes `true` unless the
  // layers beneath already hide it. Showing writes an explicit `false` ONLY over an
  // ADOPTER hide (that is what the adopter layer needs), never over a workspace-
  // default hide: a personal layout cannot re-show what the workspace hid — the
  // pre-adopter rule, where showing always wrote nothing.
  const visibleValue = (it: EditableItem, visible: boolean): boolean | undefined => {
    if (!visible) return hiddenBeneath(it) ? undefined : true;
    const tenantHides = scope === 'user' && bundle.tenant.items[it.path]?.hidden === true;
    return adopter.items[it.path]?.hidden === true && !tenantHides ? false : undefined;
  };

  const titleIn = (cfg: MenuConfig, id: string, tier: FeatureTier): string => {
    const h = cfg.headers.find((x) => x.id === id);
    return navGroupTitle({ id, label: h?.label || id, custom: !!h?.label, labelKey: adopterHeaderKeys(adopter.headers, tier).get(id) }, tn);
  };

  // The selectable headers for a tier: built-in groups any item declares there +
  // custom headers assigned to it, ordered like the rail.
  const headersForTier = (tier: FeatureTier): { id: string; label: string }[] => {
    const ids: string[] = [];
    const seen = new Set<string>();
    const add = (id: string) => { if (!seen.has(id)) { seen.add(id); ids.push(id); } };
    for (const it of items) if (it.declaredTier === tier) add(effGroup(it));
    for (const h of merged.headers) if (h.tier === tier) add(h.id);
    ids.sort((a, b) => (merged.headers.find((h) => h.id === a)?.order ?? groupRank(a)) - (merged.headers.find((h) => h.id === b)?.order ?? groupRank(b)));
    return ids.map((id) => ({ id, label: titleIn(merged, id, tier) }));
  };

  // ── mutations on the active layer ──────────────────────────────────────────
  // A patch may carry `undefined` to CLEAR a field (back to the declared default).
  type ItemPatch = { group?: string | undefined; hidden?: boolean | undefined };
  const patchItem = (path: string, patch: ItemPatch) => {
    setWorking((w) => {
      const m: ItemPatch = { ...w.items[path], ...patch };
      const clean: ItemOverride = {};
      if (m.group !== undefined) clean.group = m.group;
      if (m.hidden !== undefined) clean.hidden = m.hidden;
      const items2 = { ...w.items };
      if (Object.keys(clean).length === 0) delete items2[path];
      else items2[path] = clean;
      return { ...w, items: items2 };
    });
  };

  const addHeader = (tier: FeatureTier, rawLabel: string) => {
    const label = rawLabel.trim();
    if (!label) return;
    setWorking((w) => ({
      ...w,
      // Mint against the layers beneath too: a custom id they already use would
      // otherwise be merged into (and silently take over) their header.
      headers: [...w.headers, { id: nextHeaderId([...beneath.headers, ...w.headers].map((h) => h.id)), tier, label, custom: true }],
    }));
  };

  const renameHeader = (id: string, tier: FeatureTier, label: string) => {
    setWorking((w) => {
      const existing = w.headers.find((h) => h.id === id);
      const headers = existing
        ? w.headers.map((h) => (h.id === id ? { ...h, label } : h))
        : [...w.headers, { id, tier, label } as HeaderDef];
      return { ...w, headers };
    });
  };

  const removeHeader = async (id: string) => {
    if (!(await confirm({ title: t('removeHeaderConfirm'), confirmLabel: t('remove'), danger: true }))) return;
    setWorking((w) => {
      const items2 = { ...w.items };
      // reassign items pinned to this header back to their declared group
      for (const [path, ov] of Object.entries(items2)) {
        if (ov.group === id) {
          const rest: ItemOverride = { ...ov };
          delete rest.group;
          if (Object.keys(rest).length === 0) delete items2[path];
          else items2[path] = rest;
        }
      }
      return { ...w, items: items2, headers: w.headers.filter((h) => h.id !== id) };
    });
  };

  const onSave = async () => {
    setSaving(true);
    try {
      if (scope === 'tenant') await saveTenant(working);
      else await saveUser(working);
      toast.success(t('saved'));
    } catch (err) {
      const msg = String(err);
      toast.error(scope === 'tenant' && /forbidden|403/.test(msg) ? t('tenantForbidden') : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const onReset = async () => {
    if (!(await confirm({ title: t('resetConfirm'), confirmLabel: t('reset'), danger: true }))) return;
    setSaving(true);
    try {
      if (scope === 'tenant') await saveTenant(EMPTY_MENU_CONFIG);
      else await saveUser(EMPTY_MENU_CONFIG);
      setWorking(EMPTY_MENU_CONFIG);
      toast.success(t('resetDone'));
    } catch (err) {
      const msg = String(err);
      toast.error(scope === 'tenant' && /forbidden|403/.test(msg) ? t('tenantForbidden') : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // ADR 0641 — EXHAUSTIVE, not a binary ternary. `FeatureTier` gained a fourth
  // member (`site`); the old `tier === 'workspace' ? main : admin` silently
  // labelled every non-workspace tier "Admin menu", which for a participant
  // surface at a clean URL is actively wrong. `tsc` cannot catch a total
  // ternary over strings, so this is written as a lookup that a new tier must
  // be added to.
  const TIER_LABEL_KEY: Record<FeatureTier, string> = {
    workspace: 'mainMenu', admin: 'adminMenu', site: 'siteMenu', public: 'publicMenu',
  };
  const tierLabel = (tier: FeatureTier): string => t(TIER_LABEL_KEY[tier]);

  // First load: the bundle seeds from EMPTY config, so show a busy cue until the
  // real config arrives (rather than flashing the empty editor).
  // Tested above the loading card: the read has no `.catch` upstream historically,
  // so a failure left `loading` true forever and this card spun. Now the provider
  // reports it, and an unread config must not be presented as an editable one —
  // Save writes a full override set.
  if (failed && bundle === EMPTY_MENU_CONFIG_BUNDLE) {
    return (
      <StateCard
        announce
        title={t('menuLoadFailedTitle')}
        body={t('menuLoadFailedBody')}
        action={<Button variant="secondary" onClick={() => window.location.reload()}>{t('menuRetry')}</Button>}
      />
    );
  }
  if (loading && bundle === EMPTY_MENU_CONFIG_BUNDLE) {
    return <StateCard loading title={t('loading')} />;
  }

  return (
    <div data-walkthrough="menu-settings.page" className="u-flex u-flex-col u-gap-4">
      <PageHeader
        eyebrow={tn('groupDeploymentCustomization', { defaultValue: 'Deployment & customization' })}
        title={t('title')}
        lede={t('lede')}
        actions={
          <div className="u-flex u-items-center u-gap-2">
            <Button variant="secondary" size="sm" onClick={() => void onReset()} disabled={saving}>{t('reset')}</Button>
            <Button variant="primary" size="sm" onClick={() => void onSave()} disabled={saving || !dirty}>
              {saving ? t('saving') : t('save')}
            </Button>
          </div>
        }
      />

      {/* Scope selector — a single-select toggle group (NOT a tabs widget: the
          editor below isn't a separate tabpanel). The shared tenant layer is
          itself a superadmin capability, so other admins never get a control
          whose only outcome is a backend denial. */}
      <div className="action-bar" role="group" aria-label={t('title')}>
        <Button aria-pressed={scope === 'user'} variant={scope === 'user' ? 'accent' : 'secondary'} size="sm" onClick={() => void switchScope('user')}>{t('scopeMine')}</Button>
        {authority.superadmin ? (
          <Button aria-pressed={scope === 'tenant'} variant={scope === 'tenant' ? 'accent' : 'secondary'} size="sm" onClick={() => void switchScope('tenant')}>{t('scopeTenant')}</Button>
        ) : null}
      </div>
      <p className="muted u-fs-12">{scope === 'user' ? t('scopeMineHint') : workspace ? t('scopeTenantHintNamed', { workspace }) : t('scopeTenantHint')}</p>
      <Notice variant="info">{scope === 'user' ? t('scopeMineConsequence') : t('scopeTenantConsequence')}</Notice>
      {/* Persistent aria-live region so the unsaved-changes notice is ANNOUNCED
          when it appears (a conditionally-mounted Notice never reaches AT). */}
      <div role="status" aria-live="polite" aria-atomic="true">
        {dirty ? <Notice variant="info">{t('unsaved')}</Notice> : null}
      </div>

      <div className="menu-settings-composer">
        <div>
        {items.length === 0 ? (
          <StateCard icon={<SettingsIcon size={20} />} title={t('noItems')} />
        ) : (
          <div className="card-grid">
          {EDIT_TIERS.map((tier) => {
            const headers = headersForTier(tier);
            return (
              <section key={tier} className="surface-card u-flex u-flex-col u-gap-3" aria-label={tierLabel(tier)}>
                <h2 className="u-fs-14">{tierLabel(tier)}</h2>
                {headers.map((h) => {
                  const headerItems = items.filter((it) => it.declaredTier === tier && effGroup(it) === h.id);
                  if (headerItems.length === 0 && !isCustomId(h.id)) return null;
                  return (
                    <div key={h.id} className="u-flex u-flex-col u-gap-2">
                      <HeaderRow
                        id={h.id}
                        tier={tier}
                        label={h.label}
                        deletable={isCustomId(h.id) && working.headers.some((x) => x.id === h.id)}
                        onRename={(v) => renameHeader(h.id, tier, v)}
                        onRemove={() => void removeHeader(h.id)}
                        renameLabel={t('rename')}
                        removeLabel={t('remove')}
                      />
                      <ul className="u-flex u-flex-col u-gap-2 u-list-none">
                        {headerItems.map((it) => (
                          <li key={it.path}>
                            <ItemRow
                              item={it}
                              groupId={h.id}
                              hidden={isHidden(it)}
                              suggestedGroupLabel={titleIn(beneath, groupIn(beneath, it), tier)}
                              headerOptions={headersForTier(tier)}
                              onHeader={(gid) => patchItem(it.path, { group: gid === groupIn(beneath, it) ? undefined : gid })}
                              onVisible={(v) => patchItem(it.path, { hidden: visibleValue(it, v) })}
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
                <AddHeader onAdd={(label) => addHeader(tier, label)} placeholder={t('headerNamePlaceholder')} addLabel={t('addHeader')} />
              </section>
            );
          })}
          </div>
        )}
        </div>
        <div className="menu-settings-preview"><MenuPreview workspace={preview.workspace} admin={preview.admin} /></div>
      </div>
    </div>
  );
}

function MenuPreview({ workspace, admin }: { workspace: NavGroup[]; admin: NavGroup[] }): JSX.Element {
  const { t } = useTranslation('navigation-settings');
  const { t: tn } = useTranslation('nav');
  const render = (groups: NavGroup[]) => groups.length === 0
    ? <p className="muted u-fs-12">{t('previewEmpty')}</p>
    : groups.map((group) => (
      <div key={group.id} className="u-flex u-flex-col u-gap-1">
        <strong className="u-fs-12">{navGroupTitle(group, tn)}</strong>
        <ul className="menu-preview-list">
          {group.items.map((item) => <li key={item.to}>{navLabel(item, tn)}</li>)}
        </ul>
      </div>
    ));
  return (
    <section className="surface-card u-flex u-flex-col u-gap-3" aria-labelledby="menu-preview-title">
      <div><h2 id="menu-preview-title" className="u-fs-14">{t('previewTitle')}</h2><p className="muted u-fs-12">{t('previewHint')}</p></div>
      <div className="menu-preview-columns">
        <div className="u-flex u-flex-col u-gap-2"><h3 className="u-fs-13">{t('mainMenu')}</h3>{render(workspace)}</div>
        <div className="u-flex u-flex-col u-gap-2"><h3 className="u-fs-13">{t('adminMenu')}</h3>{render(admin)}</div>
      </div>
    </section>
  );
}

function HeaderRow({ id, label, deletable, onRename, onRemove, renameLabel, removeLabel }: {
  id: string; tier: FeatureTier; label: string; deletable: boolean;
  onRename: (v: string) => void; onRemove: () => void; renameLabel: string; removeLabel: string;
}): JSX.Element {
  const [value, setValue] = useState(label);
  useEffect(() => { setValue(label); }, [label]);
  return (
    <div className="u-flex u-items-center u-gap-2">
      <TextField
        label={renameLabel}
        className="u-flex-1"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => { if (value.trim() && value !== label) onRename(value.trim()); }}
      />
      {deletable ? (
        <IconButton label={`${removeLabel}: ${label}`} title={removeLabel} onClick={onRemove} icon={<TrashIcon size={14} />} />
      ) : null}
      <input type="hidden" value={id} readOnly />
    </div>
  );
}

function ItemRow({ item, groupId, hidden, suggestedGroupLabel, headerOptions, onHeader, onVisible }: {
  item: EditableItem; groupId: string; hidden: boolean;
  /** The group the layers beneath the edited one put this entry in. */
  suggestedGroupLabel: string;
  headerOptions: { id: string; label: string }[];
  onHeader: (groupId: string) => void; onVisible: (v: boolean) => void;
}): JSX.Element {
  const { t } = useTranslation('navigation-settings');
  // ADR 0641 — exhaustive; see TIER_LABEL_KEY note above. A second copy of the
  // ternary lived here, so the bug had two sites and one fix would have left one.
  const DECLARED_TIER_LABEL_KEY: Record<FeatureTier, string> = {
    workspace: 'mainMenu', admin: 'adminMenu', site: 'siteMenu', public: 'publicMenu',
  };
  const declaredTierLabel = t(DECLARED_TIER_LABEL_KEY[item.declaredTier]);
  return (
    <div className="surface-card u-flex u-flex-col u-gap-3">
      <div className="u-minw-0">
        <div className="u-fs-13">{item.label}</div>
        <div className="muted u-fs-11">{t('suggested', { tier: declaredTierLabel, group: suggestedGroupLabel })}</div>
      </div>
      {/* The route's tier selects its shell and authority boundary (ADR 0203).
          Menu Settings may reorganize within that boundary, never advertise a
          route from a shell that cannot render it. */}
      <div className="u-flex u-items-center u-gap-3 u-flex-wrap">
        <span className="chip" title={t('tierLockedHint')}><LockIcon size={12} /> {declaredTierLabel}</span>
        {item.inPlace ? null : (
          <SelectField label={t('headerLabel')} value={groupId} onChange={(e) => onHeader(e.target.value)}>
            {headerOptions.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
          </SelectField>
        )}
        {item.alwaysOn ? (
          <span className="chip" title={t('alwaysOnHint')}><LockIcon size={12} /> {t('alwaysOn')}</span>
        ) : (
          <CheckboxField label={t('visible')} checked={!hidden} onChange={(e) => onVisible(e.target.checked)} />
        )}
      </div>
    </div>
  );
}

function AddHeader({ onAdd, placeholder, addLabel }: {
  onAdd: (label: string) => void; placeholder: string; addLabel: string;
}): JSX.Element {
  const [value, setValue] = useState('');
  const submit = () => { if (value.trim()) { onAdd(value.trim()); setValue(''); } };
  return (
    <div className="surface-form">
      <TextField label={addLabel} className="u-flex-1" value={value} placeholder={placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
      <Button variant="secondary" size="sm" onClick={submit} disabled={!value.trim()}><PlusIcon size={13} /> {addLabel}</Button>
    </div>
  );
}
