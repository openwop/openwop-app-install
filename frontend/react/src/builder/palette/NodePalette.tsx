/**
 * Left sidebar: searchable, collapsible draggable palette.
 *
 * Three tiers:
 *   1. Search input filters by label / typeId / description / pack name
 *   2. Category sections (Flow / Data / Control / AI / Integration) — collapsible
 *   3. Pack sub-sections within each category (one per pack name; host-local
 *      nodes group under "Built-in") — collapsible
 *
 * Drag payload: `application/openwop-node-kind` carries the BuilderNodeKind
 * string; the canvas's onDrop creates a node at the drop point.
 *
 * The palette merges the local static catalog with whatever the backend's
 * `/host/openwop-app/node-catalog` endpoint advertises — that pulls in registry
 * packs (core.openwop.ai, core.openwop.http, …) installed at boot. The
 * "Registry" button opens the live pack browser (all published packs).
 */

import { Button } from '../../ui/Button.js';
import { PaletteDescribe, PaletteSuggestions } from '../pair/InspectorPair.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { useTranslation } from 'react-i18next';
import { type NodeCatalogEntry } from './nodeCatalog.js';
import { loadDynamicCatalog, useCatalog, catalogEntryByTypeId } from './catalogRegistry.js';
import { expandQuery } from './searchAliases.js';
import { CATEGORY_LABEL_KEYS } from './categoryLabels.js';
import { PALETTE_MIME } from '../canvas/BuilderCanvas.js';
import type { NodeCategory } from '../schema/workflow.js';
import { useBuilderStore } from '../store/builderStore.js';
import { PackBrowser } from '../../registry/PackBrowser.js';
import { ChevronRightIcon, ChevronDownIcon, XIcon } from '../../ui/icons/index.js';


const CATEGORY_ORDER: NodeCategory[] = ['flow', 'data', 'control', 'ai', 'integration', 'journey'];

/** ADR 1254 §3.4 — journey mode's order: the journey group first, the rest unchanged. */
export const JOURNEY_FIRST_CATEGORY_ORDER: readonly NodeCategory[] = ['journey', ...CATEGORY_ORDER.filter((c) => c !== 'journey')];

const BUILTIN_SUBSECTION = '__builtin__';

/**
 * Derive a sub-section key for a catalog entry. Pack-sourced nodes group by
 * their full pack name (e.g., `core.openwop.flow`); host-local nodes group
 * under a single "Built-in" bucket.
 */
function subsectionKey(entry: NodeCatalogEntry): string {
  return entry.packName ?? BUILTIN_SUBSECTION;
}

/** Display label for a sub-section. Strips the `core.openwop.` prefix when
 *  present so users see `flow` / `data` / `http` rather than the full
 *  reverse-DNS pack name. */
function subsectionLabel(key: string): string {
  if (key.startsWith('core.openwop.')) return key.slice('core.openwop.'.length);
  if (key.startsWith('vendor.')) return key.slice('vendor.'.length);
  if (key.startsWith('community.')) return key.slice('community.'.length);
  return key;
}

interface Filtered {
  byCategory: Map<NodeCategory, Map<string, NodeCatalogEntry[]>>;
  totalMatches: number;
  /** Brand tokens that contributed alias terms (drives the explainer line). */
  aliasedBrands: readonly string[];
}

function filterAndGroup(catalog: NodeCatalogEntry[], query: string): Filtered {
  // Brand-alias recall (day-1 UX P4): "gmail"/"outlook"/"jira" expand to the
  // capability terms the provider-agnostic catalog actually uses (ADR 0186) —
  // an entry matches when ANY expanded term hits. Raw query always kept.
  const { terms, brands } = expandQuery(query);
  const byCategory = new Map<NodeCategory, Map<string, NodeCatalogEntry[]>>();
  for (const c of CATEGORY_ORDER) byCategory.set(c, new Map());
  let totalMatches = 0;
  for (const entry of catalog) {
    if (terms.length > 0) {
      const haystack = `${entry.label} ${entry.typeId} ${entry.description} ${entry.packName ?? ''}`.toLowerCase();
      if (!terms.some((term) => haystack.includes(term))) continue;
    }
    const cat = byCategory.get(entry.category);
    if (!cat) continue;
    const sub = subsectionKey(entry);
    let arr = cat.get(sub);
    if (!arr) {
      arr = [];
      cat.set(sub, arr);
    }
    arr.push(entry);
    totalMatches++;
  }
  return { byCategory, totalMatches, aliasedBrands: brands };
}

