/**
 * A modal sheet that rises from the bottom of the screen — the counter's one
 * pattern for "stop and answer this" (drafts, adding a customer).
 *
 * Three ways out, always: the close button, a tap on the scrim, and Escape.
 * Focus moves into the sheet when it opens (to `[data-autofocus]` if there is
 * one, else its first button) and back to wherever it came from when it
 * closes.
 */
import { useEffect, useRef, type ReactNode } from 'react';
import { Icon } from './Icon';

/** Focus into a sheet on open, Escape to close, focus back where it came from. */
function useSheet(onClose: () => void): React.RefObject<HTMLDivElement> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // `[data-autofocus]` WINS over document order: the close button sits in
    // the header, above any field, and would otherwise always take focus.
    const sheet = ref.current;
    (sheet?.querySelector<HTMLElement>('[data-autofocus]') ?? sheet?.querySelector<HTMLElement>('button'))?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return ref;
}

export function Sheet({
  label,
  title,
  onClose,
  children,
}: {
  readonly label: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const ref = useSheet(onClose);
  return (
    <>
      <div className="sheet-scrim" aria-hidden="true" onClick={onClose} />
      <div ref={ref} className="modal-sheet" role="dialog" aria-modal="true" aria-label={label}>
        <span className="sheet-grip" aria-hidden="true" />
        <div className="modal-sheet-head">
          <h2 className="modal-sheet-title">{title}</h2>
          <button type="button" className="sheet-close pressable" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={20} />
          </button>
        </div>
        {children}
      </div>
    </>
  );
}
