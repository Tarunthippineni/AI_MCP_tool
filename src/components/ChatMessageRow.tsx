import { memo, type CSSProperties } from 'react';
import type { ChatMessage } from '../store/appStore.js';
import { ToolExecutionRows } from './ChatAssist.js';
import { RichAiMessageContent } from './RichAiMessageContent.js';

/**
 * One chat message. Memoized: while an answer streams, only the streaming message changes
 * identity, so earlier messages (and their Markdown/table rendering) are not re-rendered.
 */
export const ChatMessageRow = memo(function ChatMessageRow({
  message,
  darkTheme,
  streamingPlaceholder,
  style,
}: {
  message: ChatMessage;
  darkTheme: boolean;
  streamingPlaceholder: string;
  style?: CSSProperties;
}) {
  return (
    <div className={message.role === 'user' ? 'msg-user' : 'msg-assistant'} style={style}>
      {message.toolExecutions && message.toolExecutions.length > 0 ? (
        <ToolExecutionRows executions={message.toolExecutions} at={message.timestamp} />
      ) : null}
      {message.role === 'assistant' ? (
        <RichAiMessageContent
          text={message.text || (message.streaming ? streamingPlaceholder : '')}
          isDark={darkTheme}
        />
      ) : (
        <div>{message.text}</div>
      )}
    </div>
  );
});
