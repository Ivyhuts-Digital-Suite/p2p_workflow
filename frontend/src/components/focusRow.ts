import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';

/** The row a link opened with `?focus=<id>` (e.g. Admin's "Do it myself"): scrolled to and highlighted once loaded. */
export function useFocusRow(ready: unknown) {
  const [params] = useSearchParams();
  const id = params.get('focus');
  useEffect(() => {
    if (!id || !ready) return;
    const row = document.getElementById(`row-${id}`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('row-focus');
  }, [id, ready]);
}
