import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../api/client';
import { toast } from '../components/overlays';

/** Loads data on mount (and when `deps` change); exposes `reload` for after mutations. */
export function useApi<T>(loader: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(loader, deps);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await load());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // The data as last shown, to tell whether a quiet refresh brought anything new
  const shown = useRef<string | null>(null);
  useEffect(() => {
    shown.current = data === null ? null : JSON.stringify(data);
  }, [data]);

  /**
   * A quiet refresh: no spinner, the data stays on screen, a passing failure is ignored (the next tick tries again).
   * The data is replaced only when it changed, and then `label` (if given) is shown in a small toast.
   */
  const refresh = useCallback(
    async (label?: string) => {
      try {
        const next = await load();
        const signature = JSON.stringify(next);
        if (signature === shown.current) return false;
        const hadData = shown.current !== null;
        setData(next);
        setError(null);
        if (label && hadData) toast(label, 'info', 4000);
        return true;
      } catch {
        return false;
      }
    },
    [load],
  );

  return { data, error, loading, reload, refresh };
}

/** Someone is in the middle of something: a dialog is open, or they are typing in a field. Refreshes wait. */
const isBusyEditing = () => {
  if (document.querySelector('.modal-backdrop, [role="dialog"], [aria-modal="true"]')) return true;
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
};

/**
 * Keeps a page current without a reload: runs `refresh` every `intervalMs` while the tab is visible, and as soon as
 * the tab is shown or focused again. Paused while the tab is hidden or someone is editing; never two at once.
 */
export function useLiveRefresh(refresh: () => Promise<unknown>, intervalMs = 30_000) {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    let running = false;
    const tick = async () => {
      if (running || document.visibilityState !== 'visible' || isBusyEditing()) return;
      running = true;
      try {
        await latest.current();
      } catch {
        /* the next tick tries again */
      } finally {
        running = false;
      }
    };
    const onShown = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    const timer = window.setInterval(() => void tick(), intervalMs);
    document.addEventListener('visibilitychange', onShown);
    window.addEventListener('focus', onShown);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onShown);
      window.removeEventListener('focus', onShown);
    };
  }, [intervalMs]);
}

/** Runs a mutation, surfacing its error and refreshing data on success. An optional message confirms it with a toast. */
export function useAction(onSuccess?: () => unknown) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async (fn: () => Promise<unknown>, successMessage?: string) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
        await onSuccess?.();
        if (successMessage) toast(successMessage);
        return true;
      } catch (err) {
        setError(errorMessage(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [onSuccess],
  );

  return { run, error, busy, clearError: () => setError(null) };
}
