import { useEffect } from 'react';
import { PRODUCT_NAME } from './site';

/** Each page names itself in the tab; the product's name follows. */
export function useTitle(page?: string): void {
  useEffect(() => {
    document.title = page ? `${page} · ${PRODUCT_NAME}` : PRODUCT_NAME;
  }, [page]);
}
