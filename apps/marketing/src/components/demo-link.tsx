import type { ComponentProps } from 'react';
import { Link } from 'react-router';
import { prefetchDemo } from '@/lib/chunks';

/** A link to /demo that starts loading the demo page on hover, focus or touch. */
export function DemoLink(props: Omit<ComponentProps<typeof Link>, 'to'>) {
  return <Link to="/demo" onPointerEnter={prefetchDemo} onFocus={prefetchDemo} onTouchStart={prefetchDemo} {...props} />;
}
