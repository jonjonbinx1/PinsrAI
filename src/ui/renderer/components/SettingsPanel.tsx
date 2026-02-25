/**
 * SettingsPanel.tsx — Global and agent-level settings configuration.
 */

import React, { useState, useEffect } from 'react';

interface Props {
  selectedAgentId: string | null;
  onOpenAgentSettings?: () => void;
}

const styles = {
  container: {
    flex: 1,
    overflowY: 'auto',
    padding: '20px',
  } as React.CSSProperties,
  section: {
    marginBottom: '24px',
  } as React.CSSProperties,
  sectionTitle: {
    fontSize: '18px',
    fontWeight: 600,
    color: '#7c5cff',
    marginBottom: '12px',
    paddingBottom: '8px',
    borderBottom: '1px solid #2a2a4a',
  } as React.CSSProperties,
  fieldGroup: {
    marginBottom: '12px',
  } as React.CSSProperties,
  label: {
    display: 'block',
    fontSize: '13px',
    color: '#aaa',
    marginBottom: '4px',
    fontWeight: 500,
  } as React.CSSProperties,
  input: {
    width: '100%',
    maxWidth: '400px',
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
  } as React.CSSProperties,
  select: {
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
  } as React.CSSProperties,
  checkbox: {
    marginRight: '8px',
  } as React.CSSProperties,
  saveBtn: {
    padding: '10px 24px',
    background: '#7c5cff',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: 600,
    marginTop: '8px',
  } as React.CSSProperties,
  status: {
    marginLeft: '12px',
    fontSize: '13px',
    color: '#44cc44',
  } as React.CSSProperties,
  providerList: {
    fontSize: '13px',
    color: '#ccc',
    padding: '4px 0',
  } as React.CSSProperties,
};

