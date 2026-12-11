import { RefreshCw } from 'lucide-react';
import { Component, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

/**
 * A page's code is loaded when it is opened. If that fails — the network
 * dropped, or a new version was deployed and the old file is gone — say so
 * and offer a reload, instead of a blank page.
 */
export class ChunkBoundary extends Component<{ children: ReactNode; resetKey: string }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidUpdate(prev: { resetKey: string }): void {
    if (prev.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false });
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" className="mx-auto max-w-xl px-4 py-24 text-center sm:px-6">
        <h1 className="text-2xl font-bold tracking-tight">This page did not load.</h1>
        <p className="mt-3 text-muted-foreground">Check your connection, then try again.</p>
        <Button className="mt-8" onClick={() => window.location.reload()}>
          <RefreshCw /> Try again
        </Button>
      </div>
    );
  }
}