export function NodePalette({ categoryOrder = CATEGORY_ORDER }: { categoryOrder?: readonly NodeCategory[] } = {}) {
  const { t } = useTranslation('builder');
  useEffect(() => {
    loadDynamicCatalog();
  }, []);

  const catalog = useCatalog();
  const [query, setQuery] = useState('');
  // UX_UPGRADE-workflows-builder P2 — the '/' shortcut (BuilderShell) requests
  // focus here via a store nonce (the NodeConnections focusRequest pattern,
  // baselined at mount so a stale nonce never replays and steals focus).
  const searchRef = useRef<HTMLInputElement | null>(null);
  const focusReq = useBuilderStore((s) => s.paletteSearchFocusRequest);
  const lastFocusReq = useRef(focusReq);
  useEffect(() => {
    if (focusReq === lastFocusReq.current) return;
    lastFocusReq.current = focusReq;
    searchRef.current?.focus();
    searchRef.current?.select();
  }, [focusReq]);
  const [browserOpen, setBrowserOpen] = useState(false);
  const installedTypeIds = useMemo(() => new Set(catalog.map((e) => e.typeId)), [catalog]);
  // §A6 — "use in builder": drop an installed pack node onto the canvas.
  const addNode = useBuilderStore((s) => s.addNode);
  const nodeCount = useBuilderStore((s) => s.nodes.length);
  // Track *expanded* sections, not collapsed. Default = empty = everything
  // collapsed. Searching force-expands all sections so matches are visible
  // regardless of saved state (see `searching` checks in the render below).
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(() => new Set());
  const [expandedPacks, setExpandedPacks] = useState<Set<string>>(() => new Set());

  const { byCategory, totalMatches, aliasedBrands } = useMemo(() => filterAndGroup(catalog, query), [catalog, query]);

  const trimmedQuery = query.trim();
  const searching = trimmedQuery.length > 0;

  const toggleCategory = (cat: NodeCategory) => {
    setExpandedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  };

  const togglePack = (key: string) => {
    setExpandedPacks((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <aside className="builder-palette">
      <div className="builder-palette-header">
        <div className="u-flex u-items-center u-gap-2">
          <h3 className="builder-palette-title u-flex-1">{t('nodes')}</h3>
          <Button
            variant="secondary" className="u-pad-2x8 u-fs-11 u-minh-0"
            onClick={() => setBrowserOpen(true)}
            title={t('registryTitle')}
          >
            {t('registry')}
          </Button>
        </div>
        <p className="builder-palette-hint muted">{t('dragOntoCanvas')}</p>
        <div className="builder-palette-search">
          <input
            ref={searchRef}
            type="search"
            className="builder-palette-search-input"
            placeholder={t('searchNodesPlaceholder')}
            aria-label={t('searchNodesPlaceholder')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          {searching ? (
            <button
              type="button"
              className="builder-palette-search-clear"
              onClick={() => setQuery('')}
              aria-label={t('clearSearch')}
            >
              <XIcon size={14} />
            </button>
          ) : null}
        </div>
        {searching ? (
          <p className="builder-palette-search-summary muted">
            {t('matchCount', { count: totalMatches })}
          </p>
        ) : null}
        {searching && aliasedBrands.length > 0 && totalMatches > 0 ? (
          <p className="builder-palette-search-summary muted" role="status">
            {t('aliasHint', { brand: aliasedBrands.join(', ') })}
          </p>
        ) : null}
      </div>

      {!searching ? <PaletteSuggestions /> : null}

      {searching && totalMatches === 0 ? (
        <div className="builder-palette-empty">
          <p className="muted u-m-0">{t('noNodesMatch')}</p>
          <PaletteDescribe query={query} />
        </div>
      ) : null}

      {categoryOrder.map((cat) => {
        const subsections = byCategory.get(cat);
        if (!subsections || subsections.size === 0) return null;
        const total = [...subsections.values()].reduce((n, arr) => n + arr.length, 0);
        // Default: collapsed. Open when the user has toggled it OR a search is active
        // (searching force-expands every section so all hits are visible).
        const categoryCollapsed = !searching && !expandedCategories.has(cat);
        const subKeys = [...subsections.keys()].sort((a, b) => {
          // Built-in first, then alphabetical.
          if (a === BUILTIN_SUBSECTION) return -1;
          if (b === BUILTIN_SUBSECTION) return 1;
          return a.localeCompare(b);
        });
        return (
          <section key={cat} className="builder-palette-group">
            <button
              type="button"
              className="builder-palette-group-label"
              onClick={() => toggleCategory(cat)}
              aria-expanded={!categoryCollapsed}
            >
              <span className="builder-palette-disclosure u-iflex" aria-hidden>
                {categoryCollapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
              </span>
              <span className="builder-palette-group-name">{t(CATEGORY_LABEL_KEYS[cat])}</span>
              <span className="builder-palette-group-count">{total}</span>
            </button>

            {categoryCollapsed
              ? null
              : subKeys.map((subKey) => {
                  const entries = subsections.get(subKey) ?? [];
                  if (entries.length === 0) return null;
                  // Only render a sub-section header when this category has multiple sub-sections.
                  // Single-subsection categories render as a flat list (keeps the small-category UX clean).
                  const showSubHeader = subsections.size > 1;
                  const packCollapseKey = `${cat}:${subKey}`;
                  const packCollapsed = showSubHeader && !searching && !expandedPacks.has(packCollapseKey);
                  return (
                    <div key={subKey} className="builder-palette-subgroup">
                      {showSubHeader ? (
                        <button
                          type="button"
                          className="builder-palette-subgroup-label"
                          onClick={() => togglePack(packCollapseKey)}
                          aria-expanded={!packCollapsed}
                          title={subKey === BUILTIN_SUBSECTION ? t('hostLocalNodesTitle') : subKey}
                        >
                          <span className="builder-palette-disclosure u-iflex" aria-hidden>
                            {packCollapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
                          </span>
                          <span className="builder-palette-subgroup-name">{subKey === BUILTIN_SUBSECTION ? t('paletteBuiltin') : subsectionLabel(subKey)}</span>
                          <span className="builder-palette-subgroup-count">{entries.length}</span>
                        </button>
                      ) : null}
                      {packCollapsed
                        ? null
                        : entries.map((entry) => (
                            <PaletteItem
                              key={entry.typeId}
                              entry={entry}
                              onAdd={() => {
                                // Keyboard/click parity with drag-to-canvas (and the
                                // PackBrowser path): stagger repeated adds so they
                                // don't stack exactly.
                                const offset = (nodeCount % 6) * 36;
                                addNode(entry.kind, { x: 140 + offset, y: 120 + offset });
                              }}
                            />
                          ))}
                    </div>
                  );
                })}
          </section>
        );
      })}
      {browserOpen && (
        <PackBrowser
          installedTypeIds={installedTypeIds}
          onClose={() => setBrowserOpen(false)}
          onUseNode={(typeId) => {
            const entry = catalogEntryByTypeId(typeId);
            if (!entry) return;
            // Stagger drops so repeated adds don't stack exactly.
            const offset = (nodeCount % 6) * 36;
            addNode(entry.kind, { x: 140 + offset, y: 120 + offset });
            setBrowserOpen(false);
          }}
        />
      )}
    </aside>
  );
}

function PaletteItem({ entry, onAdd }: { entry: NodeCatalogEntry; onAdd: () => void }) {
  const { t } = useTranslation('builder');
  const onDragStart = (e: React.DragEvent) => {
    e.dataTransfer.setData(PALETTE_MIME, entry.kind);
    e.dataTransfer.effectAllowed = 'copy';
  };
  const missing = entry.missingHostSurfaces ?? [];
  const blocked = missing.length > 0;
  const titleParts = [entry.typeId];
  if (entry.description) titleParts.push(entry.description);
  if (blocked) {
    titleParts.push(t('paletteItemBlockedTitle', { caps: missing.join(', ') }));
  }
  return (
    <div
      className={`builder-palette-item${blocked ? ' builder-palette-item-blocked' : ''}`}
      draggable
      onDragStart={onDragStart}
      // Keyboard-accessible alternative to drag (WCAG 2.1.1 Keyboard / 2.5.7
      // Dragging Movements): the item is operable as a button — Enter/Space or
      // click adds the node to the canvas at a staggered default position.
      // Drag stays for pointer users. `[role=button]:focus-visible` already
      // gets the global focus ring (global.css §11).
      role="button"
      tabIndex={0}
      onClick={onAdd}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onAdd(); }
      }}
      aria-label={t('paletteItemAddAria', { label: entry.label })}
      title={titleParts.join('\n\n')}
    >
      <span
        className="builder-palette-item-badge"
        style={{ background: entry.accent }}
      >
        {entry.badge}
      </span>
      <span className="builder-palette-item-label">{entry.label}</span>
      {blocked ? (
        <span
          role="img"
          className="builder-palette-item-host-warn"
          aria-label={t('paletteItemHostWarnAria', { caps: missing.join(', ') })}
        >
          {t('paletteItemHostWarn')}
        </span>
      ) : null}
    </div>
  );
}