export function SettingsPanel({ selectedAgentId, onOpenAgentSettings }: Props): React.JSX.Element {
  const [globalConfig, setGlobalConfig] = useState<any>(null);
  const [agentConfig, setAgentConfig] = useState<any>(null);
  const [providers, setProviders] = useState<string[]>([]);
  const [providerModels, setProviderModels] = useState<Record<string, Array<any>>>({});
  const [modelsLoading, setModelsLoading] = useState<Record<string, boolean>>({});
  const [saveStatus, setSaveStatus] = useState<string>('');
  const [secrets, setSecrets] = useState<string[]>([]);
  const [selectedSecret, setSelectedSecret] = useState<string>('');
  const [secretJson, setSecretJson] = useState<string>('');
  const [secretLoading, setSecretLoading] = useState<boolean>(false);
  const [secretShow, setSecretShow] = useState<boolean>(false);
  const [secretsStatus, setSecretsStatus] = useState<string>('');

  // helper used in several places to pull a provider's advertised models into
  // state.  clears loading flag when finished.
  const loadModelsForProvider = async (providerName: string) => {
    try {
      setModelsLoading((s) => ({ ...s, [providerName]: true }));
      const models = await (window as any).pinsrAI.providers.getModelsForProvider(providerName);
      setProviderModels((s) => ({ ...s, [providerName]: models || [] }));
    } catch (err) {
      console.error('Failed to load models for provider', providerName, err);
      setProviderModels((s) => ({ ...s, [providerName]: [] }));
    } finally {
      setModelsLoading((s) => ({ ...s, [providerName]: false }));
    }
  };

  useEffect(() => {
    loadSettings();
  }, [selectedAgentId]);

  // track previous provider so we only clear the model when the provider
  // actually changes; the previous implementation wiped the saved model on
  // *every* render, including the initial load.
  const prevGlobalProvider = React.useRef<string | null>(null);
  useEffect(() => {
    if (!globalConfig) return;
    const prov = globalConfig.defaultProvider;
    if (!prov) return;

    // fetch models for the (new) provider if we haven't already
    if (!providerModels[prov] && !modelsLoading[prov]) {
      loadModelsForProvider(prov);
    }

    // only clear the model field if the provider has changed since last time
    if (prevGlobalProvider.current && prevGlobalProvider.current !== prov) {
      if (globalConfig.defaultModel) {
        setGlobalConfig((cfg: any) => ({ ...cfg, defaultModel: '' }));
      }
    }
    prevGlobalProvider.current = prov;
  }, [globalConfig?.defaultProvider]);

  // agent-level override provider watcher with previous-value check
  const prevAgentProvider = React.useRef<string | null>(null);
  useEffect(() => {
    if (!agentConfig) return;
    const prov = agentConfig.llm?.provider;
    if (!prov) return;

    // fetch list if necessary
    if (!providerModels[prov] && !modelsLoading[prov]) {
      loadModelsForProvider(prov);
    }

    if (prevAgentProvider.current && prevAgentProvider.current !== prov) {
      if (agentConfig.llm?.model) {
        setAgentConfig((cfg: any) => ({
          ...cfg,
          llm: { ...cfg.llm, model: '' },
        }));
      }
    }
    prevAgentProvider.current = prov;
  }, [agentConfig?.llm?.provider]);

  const loadSettings = async () => {
    try {
      const gc = await window.pinsrAI.config.get();
      setGlobalConfig(gc);

      const provList = await window.pinsrAI.providers.list();
      setProviders(provList);

      if (selectedAgentId) {
        const ac = await window.pinsrAI.agents.getConfig(selectedAgentId);
        setAgentConfig(ac);
      }
      try {
        const s = await (window as any).pinsrAI.secrets.list();
        setSecrets(s || []);
      } catch (err) {
        console.error('Failed to load secrets list', err);
      }
    } catch (err) {
      console.error('Failed to load settings:', err);
    }
  };

  const refreshSecretsList = async () => {
    try {
      const s = await (window as any).pinsrAI.secrets.list();
      setSecrets(s || []);
    } catch (err) {
      console.error('Failed to refresh secrets list', err);
    }
  };

  const loadSecret = async (provider: string) => {
    setSecretLoading(true);
    setSecretsStatus('');
    try {
      const s = await (window as any).pinsrAI.secrets.get(provider);
      setSelectedSecret(provider);
      setSecretJson(s ? JSON.stringify(s, null, 2) : '');
      setSecretShow(false);
    } catch (err) {
      console.error('Failed to load secret', err);
      setSecretsStatus('Error loading secret');
    } finally {
      setSecretLoading(false);
    }
  };

  const saveSecret = async () => {
    if (!selectedSecret) {
      setSecretsStatus('Provide a provider name');
      return;
    }
    try {
      const parsed = secretJson ? JSON.parse(secretJson) : {};
      await (window as any).pinsrAI.secrets.set(selectedSecret, parsed);
      setSecretsStatus('Saved');
      setTimeout(() => setSecretsStatus(''), 2000);
      await refreshSecretsList();
    } catch (err) {
      console.error('Failed to save secret', err);
      setSecretsStatus('Error saving secret');
    }
  };

  const removeSecret = async (provider?: string) => {
    const p = provider || selectedSecret;
    if (!p) return;
    try {
      await (window as any).pinsrAI.secrets.remove(p);
      setSecretsStatus('Removed');
      setSelectedSecret('');
      setSecretJson('');
      await refreshSecretsList();
      setTimeout(() => setSecretsStatus(''), 2000);
    } catch (err) {
      console.error('Failed to remove secret', err);
      setSecretsStatus('Error removing secret');
    }
  };

  const saveGlobal = async () => {
    try {
      // log to console so users can check DevTools for confirmation
      console.log('[UI] saving global config', globalConfig);
      await window.pinsrAI.config.save(globalConfig);
      setSaveStatus('Saved!');
      setTimeout(() => setSaveStatus(''), 2000);
    } catch (err) {
      setSaveStatus(`Error: ${err}`);
    }
  };

  const saveAgent = async () => {
    if (!selectedAgentId || !agentConfig) return;
    try {
      await window.pinsrAI.agents.saveConfig(selectedAgentId, agentConfig);
      setSaveStatus('Agent config saved!');
      setTimeout(() => setSaveStatus(''), 2000);
    } catch (err) {
      setSaveStatus(`Error: ${err}`);
    }
  };

  if (!globalConfig) {
    return <div style={styles.container}>Loading settings...</div>;
  }

  return (
    <div style={styles.container}>
      {/* Global Settings */}
      <div style={styles.section}>
        <div style={styles.sectionTitle}>Global Settings</div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Default Provider</label>
          <select
            style={styles.select}
            value={globalConfig.defaultProvider}
            onChange={(e) => {
              const newProv = e.target.value;
              // reset the default model when switching providers to avoid
              // accidentally keeping a model that belongs to the old provider.
              setGlobalConfig({
                ...globalConfig,
                defaultProvider: newProv,
                defaultModel: '',
              });
              // prefetch models for the new provider so the dropdown is
              // populated if the user immediately focuses it.
              loadModelsForProvider(newProv);
            }}
          >
            {providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Default Model</label>
          <select
            style={styles.select}
            value={globalConfig.defaultModel || ''}
            onChange={(e) => setGlobalConfig({ ...globalConfig, defaultModel: e.target.value })}
            onFocus={async () => {
              const providerName = globalConfig.defaultProvider;
              if (!providerName) return;
              if (modelsLoading[providerName]) return;
              if (!providerModels[providerName] || providerModels[providerName].length === 0) {
                await loadModelsForProvider(providerName);
              }
            }}
          >
            <option value="">Use provider default</option>
            {(providerModels[globalConfig.defaultProvider] || []).map((m: any) => (
              <option key={m.id || m.name} value={m.id || m.name}>
                {m.name || m.id} {m.description ? ` — ${m.description}` : ''}
              </option>
            ))}
          </select>
          {globalConfig.defaultProvider && modelsLoading[globalConfig.defaultProvider] && (
            <div style={{ marginTop: 6, color: '#ccc', fontSize: 12 }}>Loading models…</div>
          )}
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>OpenAI API Key</label>
          <input
            style={styles.input}
            type="password"
            value={globalConfig.apiKeys?.openai || ''}
            onChange={(e) =>
              setGlobalConfig({
                ...globalConfig,
                apiKeys: { ...globalConfig.apiKeys, openai: e.target.value },
              })
            }
          />
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Anthropic API Key</label>
          <input
            style={styles.input}
            type="password"
            value={globalConfig.apiKeys?.anthropic || ''}
            onChange={(e) =>
              setGlobalConfig({
                ...globalConfig,
                apiKeys: { ...globalConfig.apiKeys, anthropic: e.target.value },
              })
            }
          />
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>
            <input
              type="checkbox"
              style={styles.checkbox}
              checked={globalConfig.verification?.enabled ?? true}
              onChange={(e) =>
                setGlobalConfig({
                  ...globalConfig,
                  verification: { ...globalConfig.verification, enabled: e.target.checked },
                })
              }
            />
            Enable Skill Verification
          </label>
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>
            <input
              type="checkbox"
              style={styles.checkbox}
              checked={globalConfig.verification?.autoUpdate ?? true}
              onChange={(e) =>
                setGlobalConfig({
                  ...globalConfig,
                  verification: { ...globalConfig.verification, autoUpdate: e.target.checked },
                })
              }
            />
            Auto-Update Skills
          </label>
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Log Level</label>
          <select
            style={styles.select}
            value={globalConfig.logging?.level || 'info'}
            onChange={(e) =>
              setGlobalConfig({
                ...globalConfig,
                logging: { ...globalConfig.logging, level: e.target.value },
              })
            }
          >
            <option value="debug">Debug</option>
            <option value="info">Info</option>
            <option value="warn">Warn</option>
            <option value="error">Error</option>
          </select>
        </div>

        <div style={styles.fieldGroup}>
          <label style={styles.label}>Registered Providers</label>
          <div style={styles.providerList}>
            {providers.length > 0 ? providers.join(', ') : 'None'}
          </div>
        </div>

        {/* Tool-call limits are configured per-agent in the Agent Settings screen. */}

        <div style={styles.fieldGroup}>
          <div style={styles.sectionTitle}>Secrets</div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Stored Providers</label>
            <div style={styles.providerList}>
              {secrets.length > 0 ? (
                <div>
                  {secrets.map((p) => (
                    <div key={p} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 0' }}>
                      <span>{p}</span>
                      <span>
                        <button style={{ marginRight: 8 }} onClick={() => loadSecret(p)}>Edit</button>
                        <button onClick={() => removeSecret(p)}>Remove</button>
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                'None'
              )}
            </div>
            <div style={{ marginTop: 8 }}>
              <button style={{ ...styles.saveBtn, padding: '6px 12px', fontSize: 12 }} onClick={refreshSecretsList}>Refresh</button>
            </div>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Provider Name</label>
            <input
              style={styles.input}
              value={selectedSecret}
              onChange={(e) => setSelectedSecret(e.target.value)}
              placeholder="e.g. tavily"
            />
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Secret JSON</label>
            <textarea
              style={{ ...styles.input, height: 120, fontFamily: 'monospace' }}
              value={secretShow ? secretJson : (secretJson ? '••••••••••' : '')}
              onChange={(e) => setSecretJson(e.target.value)}
            />
            <div style={{ marginTop: 6 }}>
              <button style={{ ...styles.saveBtn, padding: '6px 12px', fontSize: 12 }} onClick={() => setSecretShow(!secretShow)}>
                {secretShow ? 'Hide' : 'Show'}
              </button>
              <button style={{ ...styles.saveBtn, padding: '6px 12px', fontSize: 12, marginLeft: 8 }} onClick={saveSecret}>
                Save Secret
              </button>
              <button style={{ ...styles.saveBtn, padding: '6px 12px', fontSize: 12, marginLeft: 8, background: '#cc4444' }} onClick={() => removeSecret()}>
                Remove Selected
              </button>
              {secretsStatus && <span style={styles.status}>{secretsStatus}</span>}
            </div>
          </div>
        </div>

        <button style={styles.saveBtn} onClick={saveGlobal}>
          Save Global Settings
        </button>
        {saveStatus && <span style={styles.status}>{saveStatus}</span>}
      </div>

      {/* Agent-specific Settings */}
      {selectedAgentId && agentConfig && (
        <div style={styles.section}>
          <div style={styles.sectionTitle}>Agent Settings: {agentConfig.name}</div>

          {onOpenAgentSettings && (
            <div style={{ marginBottom: '16px' }}>
              <button
                style={{
                  ...styles.saveBtn,
                  background: '#2a2a4a',
                  border: '1px solid #7c5cff',
                  color: '#c0a0ff',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
                onClick={onOpenAgentSettings}
              >
                ⚙️ Open Agent Settings Screen
              </button>
              <div style={{ marginTop: '6px', fontSize: '12px', color: '#666' }}>
                Configure Soul, LLM override, Discord, and Reasoning in the dedicated agent settings screen.
              </div>
            </div>
          )}

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Agent Name</label>
            <input
              style={styles.input}
              value={agentConfig.name}
              onChange={(e) => setAgentConfig({ ...agentConfig, name: e.target.value })}
            />
          </div>

          {/* Per-agent tool-call override moved to the dedicated Agent Settings screen. */}

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Description</label>
            <input
              style={styles.input}
              value={agentConfig.description || ''}
              onChange={(e) => setAgentConfig({ ...agentConfig, description: e.target.value })}
            />
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>LLM Provider Override</label>
            <select
              style={styles.select}
              value={agentConfig.llm?.provider || ''}
              onChange={(e) => {
                const newProv = e.target.value;
                setAgentConfig({
                  ...agentConfig,
                  llm: { ...agentConfig.llm, provider: newProv, model: '' },
                });
                if (newProv) loadModelsForProvider(newProv);
              }}
            >
              <option value="">Use global default</option>
              {providers.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          </div>

            <div style={styles.fieldGroup}>
              <label style={styles.label}>LLM Model Override</label>
              <select
                style={styles.select}
                value={agentConfig.llm?.model || ''}
                onChange={(e) =>
                  setAgentConfig({ ...agentConfig, llm: { ...agentConfig.llm, model: e.target.value } })
                }
                onFocus={async () => {
                  const providerName = agentConfig.llm?.provider || globalConfig.defaultProvider;
                  if (!providerName) return;
                  if (modelsLoading[providerName]) return;
                  if (!providerModels[providerName] || providerModels[providerName].length === 0) {
                    try {
                      setModelsLoading((s) => ({ ...s, [providerName]: true }));
                      const models = await (window as any).pinsrAI.providers.getModelsForProvider(providerName);
                      setProviderModels((s) => ({ ...s, [providerName]: models || [] }));
                    } catch (err) {
                      console.error('Failed to load models for provider', providerName, err);
                      setProviderModels((s) => ({ ...s, [providerName]: [] }));
                    } finally {
                      setModelsLoading((s) => ({ ...s, [providerName]: false }));
                    }
                  }
                }}
              >
                <option value="">Leave empty for global default</option>
                {(providerModels[agentConfig.llm?.provider || globalConfig.defaultProvider] || []).map((m: any) => (
                  <option key={m.id || m.name} value={m.id || m.name}>
                    {m.name || m.id} {m.description ? ` — ${m.description}` : ''}
                  </option>
                ))}
              </select>
              {agentConfig.llm?.provider && modelsLoading[agentConfig.llm.provider] && (
                <div style={{ marginTop: 6, color: '#ccc', fontSize: 12 }}>Loading models…</div>
              )}
            </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>
              <input
                type="checkbox"
                style={styles.checkbox}
                checked={agentConfig.discord?.enabled ?? false}
                onChange={(e) =>
                  setAgentConfig({
                    ...agentConfig,
                    discord: { ...agentConfig.discord, enabled: e.target.checked },
                  })
                }
              />
              Enable Discord
            </label>
          </div>

          {agentConfig.discord?.enabled && (
            <>
              <div style={styles.fieldGroup}>
                <label style={styles.label}>Discord Bot Token</label>
                <input
                  style={styles.input}
                  type="password"
                  value={agentConfig.discord?.botToken || ''}
                  onChange={(e) =>
                    setAgentConfig({
                      ...agentConfig,
                      discord: { ...agentConfig.discord, botToken: e.target.value },
                    })
                  }
                />
              </div>

              <div style={styles.fieldGroup}>
                <label style={styles.label}>Discord Mode</label>
                <select
                  style={styles.select}
                  value={agentConfig.discord?.mode || 'both'}
                  onChange={(e) =>
                    setAgentConfig({
                      ...agentConfig,
                      discord: { ...agentConfig.discord, mode: e.target.value },
                    })
                  }
                >
                  <option value="dm-only">DM Only</option>
                  <option value="server-only">Server Only</option>
                  <option value="both">Both</option>
                </select>
              </div>
            </>
          )}

          <div style={styles.fieldGroup}>
            <div style={styles.sectionTitle}>Reasoning</div>

            <label style={styles.label}>
              <input
                type="checkbox"
                style={styles.checkbox}
                checked={agentConfig.reasoning?.enabled ?? true}
                onChange={(e) =>
                  setAgentConfig({
                    ...agentConfig,
                    reasoning: {
                      ...(agentConfig.reasoning || { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 }),
                      enabled: e.target.checked,
                    },
                  })
                }
              />
              Enable Reasoning Loop
            </label>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Max Reflection Passes</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="number"
                min={0}
                style={{ ...styles.input, maxWidth: 120 }}
                value={
                  agentConfig.reasoning?.maxReflectionPasses === 'unbounded'
                    ? 1
                    : Number(agentConfig.reasoning?.maxReflectionPasses ?? 1)
                }
                onChange={(e) => {
                  const n = Number(e.target.value || 0);
                  setAgentConfig({
                    ...agentConfig,
                    reasoning: {
                      ...(agentConfig.reasoning || { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 }),
                      maxReflectionPasses: n,
                    },
                  });
                }}
                disabled={agentConfig.reasoning?.maxReflectionPasses === 'unbounded'}
              />

              <label style={{ display: 'flex', alignItems: 'center', fontSize: 13 }}>
                <input
                  type="checkbox"
                  style={styles.checkbox}
                  checked={agentConfig.reasoning?.maxReflectionPasses === 'unbounded'}
                  onChange={(e) => {
                    const unbounded = e.target.checked;
                    setAgentConfig({
                      ...agentConfig,
                      reasoning: {
                        ...(agentConfig.reasoning || { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 }),
                        maxReflectionPasses: unbounded ? 'unbounded' : (agentConfig.reasoning?.maxReflectionPasses === 'unbounded' ? 1 : agentConfig.reasoning?.maxReflectionPasses ?? 1),
                      },
                    });
                  }}
                />
                Unbounded
              </label>
            </div>
          </div>

          <div style={styles.fieldGroup}>
            <label style={styles.label}>Max Verification Retries</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input
                type="number"
                min={0}
                style={{ ...styles.input, maxWidth: 120 }}
                value={
                  agentConfig.reasoning?.maxVerificationRetries === 'unbounded'
                    ? 1
                    : Number(agentConfig.reasoning?.maxVerificationRetries ?? 1)
                }
                onChange={(e) => {
                  const n = Number(e.target.value || 0);
                  setAgentConfig({
                    ...agentConfig,
                    reasoning: {
                      ...(agentConfig.reasoning || { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 }),
                      maxVerificationRetries: n,
                    },
                  });
                }}
                disabled={agentConfig.reasoning?.maxVerificationRetries === 'unbounded'}
              />

              <label style={{ display: 'flex', alignItems: 'center', fontSize: 13 }}>
                <input
                  type="checkbox"
                  style={styles.checkbox}
                  checked={agentConfig.reasoning?.maxVerificationRetries === 'unbounded'}
                  onChange={(e) => {
                    const unbounded = e.target.checked;
                    setAgentConfig({
                      ...agentConfig,
                      reasoning: {
                        ...(agentConfig.reasoning || { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 }),
                        maxVerificationRetries: unbounded ? 'unbounded' : (agentConfig.reasoning?.maxVerificationRetries === 'unbounded' ? 1 : agentConfig.reasoning?.maxVerificationRetries ?? 1),
                      },
                    });
                  }}
                />
                Unbounded
              </label>
            </div>
          </div>

          <button style={styles.saveBtn} onClick={saveAgent}>
            Save Agent Settings
          </button>
        </div>
      )}
    </div>
  );
}
