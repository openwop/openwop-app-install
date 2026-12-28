/** Test helpers for the create dialogs the list pages open from a button (issue 5921). */
import { fireEvent, screen, within } from '@testing-library/react';

/** Press the page's button (the empty list's card may repeat it) and return the dialog. */
export async function openCreate(name: string | RegExp): Promise<HTMLElement> {
  fireEvent.click((await screen.findAllByRole('button', { name }))[0]!);
  return screen.findByRole('dialog');
}

/** The dialog's own submit button; it may carry the same words as the page's button. */
export function createSubmit(name: string | RegExp): HTMLButtonElement {
  return within(screen.getByRole('dialog')).getByRole<HTMLButtonElement>('button', { name });
}
