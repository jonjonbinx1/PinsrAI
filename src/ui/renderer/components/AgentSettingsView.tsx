/**
 * AgentSettingsView.tsx — Dedicated agent configuration screen.
 *
 * Accessible via:
 *   • The ⚙ icon button in AgentChatView's header
 *   • The "Open Agent Settings" button in SettingsPanel when an agent is selected
 *
 * Tabs:
 *   General  — name, description
 *   Soul     — SOUL.md editor (personality & rules)
 *   LLM      — provider / model override
 *   Discord  — bot token, mode
 *   Reasoning — loop settings
 */

import React, { useState, useEffect, useCallback } from 'react';
import { SkillConfigPanel } from './SkillConfigPanel';
import type { SkillInfo } from '../types';

interface Props {
  agentId: string;
  onBack: () => void;
}

type Tab = 'general' | 'soul' | 'llm' | 'discord' | 'reasoning' | 'skills';

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'general',   label: 'General',   icon: '🪪' },
  { id: 'soul',      label: 'Soul',      icon: '🧠' },
  { id: 'skills',    label: 'Skills',    icon: '🔧' },
  { id: 'llm',       label: 'LLM',       icon: '🤖' },
  { id: 'discord',   label: 'Discord',   icon: '💬' },
  { id: 'reasoning', label: 'Reasoning', icon: '🔁' },
];

const S = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    background: '#1a1a2e',
    color: '#e0e0e0',
  } as React.CSSProperties,
  topBar: {
    display: 'flex',
    alignItems: 'center',
    gap: '12px',
    padding: '12px 20px',
    borderBottom: '1px solid #2a2a4a',
    background: '#16162a',
  } as React.CSSProperties,
  backBtn: {
    padding: '6px 14px',
    background: '#2a2a4a',
    border: 'none',
    borderRadius: '6px',
    color: '#aaa',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  } as React.CSSProperties,
  title: {
    fontSize: '16px',
    fontWeight: 700,
    color: '#e0e0e0',
  } as React.CSSProperties,
  agentBadge: {
    fontSize: '13px',
    color: '#7c5cff',
    background: '#2a1a4a',
    padding: '3px 10px',
    borderRadius: '20px',
    fontWeight: 600,
  } as React.CSSProperties,
  body: {
    display: 'flex',
    flex: 1,
    overflow: 'hidden',
  } as React.CSSProperties,
  tabs: {
    width: '160px',
    borderRight: '1px solid #2a2a4a',
    padding: '12px 0',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    background: '#16162a',
  } as React.CSSProperties,
  tabBtn: (active: boolean): React.CSSProperties => ({
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '10px 16px',
    background: active ? '#2a2a4a' : 'transparent',
    border: 'none',
    borderLeft: active ? '3px solid #7c5cff' : '3px solid transparent',
    color: active ? '#fff' : '#888',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: active ? 600 : 400,
    textAlign: 'left',
    width: '100%',
  }),
  panel: {
    flex: 1,
    overflowY: 'auto',
    padding: '24px',
  } as React.CSSProperties,
  sectionTitle: {
    fontSize: '16px',
    fontWeight: 700,
    color: '#7c5cff',
    marginBottom: '16px',
    paddingBottom: '8px',
    borderBottom: '1px solid #2a2a4a',
  } as React.CSSProperties,
  fieldGroup: {
    marginBottom: '16px',
  } as React.CSSProperties,
  label: {
    display: 'block',
    fontSize: '13px',
    color: '#aaa',
    marginBottom: '6px',
    fontWeight: 500,
  } as React.CSSProperties,
  hint: {
    display: 'block',
    fontSize: '12px',
    color: '#666',
    marginBottom: '6px',
    lineHeight: '1.4',
  } as React.CSSProperties,
  input: {
    width: '100%',
    maxWidth: '480px',
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  select: {
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
    minWidth: '200px',
  } as React.CSSProperties,
  textarea: {
    width: '100%',
    maxWidth: '720px',
    padding: '12px',
    background: '#12121e',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    fontFamily: '"Fira Code", "Consolas", monospace',
    lineHeight: '1.6',
    outline: 'none',
    resize: 'vertical',
    boxSizing: 'border-box',
  } as React.CSSProperties,
  saveBtn: {
    padding: '9px 22px',
    background: '#7c5cff',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  } as React.CSSProperties,
  dangerBtn: {
    padding: '9px 22px',
    background: '#cc4444',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  } as React.CSSProperties,
  statusOk: {
    marginLeft: '12px',
    fontSize: '13px',
    color: '#44cc44',
  } as React.CSSProperties,
  statusErr: {
    marginLeft: '12px',
    fontSize: '13px',
    color: '#ff5555',
  } as React.CSSProperties,
  checkRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    fontSize: '13px',
    cursor: 'pointer',
  } as React.CSSProperties,
  charCount: {
    fontSize: '12px',
    color: '#666',
    marginTop: '4px',
    textAlign: 'right',
    maxWidth: '720px',
  } as React.CSSProperties,
  infoBox: {
    background: '#1a2a3a',
    border: '1px solid #2a4a6a',
    borderRadius: '6px',
    padding: '10px 14px',
    fontSize: '12px',
    color: '#8ab4d0',
    lineHeight: '1.6',
    marginBottom: '16px',
    maxWidth: '720px',
  } as React.CSSProperties,
  rowBtns: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    marginTop: '4px',
  } as React.CSSProperties,
};

