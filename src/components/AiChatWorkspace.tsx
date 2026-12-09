import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Square } from 'lucide-react';
import { useChatEngine, useWorkspaceSnapshot } from '../store/appStore.js';
import { buildDynamicSuggestedPrompts } from '../ui/copy.js';
import { ActiveSourcesIndicator, ChatOnboardingChecklist } from './ChatAssist.js';
import { ChatMessageRow } from './ChatMessageRow.js';
import { ProgressNotice } from './ProgressNotice.js';
import '../styles/advisor-apple-matte.css';

// Stable object so memoized message rows are not re-rendered by a new style prop.
const MESSAGE_ROW_STYLE = { maxWidth: 'min(920px, 88%)' } as const;

export function AiChatWorkspace({
  darkTheme = false,
  onAddAiKey,
  onConnectApp,
}: {
  darkTheme?: boolean;
  /** Opens the "Connect something" wizard on its AI key step. */
  onAddAiKey?: () => void;
  /** Opens the "Connect something" wizard on its business app step. */
  onConnectApp?: () => void;
}) {
  const { snapshot } = useWorkspaceSnapshot();
  const { messages, loading, sendMessage, stopGeneration } = useChatEngine();
  const [input, setInput] = useState('');
  const suggestedPrompts = buildDynamicSuggestedPrompts(snapshot);
  const chatIsEmpty = messages.every((m) => m.id === 'welcome');

  const lastUserText = [...messages].reverse().find((m) => m.role === 'user')?.text ?? '';
  const hasBusinessSources =
    snapshot.mcpServers.some((s) => s.enabled && s.connected) ||
    snapshot.dataApis.some((d) => d.enabled && d.connected);
  const looksLikeGreeting =
    /^(hi|hii+|hello|hey|thanks|thank\s+you|thx|ok|okay|good\s+(morning|afternoon|evening))[!.\s]*$/i.test(
      lastUserText.trim(),
    );
  const progressMessage =
    looksLikeGreeting || !hasBusinessSources
      ? `Waiting for ${snapshot.activeProvider?.label ?? 'AI'} response...`
      : `Checking your sources & waiting for ${snapshot.activeProvider?.label ?? 'AI'} response...`;
  const progressSlowHint =
    looksLikeGreeting || !hasBusinessSources
      ? 'The model provider is taking a moment to respond.'
      : 'Looking up enterprise apps (APIs, MCP tools) can take a little longer.';

  // Keep the newest bubble in view. We follow the bottom while the user is near it (streaming
  // tokens, progress notice, new replies) and stop following if they scroll up to read history.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const lastMessage = messages[messages.length - 1];
  const scrollToBottom = (behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior });
    else el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    if (stickToBottomRef.current) scrollToBottom();
  }, [messages.length, lastMessage?.text, lastMessage?.streaming, loading]);
  useEffect(() => {
    // Rich content (charts, tables) can grow after first paint: re-pin once it settles.
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) scrollToBottom();
    });
    Array.from(el.children).forEach((c) => ro.observe(c));
    return () => ro.disconnect();
  }, [messages.length]);

  const handleSubmit = (textToSend: string) => {
    if (!textToSend.trim() || loading) return;
    setInput('');
    stickToBottomRef.current = true;
    void sendMessage(textToSend);
  };

  return (
    <section
      aria-label="Integration Assistance Workspace"
      data-streaming={loading ? 'true' : 'false'}
      className={`apple-matte-advisor is-page${darkTheme ? ' is-dark' : ''}`}
    >
      <div className="advisor-liquid-bg" aria-hidden="true" />
      <div className="advisor-fog-layer" aria-hidden="true" />

      <div
        ref={scrollRef}
        className="advisor-messages"
        style={{ padding: '22px 28px 28px', gap: 14, scrollPaddingBottom: 28 }}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {messages.map((m) => (
          <ChatMessageRow
            key={m.id}
            message={m}
            darkTheme={darkTheme}
            streamingPlaceholder="Generating response..."
            style={MESSAGE_ROW_STYLE}
          />
        ))}
        {chatIsEmpty ? (
          <ChatOnboardingChecklist snapshot={snapshot} onAddAiKey={onAddAiKey} onConnectApp={onConnectApp} />
        ) : null}
        {loading ? (
          <div style={{ maxWidth: 'min(560px, 92%)' }}>
            <ProgressNotice
              message={progressMessage}
              slowAfterMs={12_000}
              slowHint={progressSlowHint}
            />
          </div>
        ) : null}
        {/* Spacer so the last bubble always clears the chips + composer edge. */}
        <div aria-hidden="true" style={{ flex: '0 0 12px' }} />
      </div>

      <div className="advisor-chips" style={{ padding: '6px 28px 10px' }}>
        {suggestedPrompts.map((p) => (
          <button key={p} type="button" className="advisor-chip" onClick={() => handleSubmit(p)}>
            {p}
          </button>
        ))}
      </div>

      <div className="advisor-composer-wrap" style={{ padding: '8px 24px 18px' }}>
        <ActiveSourcesIndicator snapshot={snapshot} />
        <form
          className="advisor-composer"
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmit(input);
          }}
        >
          <input
            type="text"
            className="advisor-input"
            style={{ fontSize: 14 }}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={
              snapshot.activeProvider
                ? `Message ${snapshot.activeProvider.label} (${snapshot.activeProvider.model})...`
                : 'Ask AI, or add an AI key and connect a business app to get started...'
            }
          />
          {loading ? (
            <button
              type="button"
              className="advisor-send-btn advisor-stop-btn"
              aria-label="Stop generating"
              title="Stop generating"
              onClick={stopGeneration}
            >
              <Square size={14} fill="currentColor" />
            </button>
          ) : (
            <button type="submit" className="advisor-send-btn" aria-label="Send message">
              <ArrowUp size={16} strokeWidth={2.5} />
            </button>
          )}
        </form>
      </div>
    </section>
  );
}
