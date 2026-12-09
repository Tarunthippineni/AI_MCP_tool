import { useEffect, useRef, useState } from 'react';
import { AiChatWorkspace } from './components/AiChatWorkspace.js';
import { AppHeader } from './components/AppHeader.js';
import { ChatHistoryPanel } from './components/ChatHistoryPanel.js';
import { ConnectWizardModal, type ConnectWizardStep } from './components/ConnectWizardModal.js';
import { FloatingAiDrawer } from './components/FloatingAiDrawer.js';
import { HitlApprovalModal } from './components/HitlApprovalModal.js';
import { LoginScreen } from './components/LoginScreen.js';
import { PluginsModal } from './components/PluginsModal.js';
import { SettingsView, type SettingsTab } from './components/SettingsView.js';
import { SkillsManagerModal } from './components/SkillsManagerModal.js';
import {
  exportChatTranscriptMarkdown,
  hasMcpSetupInProgress,
  useAuthSession,
  useChatControls,
  useWorkspaceSnapshot,
} from './store/appStore.js';

const SETUP_POLL_MS = 2500;

type ActiveTab = 'workspace' | 'settings';

const SIDE_MENU_STORAGE_KEY = 'universal-ai-workspace.side-menu-open';

function readInitialSideMenuOpen(): boolean {
  try {
    const saved = window.localStorage.getItem(SIDE_MENU_STORAGE_KEY);
    if (saved === 'true') return true;
    if (saved === 'false') return false;
  } catch {
    // Ignore storage unavailability
  }
  return typeof window !== 'undefined' ? window.innerWidth >= 1024 : true;
}

export function App() {
  const { user, checked } = useAuthSession();
  const { snapshot, refreshSnapshot } = useWorkspaceSnapshot();
  // Lightweight subscription: the shell must not re-render on every streamed token.
  const { hitlRequest, hitlBusy, submitHitlDecision, clearConversation, getMessages } =
    useChatControls();
  const mcpSetupRunning = hasMcpSetupInProgress(snapshot);

  const [tab, setTab] = useState<ActiveTab>('workspace');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('connections');
  const [sideMenuOpen, setSideMenuOpen] = useState<boolean>(readInitialSideMenuOpen);
  const [miniOpen, setMiniOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [connectStep, setConnectStep] = useState<ConnectWizardStep | null>(null);
  const lastLoadedUserIdRef = useRef<string | null>(null);

  const darkTheme = user?.preferences.theme === 'dark';

  useEffect(() => {
    document.documentElement.setAttribute('data-advisor-theme', darkTheme ? 'dark' : 'light');
  }, [darkTheme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDE_MENU_STORAGE_KEY, String(sideMenuOpen));
    } catch {
      // Ignore storage errors
    }
  }, [sideMenuOpen]);

  // While an MCP package installs/connects in the background, refresh its live status so the
  // user sees progress (and the final "Connected") without reloading anything.
  useEffect(() => {
    if (!user || !mcpSetupRunning) return undefined;
    const timer = setInterval(() => void refreshSnapshot(), SETUP_POLL_MS);
    return () => clearInterval(timer);
  }, [user, mcpSetupRunning, refreshSnapshot]);

  // Sync landing preferences & encrypted plugin snapshot once per login user transition
  useEffect(() => {
    if (!user) {
      lastLoadedUserIdRef.current = null;
      return;
    }
    if (lastLoadedUserIdRef.current !== user.id) {
      lastLoadedUserIdRef.current = user.id;
      setTab(user.preferences?.defaultView === 'settings' ? 'settings' : 'workspace');
      setMiniOpen(Boolean(user.preferences?.autoOpenMini));
      void refreshSnapshot();
    }
  }, [user, refreshSnapshot]);

  if (!checked) {
    return (
      <div className="ai-login-screen">
        <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-muted)' }}>
          Unlocking encrypted workspace session...
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  // On narrow screens the history panel overlays the chat, so close it after a selection.
  const closeHistoryOnNarrowScreen = () => {
    if (typeof window !== 'undefined' && window.innerWidth <= 760) setSideMenuOpen(false);
  };

  // "New Chat" opens a fresh thread; earlier chats stay in the history panel.
  const handleNewChat = () => {
    clearConversation();
    setTab('workspace');
    closeHistoryOnNarrowScreen();
  };

  const handleThreadOpened = () => {
    setTab('workspace');
    closeHistoryOnNarrowScreen();
  };

  const handleExportChat = () => {
    const md = exportChatTranscriptMarkdown(getMessages());
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ai-chat-transcript-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="ai-app-shell"
      data-side-menu-open={sideMenuOpen ? 'true' : 'false'}
      data-has-wallpaper={user?.preferences.chatWallpaperUrl ? 'true' : 'false'}
      style={
        user?.preferences.chatWallpaperUrl
          ? {
              backgroundImage: `url("${user.preferences.chatWallpaperUrl.replace(/"/g, '\\"')}")`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundAttachment: 'fixed',
            }
          : undefined
      }
    >
      <AppHeader
        activeTab={tab}
        sideMenuOpen={sideMenuOpen}
        onToggleSideMenu={() => setSideMenuOpen((open) => !open)}
        onNewChat={handleNewChat}
        onToggleSettings={() => {
          setTab((curr) => (curr === 'settings' ? 'workspace' : 'settings'));
        }}
        onGoWorkspace={() => setTab('workspace')}
        onOpenAiKeys={() => {
          setSettingsTab('ai-keys');
          setTab('settings');
        }}
      />

      <div className="ai-app-body">
      <ChatHistoryPanel
        open={sideMenuOpen}
        onNewChat={() => {
          setTab('workspace');
          closeHistoryOnNarrowScreen();
        }}
        onThreadOpened={handleThreadOpened}
      />

      <main className={`ai-app-main ${tab === 'workspace' ? 'is-workspace-mode' : 'is-settings-mode'}`}>
        {tab === 'workspace' ? (
          <AiChatWorkspace
            darkTheme={darkTheme}
            onAddAiKey={() => setConnectStep('ai-key')}
            onConnectApp={() => setConnectStep('business-app')}
          />
        ) : (
          <SettingsView
            activeTab={settingsTab}
            onChangeTab={setSettingsTab}
            miniOpen={miniOpen}
            onToggleMiniWindow={() => setMiniOpen((o) => !o)}
            onExportChat={handleExportChat}
            onOpenWorkspace={() => setTab('workspace')}
            onOpenPlugins={() => setPluginsOpen(true)}
            onOpenSkills={() => setSkillsOpen(true)}
            onOpenConnect={() => setConnectStep('choose')}
          />
        )}
      </main>
      </div>

      <FloatingAiDrawer
        open={miniOpen}
        onClose={() => setMiniOpen(false)}
        onOpenWorkspace={() => setTab('workspace')}
        darkTheme={darkTheme}
        onAddAiKey={() => setConnectStep('ai-key')}
        onConnectApp={() => setConnectStep('business-app')}
      />

      <ConnectWizardModal
        open={connectStep !== null}
        initialStep={connectStep ?? 'choose'}
        onClose={() => setConnectStep(null)}
        onOpenAdvanced={() => setPluginsOpen(true)}
      />
      <PluginsModal open={pluginsOpen} onClose={() => setPluginsOpen(false)} />
      <SkillsManagerModal open={skillsOpen} onClose={() => setSkillsOpen(false)} />
      <HitlApprovalModal
        request={hitlRequest}
        busy={hitlBusy}
        onDecision={(approvalId, decision) => void submitHitlDecision(approvalId, decision)}
      />
    </div>
  );
}

export default App;