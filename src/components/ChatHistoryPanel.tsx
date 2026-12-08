import { useEffect } from 'react';
import { MessageSquare, Plus, Trash2 } from 'lucide-react';
import { useChatHistory, type ChatThreadSummary } from '../store/appStore.js';
import '../styles/chat-history.css';

function formatThreadTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/**
 * Left chat history side panel. Slides open/closed with `open`; lists saved threads (newest
 * first), highlights the open one, and offers "New chat". Selecting a thread loads it.
 */
export function ChatHistoryPanel({
  open,
  onNewChat,
  onThreadOpened,
}: {
  open: boolean;
  /** Called after a new chat was started (e.g. to switch to the chat view). */
  onNewChat: () => void;
  /** Called after a saved thread was opened (e.g. to switch to the chat view). */
  onThreadOpened: () => void;
}) {
  const {
    threads,
    activeThreadId,
    activeHasMessages,
    loading,
    chatBusy,
    error,
    openingThreadId,
    refreshThreads,
    openThread,
    deleteThread,
    startNewChat,
  } = useChatHistory();

  useEffect(() => {
    if (open) void refreshThreads();
  }, [open, refreshThreads]);

  const activeIsSaved = threads.some((t) => t.threadId === activeThreadId);

  const handleNewChat = () => {
    if (startNewChat()) onNewChat();
  };

  const handleOpen = async (thread: ChatThreadSummary) => {
    if (await openThread(thread.threadId)) onThreadOpened();
  };

  const handleDelete = async (thread: ChatThreadSummary) => {
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      if (!window.confirm(`Delete "${thread.title}"? This removes the chat permanently.`)) return;
    }
    await deleteThread(thread.threadId);
  };

  return (
    <aside
      className={`chat-history-panel${open ? ' is-open' : ''}`}
      aria-label="Chat history"
      aria-hidden={!open}
      data-open={open ? 'true' : 'false'}
    >
      {open ? (
        <div className="chat-history-inner">
          <button
            type="button"
            className="chat-history-new-btn"
            onClick={handleNewChat}
            disabled={chatBusy}
            title={chatBusy ? 'Wait for the current reply to finish' : 'Start a new chat'}
          >
            <Plus size={14} />
            <span>New chat</span>
          </button>

          <div className="chat-history-heading">Recent chats</div>
          {chatBusy ? (
            <div className="chat-history-status" role="status">
              Replying… you can switch chats when the answer finishes.
            </div>
          ) : loading && threads.length > 0 ? (
            <div className="chat-history-status" role="status">
              Updating…
            </div>
          ) : null}

          {error ? (
            <div role="alert" className="chat-history-error">
              {error}
            </div>
          ) : null}

          <ul className="chat-history-list" aria-label="Chat threads">
            {!activeIsSaved ? (
              <li>
                <div className="chat-history-item is-active is-placeholder" aria-current="true">
                  <MessageSquare size={13} aria-hidden="true" />
                  <span className="chat-history-title">{activeHasMessages ? 'Current chat' : 'New chat'}</span>
                </div>
              </li>
            ) : null}
            {threads.map((thread) => {
              const isActive = thread.threadId === activeThreadId;
              const isOpening = thread.threadId === openingThreadId;
              return (
                <li key={thread.threadId}>
                  <div className={`chat-history-item${isActive || isOpening ? ' is-active' : ''}`}>
                    <button
                      type="button"
                      className="chat-history-open-btn"
                      aria-current={isActive ? 'true' : undefined}
                      aria-busy={isOpening}
                      disabled={(chatBusy && !isActive) || Boolean(openingThreadId)}
                      onClick={() => void handleOpen(thread)}
                      title={thread.title}
                    >
                      <MessageSquare size={13} aria-hidden="true" />
                      <span className="chat-history-title">{thread.title}</span>
                      <span className="chat-history-time">
                        {isOpening ? 'Opening…' : formatThreadTime(thread.updatedAt)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="chat-history-delete-btn"
                      aria-label={`Delete chat: ${thread.title}`}
                      disabled={chatBusy && isActive}
                      onClick={() => void handleDelete(thread)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>

          {!loading && threads.length === 0 && !error ? (
            <p className="chat-history-empty">Your chats will appear here after the first message.</p>
          ) : null}
          {loading && threads.length === 0 ? <p className="chat-history-empty">Loading chats…</p> : null}
        </div>
      ) : null}
    </aside>
  );
}
