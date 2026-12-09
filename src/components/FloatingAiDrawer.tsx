import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowUp,
  ChevronUp,
  GripVertical,
  Maximize2,
  Minimize2,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { useChatEngine, useWorkspaceSnapshot } from '../store/appStore.js';
import { buildDynamicSuggestedPrompts } from '../ui/copy.js';
import { ActiveSourcesIndicator, ChatOnboardingChecklist } from './ChatAssist.js';
import { ChatMessageRow } from './ChatMessageRow.js';
import '../styles/advisor-apple-matte.css';

interface DrawerPosition {
  left: number;
  top: number;
}

interface DragSession {
  mode: 'pointer' | 'mouse';
  pointerX: number;
  pointerY: number;
  originLeft: number;
  originTop: number;
  width: number;
  height: number;
}

const EDGE_MARGIN = 12;

function getViewportSize() {
  const vw = document.documentElement?.clientWidth || window.innerWidth || 1024;
  const vh = document.documentElement?.clientHeight || window.innerHeight || 768;
  return { vw, vh };
}

function clampDrawerPosition(
  left: number,
  top: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): DrawerPosition {
  const maxLeft = Math.max(EDGE_MARGIN, viewportWidth - width - EDGE_MARGIN);
  const maxTop = Math.max(EDGE_MARGIN, viewportHeight - height - EDGE_MARGIN);
  return {
    left: Math.round(Math.min(Math.max(EDGE_MARGIN, left), maxLeft)),
    top: Math.round(Math.min(Math.max(EDGE_MARGIN, top), maxTop)),
  };
}

function resolveDrawerDimensions(el: HTMLElement | null, collapsed: boolean) {
  const { vw, vh } = getViewportSize();
  const rect = el?.getBoundingClientRect();
  const fallbackWidth = Math.min(collapsed ? 340 : 420, Math.max(240, vw - 24));
  const fallbackHeight = collapsed ? 62 : Math.min(580, Math.max(240, vh - 96));
  const measuredWidth = el && el.offsetWidth > 0 ? el.offsetWidth : (rect?.width ?? 0);
  const measuredHeight = el && el.offsetHeight > 0 ? el.offsetHeight : (rect?.height ?? 0);
  const width = measuredWidth > 0 ? measuredWidth : fallbackWidth;
  const height = measuredHeight > 0 ? measuredHeight : fallbackHeight;
  const hasMeasuredRect = measuredWidth > 0 || measuredHeight > 0;
  return { vw, vh, rect, width, height, hasMeasuredRect };
}

