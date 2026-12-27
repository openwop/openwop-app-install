/**
 * ADR 1365 D5 — "only designers change design", as the editor sees it. The server decides
 * every save; this hides the controls that could only answer 403.
 */
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { getDesignPolicy, putDesignPolicy, type DesignPolicy } from './cmsClient.js';
import { designKeys } from './cmsSectionFields.js';

type Data = Record<string, unknown>;

/** True where the person may change words and not looks. */
export const DesignLock = createContext(false);
export const useDesignLock = (): boolean => useContext(DesignLock);

/** `next` with the design fields it had before. */
export function keepingDesign(type: string, was: Data, next: Data): Data {
  const out = { ...next };
  for (const key of designKeys(type)) {
    if (was[key] === undefined) delete out[key]; else out[key] = was[key];
  }
  return out;
}

export interface DesignPolicyState {
  /** Null while loading or after a failed read: nothing is hidden then. */
  policy: DesignPolicy | null;
  failed: boolean;
  retry: () => void;
  save: (next: { designersOnly: boolean; lockStructure: boolean }) => Promise<void>;
}
export function useDesignPolicy(orgId: string): DesignPolicyState {
  const [state, setState] = useState<{ orgId: string; policy: DesignPolicy | null; failed: boolean }>({ orgId: '', policy: null, failed: false });
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!orgId) return undefined;
    let live = true;
    getDesignPolicy(orgId)
      .then((policy) => { if (live) setState({ orgId, policy, failed: false }); })
      .catch((e: unknown) => {
        if (!live) return;
        console.warn('[cms] design policy read failed:', e instanceof Error ? e.message : e);
        setState({ orgId, policy: null, failed: true });
      });
    return () => { live = false; };
  }, [orgId, tries]);
  const save = useCallback(async (next: { designersOnly: boolean; lockStructure: boolean }) => {
    const policy = await putDesignPolicy(orgId, next);
    setState({ orgId, policy, failed: false });
  }, [orgId]);
  const retry = useCallback(() => setTries((n) => n + 1), []);
  // One organisation's answer never stands in for another's.
  const mine = state.orgId === orgId;
  return { policy: mine ? state.policy : null, failed: mine && state.failed, retry, save };
}
