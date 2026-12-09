import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BookOpen,
  Check,
  Download,
  Edit3,
  ExternalLink,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  Image,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Sun,
  Trash2,
  User,
  X,
} from 'lucide-react';
import {
  PROVIDER_LABELS,
  fetchUsageSummary,
  resetUsageCounters,
  saveUsageSettings,
  useAuthSession,
  useWorkspaceSnapshot,
  type SessionSummaryDto,
  type UsageSummaryDto,
} from '../store/appStore.js';
import { UI_COPY } from '../ui/copy.js';
import { ConnectionCards } from './ConnectionCards.js';
import '../styles/app-header.css';

export type SettingsTab = 'connections' | 'workspace' | 'ai-keys' | 'account';

function isValidAvatarUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function SettingsView({
  activeTab,
  onChangeTab,
  miniOpen,
  onToggleMiniWindow,
  onExportChat,
  onOpenWorkspace,
  onOpenPlugins,
  onOpenSkills,
  onOpenConnect,
}: {
  activeTab: SettingsTab;
  onChangeTab: (tab: SettingsTab) => void;
  miniOpen: boolean;
  onToggleMiniWindow: () => void;
  onExportChat: () => void;
  onOpenWorkspace: () => void;
  /** Opens the full 3-tab Plugins modal ("Advanced"). */
  onOpenPlugins: () => void;
  onOpenSkills: () => void;
  /** Opens the plain-language "Connect something" wizard. */
  onOpenConnect: () => void;
}) {
  const {
    user,
    updateProfile,
    logout,
    listActiveSessions,
    revokeSession,
    revokeOtherSessions,
  } = useAuthSession();
  const { snapshot, updateProvider } = useWorkspaceSnapshot();

  const [editingProfile, setEditingProfile] = useState(false);
  const [name, setName] = useState(user?.name ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [username, setUsername] = useState(user?.username ?? '');
  const [role, setRole] = useState(user?.role ?? '');
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? '');
  const [wallpaperUrl, setWallpaperUrl] = useState(user?.preferences.chatWallpaperUrl ?? '');
  const [wallpaperSaving, setWallpaperSaving] = useState(false);
  const [wallpaperError, setWallpaperError] = useState('');
  const wallpaperFileRef = useRef<HTMLInputElement>(null);

  const [editingPrefs, setEditingPrefs] = useState(false);
  const [systemInstruction, setSystemInstruction] = useState(
    user?.preferences.systemInstruction ?? '',
  );
  const [defaultView, setDefaultView] = useState<'workspace' | 'settings'>(
    user?.preferences.defaultView ?? 'workspace',
  );
  const [autoOpenMini, setAutoOpenMini] = useState(
    Boolean(user?.preferences.autoOpenMini),
  );
  const [hitlConfirmMutations, setHitlConfirmMutations] = useState(
    user?.preferences.hitlConfirmMutations ?? true,
  );

  const [newPin, setNewPin] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');

  const [sessions, setSessions] = useState<SessionSummaryDto[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);

  const [usage, setUsage] = useState<UsageSummaryDto | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageBusy, setUsageBusy] = useState(false);
  const [userQuotaInput, setUserQuotaInput] = useState('100000');
  const [unlimitedQuota, setUnlimitedQuota] = useState(false);

  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [saving, setSaving] = useState(false);

  const syncFormFieldsFromUser = useCallback(() => {
    if (!user) return;
    setName(user.name);
    setEmail(user.email);
    setUsername(user.username);
    setRole(user.role);
    setAvatarUrl(user.avatarUrl);
    setWallpaperUrl(user.preferences.chatWallpaperUrl ?? '');
    setSystemInstruction(user.preferences.systemInstruction);
    setDefaultView(user.preferences.defaultView);
    setAutoOpenMini(Boolean(user.preferences.autoOpenMini));
    setHitlConfirmMutations(user.preferences.hitlConfirmMutations ?? true);
  }, [user]);

  useEffect(() => {
    if (!editingProfile && !editingPrefs) {
      syncFormFieldsFromUser();
    }
  }, [editingProfile, editingPrefs, syncFormFieldsFromUser]);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const list = await listActiveSessions();
      setSessions(list);
    } catch {
      // Ignore if endpoint is unavailable in mocked unit test
    } finally {
      setSessionsLoading(false);
    }
  }, [listActiveSessions]);

  useEffect(() => {
    if (user && activeTab === 'account') {
      void loadSessions();
    }
  }, [user, activeTab, loadSessions]);

  const loadUsage = useCallback(async () => {
    setUsageLoading(true);
    try {
      const data = await fetchUsageSummary();
      setUsage(data);
      setUnlimitedQuota(data.settings.userQuota === 0);
      setUserQuotaInput(String(data.settings.userQuota || 100000));
    } catch {
      // Ignore if endpoint is unavailable in mocked unit test
    } finally {
      setUsageLoading(false);
    }
  }, []);

  useEffect(() => {
    if (user && activeTab === 'ai-keys') {
      void loadUsage();
    }
  }, [user, activeTab, loadUsage]);

  if (!user) return null;

  const initials =
    user.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || 'U';

  const startEditingProfile = () => {
    syncFormFieldsFromUser();
    setEditingProfile(true);
    setErrorMsg('');
    setStatusMsg('');
  };

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');
    if (!name.trim() || name.trim().length < 2) {
      setErrorMsg('Please enter your full name (at least 2 characters) before saving.');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setErrorMsg('Please enter a valid email address (for example, name@domain.com).');
      return;
    }
    if (username.trim().length < 2) {
      setErrorMsg('Username must be at least 2 characters long.');
      return;
    }
    if (!isValidAvatarUrl(avatarUrl)) {
      setErrorMsg('Avatar URL must start with https://, http://, or a base64 image URI.');
      return;
    }

    setSaving(true);
    try {
      await updateProfile({ name, email, username, role, avatarUrl });
      setEditingProfile(false);
      setStatusMsg('Profile details saved cleanly.');
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Could not save profile changes. Please try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  // 4 MB raw-file guard before base64 encoding (base64 adds ~33%, so this keeps the encoded
  // string comfortably under the 6,000,000-character server-side cap).
  const MAX_WALLPAPER_FILE_BYTES = 4 * 1024 * 1024;

  const handleWallpaperFileChosen = (file: File | undefined) => {
    setWallpaperError('');
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setWallpaperError('Please choose an image file (PNG, JPEG, WEBP or GIF).');
      return;
    }
    if (file.size > MAX_WALLPAPER_FILE_BYTES) {
      setWallpaperError('That image is larger than 4 MB. Please choose a smaller picture.');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setWallpaperError('Could not read that file. Please try another image.');
    reader.onload = () => {
      if (typeof reader.result === 'string') setWallpaperUrl(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const handleSaveWallpaper = async () => {
    setWallpaperError('');
    setStatusMsg('');
    if (wallpaperUrl && !isValidAvatarUrl(wallpaperUrl)) {
      setWallpaperError('Wallpaper must be an https:// image URL or a picture chosen from your device.');
      return;
    }
    setWallpaperSaving(true);
    try {
      await updateProfile({ preferences: { chatWallpaperUrl: wallpaperUrl } });
      setStatusMsg(wallpaperUrl ? 'Chat wallpaper updated.' : 'Chat wallpaper removed.');
    } catch (err) {
      setWallpaperError(
        err instanceof Error ? err.message : 'Could not save the wallpaper. Please try again.',
      );
    } finally {
      setWallpaperSaving(false);
    }
  };

  const handleRemoveWallpaper = () => {
    setWallpaperUrl('');
    if (wallpaperFileRef.current) wallpaperFileRef.current.value = '';
    void updateProfile({ preferences: { chatWallpaperUrl: '' } })
      .then(() => setStatusMsg('Chat wallpaper removed.'))
      .catch((err) =>
        setWallpaperError(err instanceof Error ? err.message : 'Could not remove the wallpaper.'),
      );
  };

  const handleSavePreferences = async () => {
    setErrorMsg('');
    setStatusMsg('');
    if (!systemInstruction.trim()) {
      setErrorMsg('System instruction cannot be empty.');
      return;
    }
    setSaving(true);
    try {
      await updateProfile({
        preferences: {
          theme: user.preferences.theme,
          defaultView,
          autoOpenMini,
          hitlConfirmMutations,
          systemInstruction,
        },
      });
      setEditingPrefs(false);
      setStatusMsg('Workspace preferences updated.');
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Could not save preferences right now. Please try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleCancelPreferences = () => {
    syncFormFieldsFromUser();
    setEditingPrefs(false);
    setErrorMsg('');
  };

  const handleSecurityUpdate = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setStatusMsg('');

    if (!newPin.trim() && !newPassword.trim()) {
      setErrorMsg('Enter a new PIN or a new password before saving.');
      return;
    }
    if (newPin.trim() && (newPin.trim().length < 4 || newPin.trim().length > 12)) {
      setErrorMsg('Quick-Unlock PIN must be between 4 and 12 characters.');
      return;
    }
    if (newPassword.trim()) {
      if (!currentPassword) {
        setErrorMsg('Please enter your current password to verify the change.');
        return;
      }
      if (newPassword.trim().length < 6) {
        setErrorMsg('Your new password must be at least 6 characters long.');
        return;
      }
    }

    setSaving(true);
    try {
      await updateProfile({
        ...(newPin.trim() ? { newPin: newPin.trim() } : {}),
        ...(newPassword.trim() ? { currentPassword, newPassword: newPassword.trim() } : {}),
      });
      setNewPin('');
      setCurrentPassword('');
      setNewPassword('');
      setStatusMsg('Vault security credentials updated.');
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Could not update security credentials. Check your current password and try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    setErrorMsg('');
    try {
      const updated = await revokeSession(sessionId);
      setSessions(updated);
      setStatusMsg('Session revoked.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to revoke session.');
    }
  };

  const handleRevokeOthers = async () => {
    setErrorMsg('');
    try {
      const res = await revokeOtherSessions();
      setSessions(res.sessions);
      setStatusMsg(`Revoked ${res.revokedCount} other session(s).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to revoke other sessions.');
    }
  };

  const darkTheme = user.preferences.theme === 'dark';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Settings Header & Tab Navigation */}
      <div className="no-card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>Settings</h1>
            <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--text-muted)' }}>
              Manage connections, workspace tools, AI keys, and your account.
            </p>
          </div>

          <button type="button" className="no-pill-btn no-pill-btn-dark" onClick={onOpenWorkspace}>
            <Sparkles size={14} /> Open Full Workspace
          </button>
        </div>

        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'connections'}
            className={`settings-tab-btn${activeTab === 'connections' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('connections')}
          >
            <Plug size={14} /> Connections
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'workspace'}
            className={`settings-tab-btn${activeTab === 'workspace' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('workspace')}
          >
            <Sliders size={14} /> Workspace
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ai-keys'}
            className={`settings-tab-btn${activeTab === 'ai-keys' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('ai-keys')}
          >
            <KeyRound size={14} /> AI keys
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'account'}
            className={`settings-tab-btn${activeTab === 'account' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('account')}
          >
            <User size={14} /> Account
          </button>
        </div>
      </div>

      {statusMsg ? (
        <div
          role="status"
          style={{
            padding: '10px 14px',
            borderRadius: 14,
            background: 'var(--no-pill-healthy-bg)',
            color: 'var(--no-pill-healthy-fg)',
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          {statusMsg}
        </div>
      ) : null}

      {errorMsg ? (
        <div
          role="alert"
          style={{
            padding: '10px 14px',
            borderRadius: 14,
            background: '#FDF1EE',
            color: '#B91C1C',
            border: '1px solid #F2C9C1',
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          {errorMsg}
        </div>
      ) : null}

      {/* TAB 1: CONNECTIONS */}
      {activeTab === 'connections' ? (
        <section className="no-card" aria-label="Connections Settings" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>{UI_COPY.connections}</h2>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--text-muted)' }}>
                Connect your business apps and data so the AI can answer from them. Changes always ask for your approval.
              </p>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="no-pill-btn no-pill-btn-dark" onClick={onOpenConnect}>
                <Plus size={14} />
                {UI_COPY.connectSomething}
              </button>
              <button
                type="button"
                className="no-pill-btn"
                onClick={onOpenPlugins}
                title="Full plugin settings: AI model APIs, Data APIs, MCP servers, headers and .env files"
              >
                <Plug size={14} />
                {`${UI_COPY.advanced} (Plugins · ${snapshot.connectedCount} connected)`}
              </button>
              <button type="button" className="no-pill-btn" onClick={onOpenSkills}>
                <BookOpen size={14} />
                {`Skills${snapshot.skillsCount ? ` (${snapshot.skillsCount})` : ''}`}
              </button>
            </div>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))',
              gap: 10,
            }}
          >
            <div className="no-tile">
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Connected Sources
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{snapshot.connectedCount}</div>
            </div>
            <div className="no-tile">
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Business App Endpoints
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>
                {snapshot.dataApis.length + snapshot.mcpServers.length}
              </div>
            </div>
            <div className="no-tile">
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Active Skills
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{snapshot.skillsCount ?? 0}</div>
            </div>
            <div className="no-tile">
              <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                Synced Knowledge Records
              </div>
              <div style={{ fontSize: 20, fontWeight: 700, marginTop: 4 }}>{snapshot.mediatorCount ?? 0}</div>
            </div>
          </div>

          <ConnectionCards />
        </section>
      ) : null}

      {/* TAB 2: WORKSPACE */}
      {activeTab === 'workspace' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <section className="no-card" aria-label="Workspace Tools">
            <h2 style={{ margin: '0 0 6px', fontSize: 15.5, fontWeight: 700 }}>
              Workspace Controls
            </h2>
            <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--text-muted)' }}>
              Export your current chat transcript, toggle the floating Mini Window, or switch appearance.
            </p>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button type="button" className="no-pill-btn" onClick={onExportChat}>
                <Download size={14} /> Export Chat
              </button>

              <button
                type="button"
                className={`no-pill-btn${miniOpen ? ' no-pill-btn-vermilion' : ''}`}
                onClick={onToggleMiniWindow}
              >
                <ExternalLink size={14} />
                {miniOpen ? 'Hide Mini Window' : 'Mini Window'}
              </button>

              <button
                type="button"
                className="no-pill-btn"
                aria-label={darkTheme ? 'Switch to light mode' : 'Switch to dark mode'}
                onClick={() =>
                  void updateProfile({
                    preferences: {
                      theme: darkTheme ? 'light' : 'dark',
                    },
                  })
                }
              >
                {darkTheme ? <Sun size={14} /> : <Moon size={14} />}
                Theme: {darkTheme ? 'Dark' : 'Light'}
              </button>
            </div>
          </section>

          <section className="no-card" aria-label="Chat Wallpaper">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              <Image size={16} />
              <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>Chat Wallpaper</h2>
            </div>
            <p style={{ margin: '0 0 14px', fontSize: 13, color: 'var(--text-muted)' }}>
              Pick a picture from your device, or paste an image link, to use as the chat background.
            </p>

            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div
                style={{
                  width: 96,
                  height: 72,
                  borderRadius: 10,
                  border: '1px solid var(--no-border)',
                  backgroundColor: 'var(--no-surface-subtle)',
                  backgroundImage: wallpaperUrl ? `url("${wallpaperUrl}")` : undefined,
                  backgroundSize: 'cover',
                  backgroundPosition: 'center',
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--text-muted)',
                }}
              >
                {!wallpaperUrl ? <Image size={18} /> : null}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 260px', minWidth: 220 }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    onClick={() => wallpaperFileRef.current?.click()}
                  >
                    <Image size={14} /> Choose picture...
                  </button>
                  {wallpaperUrl ? (
                    <button type="button" className="no-pill-btn" onClick={handleRemoveWallpaper}>
                      <Trash2 size={14} /> Remove
                    </button>
                  ) : null}
                  <input
                    ref={wallpaperFileRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    style={{ display: 'none' }}
                    onChange={(e) => handleWallpaperFileChosen(e.target.files?.[0])}
                  />
                </div>

                <input
                  type="text"
                  className="no-input"
                  placeholder="...or paste an image URL (https://...)"
                  value={wallpaperUrl.startsWith('data:') ? '' : wallpaperUrl}
                  onChange={(e) => setWallpaperUrl(e.target.value)}
                />
                {wallpaperUrl.startsWith('data:') ? (
                  <p style={{ margin: 0, fontSize: 11.5, color: 'var(--text-muted)' }}>
                    Using the picture chosen from your device. Pasting a URL above replaces it.
                  </p>
                ) : null}

                {wallpaperError ? (
                  <p style={{ margin: 0, fontSize: 12, color: '#e5484d' }}>{wallpaperError}</p>
                ) : null}

                <div>
                  <button
                    type="button"
                    className="no-pill-btn no-pill-btn-vermilion"
                    disabled={wallpaperSaving}
                    onClick={() => void handleSaveWallpaper()}
                  >
                    {wallpaperSaving ? 'Saving...' : 'Save Wallpaper'}
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="no-card" aria-label="General Preferences">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Sliders size={16} />
                <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
                  General Workspace Preferences
                </h2>
              </div>

              {!editingPrefs ? (
                <button
                  type="button"
                  className="no-pill-btn"
                  onClick={() => {
                    syncFormFieldsFromUser();
                    setEditingPrefs(true);
                  }}
                >
                  <Edit3 size={14} /> Edit Preferences
                </button>
              ) : null}
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))',
                gap: 12,
                marginBottom: 12,
              }}
            >
              <div>
                <label htmlFor="pref-default-view" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                  Default Workspace Behavior
                </label>
                <select
                  id="pref-default-view"
                  className="no-select"
                  value={defaultView}
                  disabled={!editingPrefs}
                  onChange={(e) => setDefaultView(e.target.value as 'workspace' | 'settings')}
                >
                  <option value="workspace">Maximized AI Chat Workspace</option>
                  <option value="settings">Settings & Profile Overview</option>
                </select>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 14 }}>
                <label htmlFor="pref-hitl-confirm" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                  <input
                    id="pref-hitl-confirm"
                    type="checkbox"
                    checked={hitlConfirmMutations}
                    disabled={!editingPrefs}
                    onChange={(e) => setHitlConfirmMutations(e.target.checked)}
                  />
                  Require HITL confirmation before write/mutating actions
                </label>

                <label htmlFor="pref-auto-mini" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                  <input
                    id="pref-auto-mini"
                    type="checkbox"
                    checked={autoOpenMini}
                    disabled={!editingPrefs}
                    onChange={(e) => setAutoOpenMini(e.target.checked)}
                  />
                  Auto-open Floating Mini Window on login
                </label>
              </div>
            </div>

            <div style={{ marginBottom: 12 }}>
              <label htmlFor="pref-system-prompt" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                Default AI System Instruction
              </label>
              <textarea
                id="pref-system-prompt"
                rows={2}
                className="no-textarea"
                value={systemInstruction}
                disabled={!editingPrefs}
                onChange={(e) => setSystemInstruction(e.target.value)}
              />
            </div>

            {editingPrefs ? (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="no-pill-btn" onClick={handleCancelPreferences}>
                  <X size={14} /> Cancel
                </button>
                <button
                  type="button"
                  className="no-pill-btn no-pill-btn-dark"
                  disabled={saving}
                  onClick={() => void handleSavePreferences()}
                >
                  <Check size={14} /> Save Preferences
                </button>
              </div>
            ) : null}
          </section>
        </div>
      ) : null}

      {/* TAB 3: AI KEYS */}
      {activeTab === 'ai-keys' ? (
        <section className="no-card" aria-label="AI Keys Settings" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>AI Keys & Models</h2>
              <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--text-muted)' }}>
                API keys are stored encrypted on the server and are never exposed to the browser.
              </p>
            </div>
            <button type="button" className="no-pill-btn no-pill-btn-dark" onClick={onOpenPlugins}>
              <KeyRound size={14} /> Add / Manage AI Keys
            </button>
          </div>

          {snapshot.aiProviders.providers.length === 0 ? (
            <div className="no-tile" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              No AI keys configured yet. Click <strong>Add / Manage AI Keys</strong> to paste a Gemini, OpenAI, Anthropic, or compatible key.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {snapshot.aiProviders.providers.map((prov) => {
                const isActiveSlot = snapshot.activeProvider?.id === prov.id;
                return (
                  <div key={prov.id} className="plugins-tool-row" style={{ flexWrap: 'wrap', gap: 10 }}>
                    <div style={{ flex: 1, minWidth: 200 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>{prov.label}</strong>
                        <span className="no-status-pill" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                          {PROVIDER_LABELS[prov.provider]}
                        </span>
                        <span
                          className="no-status-pill"
                          style={{
                            background: prov.enabled && prov.connected ? 'var(--no-pill-healthy-bg)' : 'var(--no-pill-neutral-bg)',
                            color: prov.enabled && prov.connected ? 'var(--no-pill-healthy-fg)' : 'var(--no-pill-neutral-fg)',
                          }}
                        >
                          {!prov.enabled ? 'Disabled' : prov.connected ? 'Ready' : 'Needs attention'}
                        </span>
                        {isActiveSlot ? (
                          <span className="no-status-pill" style={{ background: 'var(--no-obsidian)', color: 'var(--no-obsidian-text)' }}>
                            Active
                          </span>
                        ) : null}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
                        Model: <strong>{prov.activeModel}</strong>
                        {prov.maskedApiKey ? ` · Key: ${prov.maskedApiKey}` : ''}
                      </div>
                    </div>

                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {prov.availableModels.length > 0 ? (
                        <select
                          aria-label={`Model for ${prov.label}`}
                          className="no-select"
                          style={{ width: 'auto', maxWidth: 220 }}
                          value={prov.activeModel}
                          onChange={(e) =>
                            void updateProvider(prov.id, { activeModel: e.target.value })
                          }
                        >
                          {prov.availableModels.map((m) => (
                            <option key={m} value={m}>
                              {m}
                            </option>
                          ))}
                        </select>
                      ) : null}

                      {!isActiveSlot && prov.enabled ? (
                        <button
                          type="button"
                          className="no-pill-btn"
                          onClick={() => void updateProvider(prov.id, { setActive: true })}
                        >
                          Set Active
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="no-tile" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Tip: Provider rate limits are usually enforced per project or billing account rather than per individual key.
          </div>

          <section className="no-card" aria-label="Usage and Limits" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>Usage &amp; limits</h3>
                <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Daily token usage for this workspace. Set to Unlimited when using personal / BYOK API keys.
                </p>
              </div>
              <button
                type="button"
                className="no-pill-btn"
                disabled={usageBusy}
                onClick={() => {
                  setUsageBusy(true);
                  setErrorMsg('');
                  setStatusMsg('');
                  void resetUsageCounters('user')
                    .then((next) => {
                      setUsage(next);
                      setStatusMsg('Daily token usage reset to 0.');
                    })
                    .catch((e) => setErrorMsg(e instanceof Error ? e.message : 'Could not reset usage.'))
                    .finally(() => setUsageBusy(false));
                }}
              >
                <RefreshCw size={13} /> Reset Usage
              </button>
            </div>

            {usageLoading && !usage ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Loading usage…</div>
            ) : usage ? (
              <div style={{ display: 'grid', gap: 10 }}>
                <div className="no-tile" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 13 }}>
                  <span>
                    Today&apos;s user usage: <strong>{usage.quota.userTokensUsed.toLocaleString()}</strong> /{' '}
                    <strong>{usage.quota.userQuota === 0 ? 'Unlimited' : usage.quota.userQuota.toLocaleString()}</strong> tokens
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    Workspace total: {usage.quota.tenantTokensUsed.toLocaleString()} tokens
                  </span>
                </div>

                {usage.canManage ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={unlimitedQuota}
                        onChange={(e) => setUnlimitedQuota(e.target.checked)}
                      />
                      Unlimited (BYOK / personal API keys)
                    </label>
                    {!unlimitedQuota ? (
                      <input
                        type="number"
                        min={1000}
                        step={10000}
                        aria-label="Daily user token limit"
                        className="no-input"
                        style={{ width: 150 }}
                        value={userQuotaInput}
                        onChange={(e) => setUserQuotaInput(e.target.value)}
                      />
                    ) : null}
                    <button
                      type="button"
                      className="no-pill-btn no-pill-btn-dark"
                      disabled={usageBusy}
                      onClick={() => {
                        const parsedLimit = unlimitedQuota ? 0 : Math.max(1000, Number(userQuotaInput) || 100000);
                        setUsageBusy(true);
                        setErrorMsg('');
                        setStatusMsg('');
                        void saveUsageSettings({
                          userQuota: parsedLimit,
                          tenantQuota: unlimitedQuota ? 0 : undefined,
                        })
                          .then((next) => {
                            setUsage(next);
                            setUnlimitedQuota(next.settings.userQuota === 0);
                            setUserQuotaInput(String(next.settings.userQuota || 100000));
                            setStatusMsg(
                              next.settings.userQuota === 0
                                ? 'Daily token quota set to Unlimited.'
                                : `Daily token quota updated to ${next.settings.userQuota.toLocaleString()}.`,
                            );
                          })
                          .catch((e) => setErrorMsg(e instanceof Error ? e.message : 'Could not save quota limit.'))
                          .finally(() => setUsageBusy(false));
                      }}
                    >
                      Save Limit
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
        </section>
      ) : null}

      {/* TAB 4: ACCOUNT */}
      {activeTab === 'account' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <section className="no-card" aria-label="User Profile Settings">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
                {user.avatarUrl ? (
                  <img
                    src={user.avatarUrl}
                    alt={user.name}
                    style={{ width: 54, height: 54, borderRadius: 16, objectFit: 'cover' }}
                  />
                ) : (
                  <div
                    style={{
                      width: 54,
                      height: 54,
                      borderRadius: 16,
                      background: 'var(--no-obsidian)',
                      color: 'var(--no-obsidian-text)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 18,
                      fontWeight: 700,
                    }}
                  >
                    {initials}
                  </div>
                )}
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>{user.name}</h2>
                    <span className="no-status-pill" style={{ background: 'var(--no-pill-neutral-bg)', color: 'var(--no-pill-neutral-fg)' }}>
                      {user.role}
                    </span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2 }}>
                    {user.email} · @{user.username}
                  </div>
                </div>
              </div>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {!editingProfile ? (
                  <button type="button" className="no-pill-btn" onClick={startEditingProfile}>
                    <Edit3 size={14} /> Edit Profile
                  </button>
                ) : null}
                <button
                  type="button"
                  className="no-pill-btn"
                  style={{ color: '#D92D20' }}
                  onClick={() => void logout()}
                >
                  <LogOut size={14} /> Log Out
                </button>
              </div>
            </div>

            {!editingProfile ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))',
                  gap: 10,
                }}
              >
                <div className="no-tile">
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                    Tenant ID (Read-Only)
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600, marginTop: 4 }}>
                    <code>{user.tenantId}</code>
                  </div>
                </div>
                <div className="no-tile">
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                    RBAC Scopes
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600, marginTop: 4 }}>
                    {(user.aclRoles ?? ['member']).join(', ')}
                  </div>
                </div>
                <div className="no-tile">
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                    Account Created / Last Login
                  </div>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 4 }}>
                    {new Date(user.createdAt).toLocaleDateString()} ·{' '}
                    {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : 'Active session'}
                  </div>
                </div>
                <div className="no-tile">
                  <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                    Credential Vault
                  </div>
                  <div style={{ fontSize: 13, fontWeight: 600, marginTop: 4, color: 'var(--no-pill-healthy-fg)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ShieldCheck size={14} /> AES-256-GCM · {user.vaultStatus?.secureFolder ?? '.secure'}
                  </div>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSaveProfile(e)} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))',
                    gap: 10,
                  }}
                >
                  <div>
                    <label htmlFor="profile-name" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Full Name
                    </label>
                    <input
                      id="profile-name"
                      type="text"
                      className="no-input"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="profile-email" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Email Address
                    </label>
                    <input
                      id="profile-email"
                      type="email"
                      className="no-input"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="profile-username" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Username
                    </label>
                    <input
                      id="profile-username"
                      type="text"
                      className="no-input"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="profile-role" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Role / Title
                    </label>
                    <input
                      id="profile-role"
                      type="text"
                      className="no-input"
                      value={role}
                      onChange={(e) => setRole(e.target.value)}
                    />
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))',
                    gap: 10,
                  }}
                >
                  <div>
                    <label htmlFor="profile-avatar" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Avatar Image URL (optional)
                    </label>
                    <input
                      id="profile-avatar"
                      type="text"
                      className="no-input"
                      placeholder="https://..."
                      value={avatarUrl}
                      onChange={(e) => setAvatarUrl(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor="profile-tenant-ro" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                      Tenant ID (Read-Only)
                    </label>
                    <input
                      id="profile-tenant-ro"
                      type="text"
                      className="no-input"
                      value={user.tenantId}
                      readOnly
                      disabled
                    />
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    onClick={() => {
                      syncFormFieldsFromUser();
                      setEditingProfile(false);
                    }}
                  >
                    <X size={14} /> Cancel
                  </button>
                  <button
                    type="submit"
                    className="no-pill-btn no-pill-btn-vermilion"
                    disabled={saving}
                  >
                    <Check size={14} /> {saving ? 'Saving...' : 'Save Profile'}
                  </button>
                </div>
              </form>
            )}
          </section>

          <section className="no-card" aria-label="Vault & Password Security">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <KeyRound size={16} />
              <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 700 }}>
                Security & Session Controls
              </h2>
            </div>

            <form onSubmit={(e) => void handleSecurityUpdate(e)} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))',
                  gap: 10,
                }}
              >
                <div>
                  <label htmlFor="sec-new-pin" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Set / Change Local Quick-Unlock PIN
                  </label>
                  <input
                    id="sec-new-pin"
                    type="password"
                    className="no-input"
                    placeholder={user.hasPin ? 'PIN active · enter to replace' : 'Enter 4–12 digit PIN'}
                    value={newPin}
                    onChange={(e) => setNewPin(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="sec-curr-pw" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Current Password (to change password)
                  </label>
                  <input
                    id="sec-curr-pw"
                    type="password"
                    className="no-input"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                  />
                </div>

                <div>
                  <label htmlFor="sec-new-pw" style={{ display: 'block', fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
                    New Password
                  </label>
                  <input
                    id="sec-new-pw"
                    type="password"
                    className="no-input"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {user.hasPin ? (
                  <button
                    type="button"
                    className="no-pill-btn"
                    onClick={() => void updateProfile({ clearPin: true })}
                  >
                    Disable PIN
                  </button>
                ) : null}
                <button type="submit" className="no-pill-btn no-pill-btn-dark" disabled={saving}>
                  Update Security Credentials
                </button>
              </div>
            </form>

            <div style={{ marginTop: 18, paddingTop: 16, borderTop: '1px solid var(--no-border)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <MonitorSmartphone size={15} />
                  <strong style={{ fontSize: 14 }}>Active JWT Sessions ({sessions.length})</strong>
                </div>
                <div style={{ display: 'inline-flex', gap: 8 }}>
                  <button
                    type="button"
                    className="no-pill-btn"
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    disabled={sessionsLoading}
                    onClick={() => void loadSessions()}
                  >
                    <RefreshCw size={12} /> Refresh
                  </button>
                  {sessions.length > 1 ? (
                    <button
                      type="button"
                      className="no-pill-btn"
                      style={{ padding: '4px 10px', fontSize: 12, color: '#D92D20' }}
                      onClick={() => void handleRevokeOthers()}
                    >
                      Revoke All Other Sessions
                    </button>
                  ) : null}
                </div>
              </div>

              {sessions.length === 0 ? (
                <div className="no-tile" style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Active session details will appear here when signed in against the workspace backend.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {sessions.map((sess) => (
                    <div key={sess.sessionId} className="plugins-tool-row" style={{ flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 200, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5 }}>{sess.authMethod.toUpperCase()} Session</strong>
                          {sess.isCurrent ? (
                            <span className="no-status-pill" style={{ background: 'var(--no-pill-healthy-bg)', color: 'var(--no-pill-healthy-fg)' }}>
                              Current Session
                            </span>
                          ) : null}
                          <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            {sess.ipAddress}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
                          {sess.userAgent} · Last active: {new Date(sess.lastActiveAt).toLocaleString()}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="advisor-icon-btn"
                        aria-label={`Revoke session ${sess.sessionId}`}
                        title="Revoke session"
                        onClick={() => void handleRevokeSession(sess.sessionId)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}