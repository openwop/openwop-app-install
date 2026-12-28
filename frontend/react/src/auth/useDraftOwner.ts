/**
 * Whose browser-only draft this is. A draft with no server copy stays in the browser after
 * a sign-out, so its key must name the person, or the next person on a shared browser is
 * offered it.
 *
 * `person` is null when the page cannot tell who is here: signed out, or a session with no
 * storage subject (a password or company sign-in). It is also null once somebody else
 * signs in under a view that is still open, because the text on screen is not theirs.
 * Keep no draft then.
 */
import { useCallback, useEffect, useRef } from 'react';
import { getStorageSubject } from '../platform/storage.js';
import { useStorageSubject } from '../platform/useStorageSubject.js';
import { isOwnSignOut } from './shellIdentity.js';

export function useDraftOwner(): { person: string | null; mayWrite: () => boolean } {
  const state = useStorageSubject();
  const now = state.status === 'user' ? state.subject : null;
  const first = useRef<string | null>(null);
  first.current ??= now;
  const person = now === first.current ? now : null;
  // An earlier sign-out in this tab, before this person signed in again, is over.
  const signedOutBefore = useRef(false);
  useEffect(() => { if (person !== null) signedOutBefore.current = isOwnSignOut(); }, [person]);
  /** Ask right before writing: false once a sign-out has started or the person changed. */
  const mayWrite = useCallback(
    () => person !== null && getStorageSubject() === person && (!isOwnSignOut() || signedOutBefore.current),
    [person],
  );
  return { person, mayWrite };
}
