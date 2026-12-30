import { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';

/** The row a link opened with `?focus=<id>` (e.g. Admin's "Do it myself"): scrolled to and highlighted once loaded. */
export function useFocusRow(ready: unknown) {
  const [params] = useSearchParams();
  const id = params.get('focus');
  // Once per focused row: a later quiet refresh of the list never scrolls the page back to it
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!id || !ready || done.current === id) return;
    const row = document.getElementById(`row-${id}`);
    if (!row) return;
    done.current = id;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('row-focus');
  }, [id, ready]);
}
