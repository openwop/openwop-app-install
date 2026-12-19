/**
 * `chatLibrary` — the artifact library copy, split out of the eager `chat` area catalog so it
 * loads with its lazily-imported surface instead of on first paint (the `i18n` chunk sat
 * at its budget; check-bundle-budget.mjs names this split as the step instead of a raise).
 * Read ONLY by the surface files `namespaceSplit.test.ts` lists for this namespace, each
 * through `useTranslation(['chat', 'chatLibrary'])`, which suspends until this catalog loads.
 * Keys keep their names from `chat`.
 */
export const messages = {
  libraryEyebrow: 'LIBRARY',
  libraryTitle: 'Library',
  libraryLede: 'Your generated assets — documents, slide decks, images, designs, and media the AI has produced. Open any item to preview, compare revisions, and see its provenance.',
  libraryColName: 'Name',
  libraryColType: 'Type',
  libraryColSource: 'Source',
  libraryColModified: 'Modified',
  librarySourceRun: 'Run output',
  librarySourceDocument: 'Document',
  librarySourceMedia: 'Media',
  librarySearchPlaceholder: 'Search assets…',
  librarySearchAria: 'Search loaded assets by name',
  libraryNoMatch: 'No loaded asset matches',
  libraryClearSearch: 'Clear search',
  libraryAll: 'All',
  libraryImages: 'Images',
  libraryFiles: 'Files',
  libraryViewTable: 'Table',
  libraryEmpty: 'No assets yet. Generate a document, deck, image, or design and it\'ll appear here.',
  libraryUnavailableTitle: 'Couldn\'t load your library',
  libraryUnavailableBody: 'A loading problem, not an empty library — anything you have generated is still there. Reload before regenerating.',
  libraryMorePagesTitle: 'No matches on this page',
  libraryMorePagesBody: 'None of the loaded items match this filter — load more to keep looking.',
  libraryLoading: 'Loading…',
  libraryLoadMore: 'Load more',
  libraryError: 'Could not load the library. Please try again.',
} as const;
