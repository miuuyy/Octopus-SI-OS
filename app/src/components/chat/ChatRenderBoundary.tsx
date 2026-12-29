import { Component, type ErrorInfo, type ReactNode } from "react";
import { OcButton } from "../../design-system/components";
import { useTranslate } from "../../i18n/I18nProvider";

type Props = {
  children: ReactNode;
  compact?: boolean;
  detail: string;
  resetKey: string;
  title: string;
};

type State = {
  componentStack: string;
  error: Error | null;
};

export class ChatRenderBoundary extends Component<Props, State> {
  state: State = { componentStack: "", error: null };

  static getDerivedStateFromError(error: Error): State {
    return { componentStack: "", error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const componentStack = info.componentStack ?? "";
    this.setState({ componentStack });
    void window.octopusTransport?.logClientEvent({
      level: "error",
      event: "renderer.chat_surface_failure",
      message: `${this.props.title}: ${error.stack || error.message}\n${componentStack}`.slice(0, 8_000),
    }).catch(() => undefined);
  }

  componentDidUpdate(previous: Props) {
    if (previous.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ componentStack: "", error: null });
    }
  }

  render() {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    const detail = `${error.stack || error.message}\n${componentStack}`.trim();
    return (
      <ChatRenderFailure
        compact={this.props.compact}
        detail={detail}
        onRetry={() => this.setState({ componentStack: "", error: null })}
        title={this.props.title}
        detailText={this.props.detail}
      />
    );
  }
}

function ChatRenderFailure({ compact, detail, title, detailText, onRetry }: {
  compact?: boolean;
  detail: string;
  title: string;
  detailText: string;
  onRetry: () => void;
}) {
  const t = useTranslate();
  return (
    <section className={`chat-render-failure${compact ? " is-compact" : ""}`} role="alert">
      <div className="chat-render-failure-copy">
        <strong>{title}</strong>
        <span>{detailText}</span>
      </div>
      <div className="chat-render-failure-actions">
        <OcButton onClick={() => void window.octopusTransport?.copyText(detail)} size="xs" variant="ghost">{t("chat.renderBoundary.copyDetails")}</OcButton>
        <OcButton onClick={onRetry} size="xs" variant="secondary">{t("chat.renderBoundary.tryAgain")}</OcButton>
      </div>
    </section>
  );
}
