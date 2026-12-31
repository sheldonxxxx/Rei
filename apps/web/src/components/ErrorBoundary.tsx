import { Component, type ReactNode } from "react";
import { Button } from "@/components/primitives/button.tsx";

interface Props {
  children: ReactNode;
  /** What to show instead, or how to draw it (`retry` draws the children again). */
  fallback: ReactNode | ((retry: () => void) => ReactNode);
  /** When this changes (another page, a newer message) the children get another try. */
  resetKey?: unknown;
}

/**
 * Keeps an error thrown while drawing inside one part of the app. Without a boundary React removes everything, and the
 * whole window goes blank. React logs the error itself.
 */
export class ErrorBoundary extends Component<Props, { failed: boolean; key: unknown }> {
  override state = { failed: false, key: this.props.resetKey };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  static getDerivedStateFromProps(props: Props, state: { failed: boolean; key: unknown }) {
    return Object.is(props.resetKey, state.key) ? null : { failed: false, key: props.resetKey };
  }
  private retry = () => this.setState({ failed: false });
  override render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === "function" ? fallback(this.retry) : fallback;
  }
}

/** What a page shows when it could not be drawn. */
export function PageError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      className="grid flex-1 place-content-center justify-items-center gap-3.5 p-6 text-center text-muted-foreground"
      role="alert"
    >
      <p className="m-0">Something went wrong while showing this page.</p>
      <div className="flex gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
          Try again
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </div>
  );
}
