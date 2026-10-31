import { useEffect, useState } from 'react';
import { ondcInstallApi } from './api';

/*
 * Whether the ONDC Setup wizard has been finished — read once, shared by the sidebar filter and
 * every page wrapper, and flipped straight away when the wizard's Finish succeeds.
 * Until it's finished, only the Setup wizard is shown (the server locks the console API too).
 */
let snapshot = { loading: true, completed: false, canSetup: false };
let pending = null;
const listeners = new Set();

const publish = (next) => {
  snapshot = { ...snapshot, ...next };
  listeners.forEach((fn) => fn(snapshot));
};

export const loadSetup = (force = false) => {
  if (pending && !force) return pending;
  pending = ondcInstallApi.state()
    .then((s) => publish({ loading: false, completed: Boolean(s?.completed_at), canSetup: Boolean(s?.can_setup) }))
    // can't read it (no permission, server down): keep everything locked
    .catch(() => publish({ loading: false, completed: false, canSetup: false }));
  return pending;
};

export const markSetupComplete = () => publish({ loading: false, completed: true });

/** { loading, completed, canSetup } */
export function useOndcSetup() {
  const [state, setState] = useState(snapshot);
  useEffect(() => {
    listeners.add(setState);
    setState(snapshot);
    loadSetup();
    return () => listeners.delete(setState);
  }, []);
  return state;
}
