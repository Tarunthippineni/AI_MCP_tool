import { Menu, Plus, Settings, Sparkles } from 'lucide-react';
import { useWorkspaceSnapshot } from '../store/appStore.js';
import '../styles/app-header.css';

export function AppHeader({
    activeTab,
    sideMenuOpen,
    onToggleSideMenu,
    onNewChat,
    onToggleSettings,
    onGoWorkspace,
    onOpenAiKeys,
}: {
    activeTab: 'workspace' | 'settings';
    sideMenuOpen: boolean;
    onToggleSideMenu: () => void;
    onNewChat: () => void;
    onToggleSettings: () => void;
    onGoWorkspace: () => void;
    onOpenAiKeys: () => void;
}) {
    const { snapshot, updateProvider } = useWorkspaceSnapshot();

    // Only providers whose API key was validated and returned models may populate the picker.
    // No hardcoded, stale or "remembered" model ids are ever shown.
    const enabledProviders = snapshot.aiProviders.providers.filter(
        (p) => p.enabled && p.connected && p.availableModels.length > 0,
    );
    const activeProvider = snapshot.activeProvider;
    const activeProviderFull = enabledProviders.find((p) => p.id === activeProvider?.id);
    const modelOptions = activeProviderFull ? activeProviderFull.availableModels : [];
    const currentModel =
        activeProvider && modelOptions.includes(activeProvider.model)
            ? activeProvider.model
            : (activeProviderFull?.activeModel && modelOptions.includes(activeProviderFull.activeModel)
                ? activeProviderFull.activeModel
                : (modelOptions[0] ?? ''));
    const multiProviderMode = enabledProviders.length > 1;
    const hasValidatedModel = Boolean(activeProviderFull && currentModel);
    // The header shows only the model in use for each key -- never the provider's full catalog.
    // Changing a key's model happens in Settings -> AI keys.
    const labelCounts = new Map<string, number>();
    for (const p of enabledProviders) labelCounts.set(p.label, (labelCounts.get(p.label) ?? 0) + 1);
    // Model name first so it survives truncation; the key is reduced to its last 4 characters
    // ("…rvVw") and only shown when two keys share a provider label.
    const shortKeyHint = (masked: string | undefined) => {
        const tail = (masked ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-4);
        return tail ? `…${tail}` : '';
    };
    const providerOptionLabel = (p: (typeof enabledProviders)[number]) => {
        const model = p.id === activeProviderFull?.id ? currentModel : p.activeModel || p.availableModels[0] || '';
        const hint = (labelCounts.get(p.label) ?? 0) > 1 ? shortKeyHint(p.maskedApiKey) : '';
        return `${model} · ${p.label}${hint ? ` ${hint}` : ''}`;
    };
    const providerOptionTitle = (p: (typeof enabledProviders)[number]) =>
        `${p.label}${p.maskedApiKey ? ` (${p.maskedApiKey})` : ''} · ${p.id === activeProviderFull?.id ? currentModel : p.activeModel}`;

    return (
        <header
            className="app-header"
            style={{
                width: '100%',
                height: 56,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 16px',
                boxSizing: 'border-box',
            }}
        >
            <div
                className="app-header-left"
                style={{ display: 'flex', alignItems: 'center', minWidth: 0, flex: '1 1 auto' }}
            >
                <button
                    type="button"
                    className="app-header-icon-btn"
                    aria-label="Toggle chat history"
                    aria-expanded={sideMenuOpen}
                    title={sideMenuOpen ? 'Hide chat history' : 'Show chat history'}
                    style={{ flexShrink: 0 }}
                    onClick={onToggleSideMenu}
                >
                    <Menu size={17} />
                </button>

                <button
                    type="button"
                    className="app-header-brand"
                    style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
                    onClick={onGoWorkspace}
                >
                    <span className="advisor-badge-icon app-header-logo" aria-hidden="true">
                        <Sparkles size={14} />
                    </span>
                    <span
                        className="app-header-title"
                        style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                    >
                        Integration Assistance
                    </span>
                </button>

                <span className="app-header-divider" aria-hidden="true" style={{ flexShrink: 0 }} />

                <div
                    className="app-header-model-wrap"
                    style={{ minWidth: 0, maxWidth: 360, flex: '0 1 340px' }}
                >
                    {hasValidatedModel && multiProviderMode ? (
                        <select
                            aria-label="Active AI Model"
                            className="app-header-model-select"
                            title={activeProviderFull ? providerOptionTitle(activeProviderFull) : currentModel}
                            style={{
                                width: '100%',
                                minWidth: 0,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                            }}
                            value={activeProviderFull?.id ?? ''}
                            onChange={(e) => {
                                void updateProvider(e.target.value, { setActive: true }).catch(() => undefined);
                            }}
                        >
                            {enabledProviders.map((prov) => (
                                <option key={prov.id} value={prov.id}>
                                    {providerOptionLabel(prov)}
                                </option>
                            ))}
                        </select>
                    ) : hasValidatedModel ? (
                        <button
                            type="button"
                            aria-label="Active AI Model"
                            className="app-header-model-pill"
                            title={`${activeProviderFull?.label ?? 'AI'} · ${currentModel} — change it in Settings → AI keys`}
                            style={{
                                minWidth: 0,
                                maxWidth: '100%',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                                cursor: 'pointer',
                            }}
                            onClick={onOpenAiKeys}
                        >
                            {currentModel}
                        </button>
                    ) : (
                        <button
                            type="button"
                            className="app-header-model-empty"
                            title="Add an AI key in Settings"
                            style={{
                                minWidth: 0,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                            }}
                            onClick={onOpenAiKeys}
                        >
                            No model connected
                        </button>
                    )}
                </div>
            </div>

            <nav
                aria-label="Workspace actions"
                className="app-header-actions"
                style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                    flexShrink: 0,
                    whiteSpace: 'nowrap',
                }}
            >
                <button
                    type="button"
                    className="app-header-btn"
                    style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
                    onClick={onNewChat}
                >
                    <Plus size={14} />
                    <span>New Chat</span>
                </button>

                <button
                    type="button"
                    className={`app-header-btn${activeTab === 'settings' ? ' is-active' : ''}`}
                    aria-pressed={activeTab === 'settings'}
                    style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
                    onClick={onToggleSettings}
                >
                    <Settings size={14} />
                    <span>Settings</span>
                </button>
            </nav>
        </header>
    );
}