export function AgentSettingsView({ agentId, onBack }: Props): React.JSX.Element {
  const [activeTab, setActiveTab] = useState<Tab>('general');
  const [agentConfig, setAgentConfig] = useState<any>(null);
  const [providers, setProviders] = useState<string[]>([]);
  const [providerModels, setProviderModels] = useState<Record<string, any[]>>({});
  const [modelsLoading, setModelsLoading] = useState<Record<string, boolean>>({});
  const [globalConfig, setGlobalConfig] = useState<any>(null);

  // Skills state
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [configuringSkill, setConfiguringSkill] = useState<SkillInfo | null>(null);

  // Soul state
  const [soulContent, setSoulContent] = useState<string>('');
  const [soulOriginal, setSoulOriginal] = useState<string>('');
  const [soulStatus, setSoulStatus] = useState<string>('');

  // Config save status
  const [configStatus, setConfigStatus] = useState<string>('');
  const [configError, setConfigError] = useState<string>('');

  const clearConfigStatus = () => {
    setConfigStatus('');
    setConfigError('');
  };

  const flashOk = (msg: string) => {
    setConfigError('');
    setConfigStatus(msg);
    setTimeout(() => setConfigStatus(''), 2500);
  };

  const flashErr = (msg: string) => {
    setConfigStatus('');
    setConfigError(msg);
    setTimeout(() => setConfigError(''), 4000);
  };

  const load = useCallback(async () => {
    try {
      const [cfg, gc, provList, skillList] = await Promise.all([
        window.pinsrAI.agents.getConfig(agentId),
        window.pinsrAI.config.get(),
        window.pinsrAI.providers.list(),
        window.pinsrAI.skills.list(),
      ]);
      setAgentConfig(cfg);
      setGlobalConfig(gc);
      setProviders(provList);
      setSkills(skillList);

      const soul = await (window as any).pinsrAI.agents.getSoul(agentId);
      setSoulContent(soul || '');
      setSoulOriginal(soul || '');
    } catch (err) {
      console.error('AgentSettingsView: failed to load', err);
    }
  }, [agentId]);

  useEffect(() => {
    load();
  }, [load]);

  const fetchModels = async (providerName: string) => {
    if (!providerName || modelsLoading[providerName]) return;
    if (providerModels[providerName]?.length) return;
    try {
      setModelsLoading((s) => ({ ...s, [providerName]: true }));
      const models = await (window as any).pinsrAI.providers.getModelsForProvider(providerName);
      setProviderModels((s) => ({ ...s, [providerName]: models || [] }));
    } catch {
      setProviderModels((s) => ({ ...s, [providerName]: [] }));
    } finally {
      setModelsLoading((s) => ({ ...s, [providerName]: false }));
    }
  };

  const saveConfig = async () => {
    if (!agentConfig) return;
    clearConfigStatus();
    try {
      await window.pinsrAI.agents.saveConfig(agentId, agentConfig);
      flashOk('Saved ✓');
    } catch (err) {
      flashErr(`Error: ${err}`);
    }
  };

  const saveSoul = async () => {
    setSoulStatus('');
    try {
      await (window as any).pinsrAI.agents.saveSoul(agentId, soulContent);
      setSoulOriginal(soulContent);
      setSoulStatus('saved');
      setTimeout(() => setSoulStatus(''), 2500);
    } catch (err) {
      setSoulStatus('error');
      setTimeout(() => setSoulStatus(''), 4000);
    }
  };

  const resetSoul = () => {
    setSoulContent(soulOriginal);
    setSoulStatus('');
  };

  if (!agentConfig) {
    return (
      <div style={{ ...S.root, alignItems: 'center', justifyContent: 'center' }}>
        Loading agent settings…
      </div>
    );
  }

  const effectiveProvider = agentConfig.llm?.provider || globalConfig?.defaultProvider || '';

  // ── Render helpers ──────────────────────────────────────────────────────

  const renderGeneral = () => (
    <div>
      <div style={S.sectionTitle}>General</div>

      <div style={S.fieldGroup}>
        <label style={S.label}>Agent Name</label>
        <input
          style={S.input}
          value={agentConfig.name ?? ''}
          onChange={(e) => setAgentConfig({ ...agentConfig, name: e.target.value })}
        />
      </div>

      <div style={S.fieldGroup}>
        <label style={S.label}>Description</label>
        <input
          style={S.input}
          placeholder="Optional short description"
          value={agentConfig.description ?? ''}
          onChange={(e) => setAgentConfig({ ...agentConfig, description: e.target.value })}
        />
      </div>

      <div style={S.fieldGroup}>
        <label style={S.label}>Per-agent tool-call limit (override)</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            type="number"
            min={0}
            style={{ ...S.input, maxWidth: 180 }}
            value={agentConfig.maxToolCalls ?? ''}
            onChange={(e) => setAgentConfig({ ...agentConfig, maxToolCalls: e.target.value === '' ? undefined : Number(e.target.value) })}
            placeholder="Leave empty to use global default"
          />
          <button style={S.saveBtn} onClick={saveConfig}>Save</button>
        </div>
        <div style={S.hint}>
          If empty, the global per-agent default is used. An explicit value here takes precedence.
        </div>
        <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
          <button style={S.saveBtn} onClick={async () => {
            try {
              const counts = await (window as any).pinsrAI.toolcalls.get(agentId);
              alert(`Agent calls: ${counts.agentCount ?? 0}`);
            } catch (err) { alert('Failed to retrieve counts'); }
          }}>Show Counts</button>
          <button style={S.dangerBtn} onClick={async () => {
            if (!confirm('Reset this agent\'s tool-call counter?')) return;
            await (window as any).pinsrAI.toolcalls.resetAgent(agentId);
            alert('Agent counter reset');
          }}>Reset Agent Counter</button>
        </div>
      </div>

      <div style={S.rowBtns}>
        <button style={S.saveBtn} onClick={saveConfig}>Save</button>
        {configStatus && <span style={S.statusOk}>{configStatus}</span>}
        {configError && <span style={S.statusErr}>{configError}</span>}
      </div>
    </div>
  );

  const renderSoul = () => {
    const isDirty = soulContent !== soulOriginal;
    return (
      <div>
        <div style={S.sectionTitle}>Soul (SOUL.md)</div>

        <div style={S.infoBox}>
          <strong>What is SOUL.md?</strong><br />
          SOUL.md defines this agent's <em>personality, rules, and system context</em>.
          Its content is prepended to every conversation as a system prompt.
          Keep skill invocation syntax out of here — it has no effect and may confuse the model.
          Changes take effect immediately on the next message (the agent reloads the file automatically).
        </div>

        <div style={S.fieldGroup}>
          <textarea
            style={{ ...S.textarea, height: '420px', width: '100%' }}
            value={soulContent}
            onChange={(e) => setSoulContent(e.target.value)}
            placeholder="# My Agent&#10;&#10;You are a helpful assistant..."
            spellCheck={false}
          />
          <div style={S.charCount}>{soulContent.length} characters</div>
        </div>

        <div style={S.rowBtns}>
          <button style={S.saveBtn} onClick={saveSoul} disabled={!isDirty}>
            Save Soul
          </button>
          {isDirty && (
            <button style={{ ...S.saveBtn, background: '#444' }} onClick={resetSoul}>
              Reset
            </button>
          )}
          {soulStatus === 'saved' && <span style={S.statusOk}>Soul saved ✓</span>}
          {soulStatus === 'error' && <span style={S.statusErr}>Failed to save</span>}
          {isDirty && soulStatus === '' && (
            <span style={{ fontSize: '12px', color: '#ff9944' }}>Unsaved changes</span>
          )}
        </div>
      </div>
    );
  };

  const renderLlm = () => (
    <div>
      <div style={S.sectionTitle}>LLM Override</div>

      <div style={S.fieldGroup}>
        <label style={S.label}>Provider</label>
        <span style={S.hint}>Overrides the global default for this agent only.</span>
        <select
          style={S.select}
          value={agentConfig.llm?.provider ?? ''}
          onChange={(e) =>
            setAgentConfig({ ...agentConfig, llm: { ...agentConfig.llm, provider: e.target.value } })
          }
        >
          <option value="">Use global default ({globalConfig?.defaultProvider || 'none'})</option>
          {providers.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </select>
      </div>

      <div style={S.fieldGroup}>
        <label style={S.label}>Model</label>
        <span style={S.hint}>Leave blank to use the global default model.</span>
        <select
          style={S.select}
          value={agentConfig.llm?.model ?? ''}
          onChange={(e) =>
            setAgentConfig({ ...agentConfig, llm: { ...agentConfig.llm, model: e.target.value } })
          }
          onFocus={() => fetchModels(effectiveProvider)}
        >
          <option value="">Use provider default</option>
          {(providerModels[effectiveProvider] || []).map((m: any) => (
            <option key={m.id || m.name} value={m.id || m.name}>
              {m.name || m.id}{m.description ? ` — ${m.description}` : ''}
            </option>
          ))}
        </select>
        {effectiveProvider && modelsLoading[effectiveProvider] && (
          <div style={{ marginTop: 6, color: '#ccc', fontSize: 12 }}>Loading models…</div>
        )}
      </div>

      <div style={S.rowBtns}>
        <button style={S.saveBtn} onClick={saveConfig}>Save</button>
        {configStatus && <span style={S.statusOk}>{configStatus}</span>}
        {configError && <span style={S.statusErr}>{configError}</span>}
      </div>
    </div>
  );

  const renderDiscord = () => (
    <div>
      <div style={S.sectionTitle}>Discord Integration</div>

      <div style={S.fieldGroup}>
        <label style={S.checkRow}>
          <input
            type="checkbox"
            checked={agentConfig.discord?.enabled ?? false}
            onChange={(e) =>
              setAgentConfig({ ...agentConfig, discord: { ...agentConfig.discord, enabled: e.target.checked } })
            }
          />
          Enable Discord Bot
        </label>
      </div>

      {agentConfig.discord?.enabled && (
        <>
          <div style={S.fieldGroup}>
            <label style={S.label}>Bot Token</label>
            <input
              style={S.input}
              type="password"
              value={agentConfig.discord?.botToken ?? ''}
              onChange={(e) =>
                setAgentConfig({ ...agentConfig, discord: { ...agentConfig.discord, botToken: e.target.value } })
              }
            />
          </div>

          <div style={S.fieldGroup}>
            <label style={S.label}>Mode</label>
            <select
              style={S.select}
              value={agentConfig.discord?.mode ?? 'both'}
              onChange={(e) =>
                setAgentConfig({ ...agentConfig, discord: { ...agentConfig.discord, mode: e.target.value } })
              }
            >
              <option value="dm-only">DM Only</option>
              <option value="server-only">Server Only</option>
              <option value="both">Both</option>
            </select>
          </div>
        </>
      )}

      <div style={S.rowBtns}>
        <button style={S.saveBtn} onClick={saveConfig}>Save</button>
        {configStatus && <span style={S.statusOk}>{configStatus}</span>}
        {configError && <span style={S.statusErr}>{configError}</span>}
      </div>
    </div>
  );

  const renderReasoning = () => {
    const r = agentConfig.reasoning ?? { enabled: true, maxReflectionPasses: 1, maxVerificationRetries: 1 };

    const setR = (patch: Partial<typeof r>) =>
      setAgentConfig({ ...agentConfig, reasoning: { ...r, ...patch } });

    return (
      <div>
        <div style={S.sectionTitle}>Reasoning Loop</div>

        <div style={S.fieldGroup}>
          <label style={S.checkRow}>
            <input
              type="checkbox"
              checked={r.enabled ?? true}
              onChange={(e) => setR({ enabled: e.target.checked })}
            />
            Enable Reasoning Loop
          </label>
          <span style={{ ...S.hint, marginTop: '6px' }}>
            When enabled the agent plans, reflects, and verifies multi-step tasks.
          </span>
        </div>

        <div style={S.fieldGroup}>
          <label style={S.label}>Max Reflection Passes</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <input
              type="number"
              min={0}
              style={{ ...S.input, maxWidth: 100 }}
              disabled={r.maxReflectionPasses === 'unbounded'}
              value={r.maxReflectionPasses === 'unbounded' ? 1 : Number(r.maxReflectionPasses ?? 1)}
              onChange={(e) => setR({ maxReflectionPasses: Number(e.target.value || 0) })}
            />
            <label style={S.checkRow}>
              <input
                type="checkbox"
                checked={r.maxReflectionPasses === 'unbounded'}
                onChange={(e) =>
                  setR({ maxReflectionPasses: e.target.checked ? 'unbounded' : (r.maxReflectionPasses === 'unbounded' ? 1 : r.maxReflectionPasses ?? 1) })
                }
              />
              Unbounded
            </label>
          </div>
        </div>

        <div style={S.fieldGroup}>
          <label style={S.label}>Max Verification Retries</label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <input
              type="number"
              min={0}
              style={{ ...S.input, maxWidth: 100 }}
              disabled={r.maxVerificationRetries === 'unbounded'}
              value={r.maxVerificationRetries === 'unbounded' ? 1 : Number(r.maxVerificationRetries ?? 1)}
              onChange={(e) => setR({ maxVerificationRetries: Number(e.target.value || 0) })}
            />
            <label style={S.checkRow}>
              <input
                type="checkbox"
                checked={r.maxVerificationRetries === 'unbounded'}
                onChange={(e) =>
                  setR({ maxVerificationRetries: e.target.checked ? 'unbounded' : (r.maxVerificationRetries === 'unbounded' ? 1 : r.maxVerificationRetries ?? 1) })
                }
              />
              Unbounded
            </label>
          </div>
        </div>

        <div style={S.rowBtns}>
          <button style={S.saveBtn} onClick={saveConfig}>Save</button>
          {configStatus && <span style={S.statusOk}>{configStatus}</span>}
          {configError && <span style={S.statusErr}>{configError}</span>}
        </div>
      </div>
    );
  };

  // ── Helper: is a skill enabled for this agent? ──────────────────────────────
  const isSkillEnabled = (skillName: string): boolean => {
    if (!agentConfig) return true;
    const { enabledSkills, disabledSkills } = agentConfig;
    if (enabledSkills?.includes('*')) {
      // wildcard mode: enabled unless explicitly disabled
      return !(disabledSkills ?? []).includes(skillName);
    }
    return (enabledSkills ?? []).includes(skillName);
  };

  const toggleSkill = (skillName: string, enabled: boolean) => {
    if (!agentConfig) return;
    const usingWildcard = (agentConfig.enabledSkills ?? []).includes('*');
    if (usingWildcard) {
      // Add to or remove from disabledSkills
      const disabled: string[] = agentConfig.disabledSkills ?? [];
      setAgentConfig({
        ...agentConfig,
        disabledSkills: enabled
          ? disabled.filter((n) => n !== skillName)
          : [...disabled.filter((n) => n !== skillName), skillName],
      });
    } else {
      // Explicit list mode
      const enabled2: string[] = agentConfig.enabledSkills ?? [];
      setAgentConfig({
        ...agentConfig,
        enabledSkills: enabled
          ? [...enabled2.filter((n) => n !== skillName), skillName]
          : enabled2.filter((n) => n !== skillName),
      });
    }
  };

  const renderSkills = () => (
    <div>
      {configuringSkill && (
        <SkillConfigPanel
          skill={configuringSkill}
          selectedAgentId={agentId}
          onClose={() => setConfiguringSkill(null)}
        />
      )}

      <div style={S.sectionTitle}>Skills</div>

      <div style={S.infoBox}>
        Toggle skills on/off for this agent. Disabled skills are never offered to the LLM.
        Skills with a <strong>Configure</strong> button have agent-level settings that override globals.
      </div>

      <div style={{ marginBottom: '16px', display: 'flex', gap: '8px' }}>
        <button
          style={{ ...S.saveBtn, fontSize: '12px', padding: '6px 14px' }}
          onClick={() => {
            // Enable all: use wildcard, empty disabledSkills
            setAgentConfig({ ...agentConfig, enabledSkills: ['*'], disabledSkills: [] });
          }}
        >
          Enable All
        </button>
        <button
          style={{ ...S.saveBtn, background: '#444', fontSize: '12px', padding: '6px 14px' }}
          onClick={() => {
            // Disable all: wildcard + everything in disabledSkills
            setAgentConfig({
              ...agentConfig,
              enabledSkills: ['*'],
              disabledSkills: skills.map((s) => s.name),
            });
          }}
        >
          Disable All
        </button>
      </div>

      {skills.length === 0 ? (
        <div style={{ color: '#666', fontSize: '14px', padding: '20px 0' }}>No skills loaded.</div>
      ) : (
        skills.map((skill) => {
          const enabled = isSkillEnabled(skill.name);
          const hasConfig = !!skill.uiSchema;
          const displayId = skill.contributor && skill.contributor.trim() !== ''
            ? `${skill.contributor}/${skill.name}`
            : skill.name;

          return (
            <div
              key={displayId}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '14px',
                padding: '14px',
                marginBottom: '10px',
                background: enabled ? '#1e1e38' : '#161626',
                border: `1px solid ${enabled ? '#2a2a4a' : '#1a1a3a'}`,
                borderRadius: '8px',
                opacity: enabled ? 1 : 0.6,
              }}
            >
              {/* Toggle */}
              <div style={{ paddingTop: '2px', flexShrink: 0 }}>
                <button
                  title={enabled ? 'Disable skill' : 'Enable skill'}
                  onClick={() => toggleSkill(skill.name, !enabled)}
                  style={{
                    width: '40px',
                    height: '22px',
                    borderRadius: '11px',
                    border: 'none',
                    cursor: 'pointer',
                    background: enabled ? '#7c5cff' : '#3a3a5a',
                    position: 'relative',
                    transition: 'background 0.15s',
                    flexShrink: 0,
                  }}
                >
                  <span
                    style={{
                      position: 'absolute',
                      top: '3px',
                      left: enabled ? '22px' : '4px',
                      width: '16px',
                      height: '16px',
                      borderRadius: '50%',
                      background: '#fff',
                      transition: 'left 0.15s',
                    }}
                  />
                </button>
              </div>

              {/* Info */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '3px' }}>
                  <span style={{ fontWeight: 700, fontSize: '14px', color: '#e0e0e0' }}>{displayId}</span>
                  <span style={{ fontSize: '11px', color: '#666', fontFamily: 'monospace' }}>v{skill.version}</span>
                  {!skill.valid && (
                    <span style={{ fontSize: '11px', color: '#ff5555', background: '#3a1a1a', borderRadius: '3px', padding: '1px 6px' }}>invalid</span>
                  )}
                  {!enabled && (
                    <span style={{ fontSize: '11px', color: '#888', background: '#2a2a4a', borderRadius: '3px', padding: '1px 6px' }}>disabled</span>
                  )}
                  {hasConfig && (
                    <span style={{ fontSize: '11px', color: '#ffaa44', background: '#2a2a1a', borderRadius: '3px', padding: '1px 6px' }}>configurable</span>
                  )}
                </div>
                <div style={{ fontSize: '12px', color: '#999', marginBottom: '4px' }}>{skill.description}</div>
                {skill.tags?.length > 0 && (
                  <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                    {skill.tags.map((t) => (
                      <span key={t} style={{ fontSize: '10px', color: '#888', background: '#2a2a4a', borderRadius: '3px', padding: '1px 6px' }}>{t}</span>
                    ))}
                  </div>
                )}
              </div>

              {/* Configure button */}
              {hasConfig && (
                <button
                  style={{
                    ...S.saveBtn,
                    background: '#2a2a4a',
                    border: '1px solid #ffaa44',
                    color: '#ffaa44',
                    fontSize: '12px',
                    padding: '5px 12px',
                    flexShrink: 0,
                    alignSelf: 'center',
                  }}
                  onClick={() => setConfiguringSkill(skill)}
                >
                  Configure
                </button>
              )}
            </div>
          );
        })
      )}

      <div style={{ marginTop: '16px', ...S.rowBtns }}>
        <button style={S.saveBtn} onClick={saveConfig}>Save Changes</button>
        {configStatus && <span style={S.statusOk}>{configStatus}</span>}
        {configError && <span style={S.statusErr}>{configError}</span>}
      </div>
    </div>
  );

  const renderPanel = () => {
    switch (activeTab) {
      case 'general':   return renderGeneral();
      case 'soul':      return renderSoul();
      case 'skills':    return renderSkills();
      case 'llm':       return renderLlm();
      case 'discord':   return renderDiscord();
      case 'reasoning': return renderReasoning();
    }
  };

  return (
    <div style={S.root}>
      {/* Top bar */}
      <div style={S.topBar}>
        <button style={S.backBtn} onClick={onBack} title="Back">← Back</button>
        <span style={S.title}>Agent Settings</span>
        <span style={S.agentBadge}>{agentConfig.name || agentId}</span>
      </div>

      {/* Body: side tabs + panel */}
      <div style={S.body}>
        <nav style={S.tabs}>
          {TABS.map(({ id, label, icon }) => (
            <button
              key={id}
              style={S.tabBtn(activeTab === id)}
              onClick={() => setActiveTab(id)}
            >
              <span>{icon}</span>
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div style={S.panel}>
          {renderPanel()}
        </div>
      </div>
    </div>
  );
}
