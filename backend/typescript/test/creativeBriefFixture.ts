/**
 * The smallest set of creative directions a visual brief may be APPROVED with
 * (Campaign Studio CRV-02: two directions, each with a reason). A test that walks a
 * brief to `approved` creates it with these.
 */
export const TWO_DIRECTIONS = [
  { label: 'Product in use', rationale: 'Shows the outcome first.' },
  { label: 'Before and after', rationale: 'Makes the change visible.' },
] as const;