export function FloatingAiDrawer({
  open,
  onClose,
  onOpenWorkspace,
  darkTheme = false,
  title = 'AI Assistant',
  onAddAiKey,
  onConnectApp,
}: {
  open: boolean;
  onClose: () => void;
  onOpenWorkspace?: () => void;
  darkTheme?: boolean;
  title?: string;
  onAddAiKey?: () => void;
  onConnectApp?: () => void;
}) {
  const { snapshot } = useWorkspaceSnapshot();
  const { messages, loading, sendMessage, stopGeneration } = useChatEngine();
  const suggestedPrompts = buildDynamicSuggestedPrompts(snapshot);
  const chatIsEmpty = messages.every((m) => m.id === 'welcome');

  const [collapsed, setCollapsed] = useState(false);
  const [input, setInput] = useState('');
  const [position, setPosition] = useState<DrawerPosition | null>(null);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const activeDragModeRef = useRef<'pointer' | 'mouse' | null>(null);
  const hasCustomPosition = position !== null;
  const isDragging = dragSession !== null;

  useEffect(() => {
    if (!open) {
      activeDragModeRef.current = null;
      setDragSession(null);
    }
  }, [open]);

  useEffect(() => {
    if (!dragSession) return;

    const updateFromCoords = (clientX: number, clientY: number) => {
      if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
      const { vw, vh } = getViewportSize();
      const dx = clientX - dragSession.pointerX;
      const dy = clientY - dragSession.pointerY;
      setPosition(
        clampDrawerPosition(
          dragSession.originLeft + dx,
          dragSession.originTop + dy,
          dragSession.width,
          dragSession.height,
          vw,
          vh,
        ),
      );
    };

    const handlePointerMove = (moveEvent: PointerEvent) => {
      updateFromCoords(moveEvent.clientX, moveEvent.clientY);
    };

    const handleMouseMove = (moveEvent: MouseEvent) => {
      updateFromCoords(moveEvent.clientX, moveEvent.clientY);
    };

    const stopDrag = () => {
      activeDragModeRef.current = null;
      setDragSession(null);
    };

    if (dragSession.mode === 'pointer') {
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', stopDrag);
      window.addEventListener('pointercancel', stopDrag);
    } else {
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('mouseup', stopDrag);
    }
    window.addEventListener('blur', stopDrag);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', stopDrag);
      window.removeEventListener('pointercancel', stopDrag);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', stopDrag);
      window.removeEventListener('blur', stopDrag);
    };
  }, [dragSession]);

  useEffect(() => {
    if (!open || !hasCustomPosition) return;
    const syncBounds = () => {
      const { vw, vh, width, height } = resolveDrawerDimensions(panelRef.current, collapsed);
      setPosition((prev) => {
        if (!prev) return prev;
        const clamped = clampDrawerPosition(prev.left, prev.top, width, height, vw, vh);
        return clamped.left === prev.left && clamped.top === prev.top ? prev : clamped;
      });
    };

    const raf = window.requestAnimationFrame(syncBounds);
    window.addEventListener('resize', syncBounds);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', syncBounds);
    };
  }, [open, collapsed, hasCustomPosition]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const baseSizeStyle: React.CSSProperties = collapsed
    ? {
      width: 'min(340px, calc(100vw - 24px))',
      height: 'auto',
    }
    : {
      width: 'min(420px, calc(100vw - 24px))',
      height: 'min(580px, calc(100vh - 96px))',
    };

  const panelStyle: React.CSSProperties = position
    ? {
      position: 'fixed',
      top: position.top,
      left: position.left,
      right: 'auto',
      bottom: 'auto',
      zIndex: 110,
      ...baseSizeStyle,
    }
    : {
      position: 'fixed',
      bottom: 18,
      right: 18,
      zIndex: 110,
      ...baseSizeStyle,
    };

  const startDragSession = (
    mode: 'pointer' | 'mouse',
    clientX: number,
    clientY: number,
    target: EventTarget | null,
    preventDefault: () => void,
  ) => {
    if (activeDragModeRef.current) return;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const elTarget = target instanceof HTMLElement ? target : null;
    if (elTarget?.closest('button, a, input, textarea, select, [data-no-drag="true"]')) {
      return;
    }

    preventDefault();
    const { vw, vh, rect, width, height, hasMeasuredRect } = resolveDrawerDimensions(
      panelRef.current,
      collapsed,
    );
    const originLeft = position
      ? position.left
      : hasMeasuredRect && rect
        ? rect.left
        : Math.max(EDGE_MARGIN, vw - width - 18);
    const originTop = position
      ? position.top
      : hasMeasuredRect && rect
        ? rect.top
        : Math.max(EDGE_MARGIN, vh - height - 18);

    activeDragModeRef.current = mode;
    setDragSession({
      mode,
      pointerX: clientX,
      pointerY: clientY,
      originLeft,
      originTop,
      width,
      height,
    });
  };

  const handleHeaderPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    startDragSession('pointer', e.clientX, e.clientY, e.target, () => e.preventDefault());
  };

  const handleHeaderMouseDown = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    startDragSession('mouse', e.clientX, e.clientY, e.target, () => e.preventDefault());
  };

  const handleHeaderDoubleClick = (e: ReactMouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, input, textarea, select, [data-no-drag="true"]')) {
      return;
    }
    setPosition(null);
  };

  const handleSubmit = (textToSend: string) => {
    if (!textToSend.trim() || loading) return;
    setInput('');
    void sendMessage(textToSend);
  };

  const subtitleLabel = snapshot.activeProvider
    ? snapshot.activeProvider.model
    : 'Not connected';

  return (
    <motion.div
      ref={panelRef}
      role="dialog"
      aria-modal="false"
      aria-label="Floating AI Assistant Window"
      data-streaming={loading ? 'true' : 'false'}
      data-dragging={isDragging ? 'true' : 'false'}
      initial={{ opacity: 0, scale: 0.96, y: 12 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ type: 'spring', stiffness: 360, damping: 30 }}
      className={`apple-matte-advisor${darkTheme ? ' is-dark' : ''}${collapsed ? ' is-minimized' : ''}${isDragging ? ' is-dragging' : ''}`}
      style={panelStyle}
    >
      <div className="advisor-liquid-bg" aria-hidden="true" />
      <div className="advisor-fog-layer" aria-hidden="true" />

      <header
        className="advisor-header"
        onPointerDown={handleHeaderPointerDown}
        onMouseDown={handleHeaderMouseDown}
        onDoubleClick={handleHeaderDoubleClick}
        title="Drag to move window · Double-click to reset position"
      >
        <div className="advisor-brand">
          <span className="advisor-drag-grip" aria-hidden="true">
            <GripVertical size={14} />
          </span>
          <span className="advisor-badge-icon">
            <Sparkles size={16} />
          </span>
          <div style={{ minWidth: 0 }}>
            <h2 className="advisor-title">{title}</h2>
            <p className="advisor-subtitle" style={{ margin: 0 }}>
              {subtitleLabel}
            </p>
          </div>
        </div>

        <div className="advisor-controls">
          {onOpenWorkspace ? (
            <button
              type="button"
              title="Maximize to full AI Workspace"
              aria-label="Open full AI chat page"
              onClick={() => {
                onClose();
                onOpenWorkspace();
              }}
              className="advisor-icon-btn"
            >
              <Maximize2 size={13} />
            </button>
          ) : null}
          <button
            type="button"
            title={collapsed ? 'Restore AI Chat' : 'Minimize AI Assistant'}
            aria-label={collapsed ? 'Expand AI Assistant' : 'Minimize AI Assistant'}
            onClick={() => setCollapsed((c) => !c)}
            className="advisor-icon-btn"
          >
            {collapsed ? <ChevronUp size={14} /> : <Minimize2 size={13} />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close AI Assistant"
            className="advisor-icon-btn"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      {!collapsed ? (
        <>
          <div className="advisor-messages">
            {messages.map((m) => (
              <ChatMessageRow key={m.id} message={m} darkTheme={darkTheme} streamingPlaceholder="Thinking..." />
            ))}
            {chatIsEmpty ? (
              <ChatOnboardingChecklist snapshot={snapshot} onAddAiKey={onAddAiKey} onConnectApp={onConnectApp} />
            ) : null}
          </div>

          <div className="advisor-chips">
            {suggestedPrompts.map((p) => (
              <button
                key={p}
                type="button"
                className="advisor-chip"
                onClick={() => handleSubmit(p)}
              >
                {p}
              </button>
            ))}
          </div>

          <div className="advisor-composer-wrap">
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
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask AI or run connected tools..."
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
                <button
                  type="submit"
                  className="advisor-send-btn"
                  aria-label="Send message"
                >
                  <ArrowUp size={16} strokeWidth={2.5} />
                </button>
              )}
            </form>
          </div>
        </>
      ) : null}
    </motion.div>
  );
}
