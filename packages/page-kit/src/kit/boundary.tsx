import { errorMessage } from "@rakazo/core";
import type { ReactNode } from "react";
import { Component, createContext } from "react";

/** The host's translated "couldn't be shown" title, for the page and for each section. */
export const ErrorTitle = createContext("This page couldn't be shown.");

export function ErrorPanel({ title, message }: { title: string; message: string }) {
  return (
    <div className="rk-error" role="alert">
      <p className="rk-error-title">{title}</p>
      <pre>{message}</pre>
    </div>
  );
}

/** Contains a render error, so one broken section leaves the rest of the page readable. */
export class ErrorBoundary extends Component<{ children?: ReactNode }, { message: string | null }> {
  static override contextType = ErrorTitle;
  declare context: string;
  override state = { message: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    return { message: errorMessage(error) };
  }
  override componentDidUpdate(prevProps: { children?: ReactNode }) {
    // New content (say, after the reader picks another period) gets a fresh try. Unchanged
    // content that throws again keeps its panel, so a repeat error cannot loop.
    if (this.state.message !== null && this.props.children !== prevProps.children) {
      this.setState({ message: null });
    }
  }
  override render() {
    return this.state.message === null ? (
      this.props.children
    ) : (
      <ErrorPanel title={this.context} message={this.state.message} />
    );
  }
}
