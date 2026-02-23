/**
 * SkillConfigPanel.tsx — Declarative UI config panel for skills.
 *
 * Renders a modal panel driven entirely by the skill's declared `uiSchema`.
 * No skill-provided code runs here. All UI elements are produced by this
 * component from plain data.
 *
 * Features:
 *  - Global / Agent scope tabs
 *  - Source badges (inherited from global, overridden at agent level, default)
 *  - Inline validation error display
 *  - Link buttons open URLs in the system browser via the harness shell bridge
 *  - Action buttons invoke harness-registered handlers (not skill code)
 */

import React, { useState, useEffect, useCallback } from 'react';
import type { SkillInfo, UiField, ResolvedSkillConfig, ConfigSource } from '../types';

interface Props {
  skill: SkillInfo;
  selectedAgentId: string | null;
  onClose: () => void;
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const st = {
  overlay: {
    position: 'fixed' as const,
    inset: 0,
    background: 'rgba(0,0,0,0.65)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
  },
  panel: {
    background: '#1e1e38',
    border: '1px solid #3a3a5a',
    borderRadius: '10px',
    width: '580px',
    maxWidth: '95vw',
    maxHeight: '85vh',
    display: 'flex',
    flexDirection: 'column' as const,
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '16px 20px',
    borderBottom: '1px solid #2a2a4a',
    flexShrink: 0,
  },
  title: {
    fontSize: '16px',
    fontWeight: 700,
    color: '#7c5cff',
  },
  subtitle: {
    fontSize: '12px',
    color: '#888',
    marginTop: '2px',
  },
  closeBtn: {
    background: 'none',
    border: 'none',
    color: '#888',
    cursor: 'pointer',
    fontSize: '18px',
    padding: '4px 8px',
    borderRadius: '4px',
  },
  tabs: {
    display: 'flex',
    gap: '8px',
    padding: '12px 20px 0',
    borderBottom: '1px solid #2a2a4a',
    flexShrink: 0,
  },
  tab: {
    padding: '6px 14px',
    borderRadius: '6px 6px 0 0',
    border: 'none',
    cursor: 'pointer',
    fontSize: '12px',
    fontWeight: 600,
    background: '#2a2a4a',
    color: '#aaa',
  },
  tabActive: {
    background: '#7c5cff',
    color: '#fff',
  },
  body: {
    flex: 1,
    overflowY: 'auto' as const,
    padding: '20px',
  },
  fieldGroup: {
    marginBottom: '16px',
  },
  label: {
    display: 'flex',
    alignItems: 'center',
    gap: '6px',
    fontSize: '13px',
    color: '#ccc',
    marginBottom: '4px',
    fontWeight: 500,
  },
  required: {
    color: '#ff5555',
    fontSize: '11px',
  },
  sourceBadge: {
    padding: '1px 6px',
    borderRadius: '3px',
    fontSize: '10px',
    fontWeight: 600,
  },
  description: {
    fontSize: '11px',
    color: '#666',
    marginBottom: '4px',
  },
  input: {
    width: '100%',
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
    boxSizing: 'border-box' as const,
  },
  inputError: {
    borderColor: '#ff5555',
  },
  errorText: {
    color: '#ff5555',
    fontSize: '11px',
    marginTop: '3px',
  },
  select: {
    width: '100%',
    padding: '8px 12px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
  },
  toggleRow: {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
  },
  toggle: {
    width: '36px',
    height: '20px',
    borderRadius: '10px',
    border: 'none',
    cursor: 'pointer',
    position: 'relative' as const,
    flexShrink: 0,
    transition: 'background 0.2s',
  },
  toggleOn: { background: '#7c5cff' },
  toggleOff: { background: '#3a3a5a' },
  linkBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 14px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#44aaff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 500,
    textDecoration: 'none',
  },
  actionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '8px 14px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#ffaa00',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 500,
  },
  actionResult: {
    marginTop: '6px',
    padding: '6px 10px',
    borderRadius: '4px',
    fontSize: '12px',
  },
  actionSuccess: { background: '#1a3a1a', color: '#44cc44' },
  actionFailure: { background: '#3a1a1a', color: '#ff5555' },
  arrayRow: {
    display: 'flex',
    gap: '6px',
    marginBottom: '4px',
  },
  arrayInput: {
    flex: 1,
    padding: '6px 10px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
  },
  removeBtn: {
    padding: '4px 10px',
    background: '#3a1a1a',
    border: 'none',
    borderRadius: '6px',
    color: '#ff5555',
    cursor: 'pointer',
    fontSize: '12px',
  },
  addBtn: {
    padding: '4px 10px',
    background: '#2a3a2a',
    border: 'none',
    borderRadius: '6px',
    color: '#44cc44',
    cursor: 'pointer',
    fontSize: '12px',
    marginTop: '4px',
  },
  footer: {
    display: 'flex',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: '10px',
    padding: '12px 20px',
    borderTop: '1px solid #2a2a4a',
    flexShrink: 0,
  },
  cancelBtn: {
    padding: '8px 16px',
    background: '#2a2a4a',
    border: 'none',
    borderRadius: '6px',
    color: '#ccc',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  },
  saveBtn: {
    padding: '8px 20px',
    background: '#7c5cff',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  },
  saveStatus: {
    fontSize: '12px',
    color: '#44cc44',
  },
  noSchema: {
    color: '#666',
    fontSize: '14px',
    textAlign: 'center' as const,
    padding: '40px 20px',
  },
  inheritedNote: {
    fontSize: '11px',
    color: '#888',
    marginTop: '12px',
    padding: '8px 10px',
    background: '#16162a',
    borderRadius: '6px',
    borderLeft: '3px solid #2a2a4a',
  },
};

// ─── Source Badge ─────────────────────────────────────────────────────────────

const sourceColors: Record<ConfigSource, { bg: string; color: string; label: string }> = {
  default: { bg: '#2a2a3a', color: '#888', label: 'default' },
  global:  { bg: '#1a2a3a', color: '#44aaff', label: 'global' },
  agent:   { bg: '#1a3a1a', color: '#44cc44', label: 'agent override' },
};

function SourceBadge({ source }: { source?: ConfigSource }) {
  if (!source) return null;
  const c = sourceColors[source];
  return (
    <span style={{ ...st.sourceBadge, background: c.bg, color: c.color }}>
      {c.label}
    </span>
  );
}

// ─── Individual Field Renderers ───────────────────────────────────────────────

interface FieldProps {
  field: UiField;
  value: unknown;
  source?: ConfigSource;
  error?: string;
  onChange: (key: string, val: unknown) => void;
  onAction: (actionId: string) => void;
  actionResult?: { success: boolean; message: string } | null;
  disabled: boolean;
  selectedAgentId?: string | null;
}

function FieldRenderer({
  field, value, source, error, onChange, onAction, actionResult, disabled, selectedAgentId,
}: FieldProps): React.JSX.Element {
  const hasError = !!error;

  // Link button — no config value, just opens a URL
  if (field.type === 'link') {
    return (
      <div style={st.fieldGroup}>
        <div style={st.description}>{field.description}</div>
        <button
          style={st.linkBtn}
          onClick={async () => {
            try { await window.pinsrAI.shell.openExternal((field as any).url); }
            catch { /* ignore */ }
          }}
        >
          ↗ {field.label}
        </button>
      </div>
    );
  }

  // Action button — invokes a harness-registered handler
  if (field.type === 'action') {
    return (
      <div style={st.fieldGroup}>
        <div style={st.description}>{field.description}</div>
        <button
          style={{ ...st.actionBtn, opacity: disabled ? 0.5 : 1 }}
          disabled={disabled}
          onClick={() => onAction((field as any).actionId)}
        >
          ▶ {field.label}
        </button>
        {actionResult && (
          <div style={{ ...st.actionResult, ...(actionResult.success ? st.actionSuccess : st.actionFailure) }}>
            {actionResult.message}
          </div>
        )}
      </div>
    );
  }

  const str = value !== undefined && value !== null ? String(value) : '';

  return (
    <div style={st.fieldGroup}>
      <label style={st.label}>
        {field.label}
        {field.required && <span style={st.required}>*</span>}
        <SourceBadge source={source} />
      </label>
      {field.description && <div style={st.description}>{field.description}</div>}

      {/* boolean toggle */}
      {field.type === 'boolean' && (
        <div style={st.toggleRow}>
          <button
            style={{
              ...st.toggle,
              ...(value ? st.toggleOn : st.toggleOff),
              opacity: disabled ? 0.5 : 1,
            }}
            disabled={disabled}
            onClick={() => onChange(field.key, !value)}
            title={value ? 'On' : 'Off'}
          >
            <span style={{
              display: 'block',
              width: '14px',
              height: '14px',
              borderRadius: '50%',
              background: '#fff',
              position: 'absolute',
              top: '3px',
              left: value ? '19px' : '3px',
              transition: 'left 0.2s',
            }} />
          </button>
          <span style={{ color: '#ccc', fontSize: '13px' }}>{value ? 'Enabled' : 'Disabled'}</span>
        </div>
      )}

      {/* dropdown */}
      {field.type === 'dropdown' && (
        <select
          style={{ ...st.select, ...(hasError ? st.inputError : {}), opacity: disabled ? 0.5 : 1 }}
          disabled={disabled}
          value={str}
          onChange={(e) => onChange(field.key, e.target.value)}
        >
          <option value="">— select —</option>
          {((field as any).options as Array<{ label: string; value: string }>).map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      )}

      {/* array */}
      {field.type === 'array' && (
        <ArrayField
          field={field}
          value={Array.isArray(value) ? value as string[] : []}
          disabled={disabled}
          onChange={(arr) => onChange(field.key, arr)}
          selectedAgentId={selectedAgentId}
        />
      )}

      {/* number */}
      {field.type === 'number' && (
        <input
          type="number"
          style={{ ...st.input, ...(hasError ? st.inputError : {}), opacity: disabled ? 0.5 : 1 }}
          disabled={disabled}
          value={str}
          min={(field as any).min}
          max={(field as any).max}
          step={(field as any).step ?? 1}
          onChange={(e) => onChange(field.key, e.target.value === '' ? '' : Number(e.target.value))}
        />
      )}

      {/* text, secret, directory, file, object (raw JSON) */}
      {(field.type === 'text' || field.type === 'secret' || field.type === 'directory' ||
        field.type === 'file' || field.type === 'object') && (
        <div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input
              type={field.type === 'secret' ? 'password' : 'text'}
              style={{ ...st.input, ...(hasError ? st.inputError : {}), opacity: disabled ? 0.5 : 1 }}
              disabled={disabled}
              value={field.type === 'object' ? (typeof value === 'object' ? JSON.stringify(value) : str) : str}
              placeholder={(field as any).placeholder ?? ''}
              onChange={(e) => {
                if (field.type === 'object') {
                  try { onChange(field.key, JSON.parse(e.target.value)); }
                  catch { onChange(field.key, e.target.value); }
                } else {
                  onChange(field.key, e.target.value);
                }
              }}
            />
            {(field.type === 'directory' || field.type === 'file') && (
              <button
                style={{ ...st.linkBtn, padding: '6px 10px', fontSize: '12px' }}
                onClick={async () => {
                  try {
                    const hint = (field as any).hint as Record<string, any> | undefined;
                    const picker = hint?.picker as string | undefined;
                    let props: string[] = [];
                    if (picker === 'both') {
                      props = ['openFile', 'openDirectory'];
                    } else {
                      props = field.type === 'directory' ? ['openDirectory'] : ['openFile'];
                    }
                    const res = await window.pinsrAI.fs.showOpenDialog({ agentId: selectedAgentId ?? null, properties: props });
                    if (!res || res.canceled || !res.paths || res.paths.length === 0) return;
                    const p = res.paths[0];
                    if (p.insideWorkspace && p.relpath) {
                      onChange(field.key, p.relpath === '.' ? '' : p.relpath);
                    } else if (p.realpath) {
                      onChange(field.key, p.realpath);
                    } else if (p.path) {
                      onChange(field.key, p.path);
                    }
                  } catch (err) {
                    console.error('File picker failed', err);
                  }
                }}
              >
                Browse…
              </button>
            )}
          </div>

          {/* Preview metadata for file/directory selections */}
          {(value !== undefined && value !== null) && (field.type === 'file' || field.type === 'directory') && (
            <div style={{ marginTop: '6px', fontSize: '12px', color: '#aaa' }}>
              {typeof value === 'string' && (
                <span>Selected: {value}</span>
              )}
            </div>
          )}
        </div>
      )}

      {hasError && <div style={st.errorText}>{error}</div>}
    </div>
  );
}

// ─── Array Field Helper ───────────────────────────────────────────────────────

function ArrayField({
  field, value, disabled, onChange, selectedAgentId,
}: {
  field: UiField;
  value: string[];
  disabled: boolean;
  onChange: (arr: string[]) => void;
  selectedAgentId?: string | null;
}): React.JSX.Element {
  const items = value.length > 0 ? value : [''];
  const update = (i: number, v: string) => {
    const next = [...items];
    next[i] = v;
    onChange(next.filter((x) => x !== ''));
  };
  const remove = (i: number) => {
    const next = items.filter((_, idx) => idx !== i);
    onChange(next.filter((x) => x !== ''));
  };
  const add = () => onChange([...items.filter((x) => x !== ''), '']);

  const itemType = (field as any).itemType as string | undefined;
  const hint = (field as any).hint as Record<string, any> | undefined;

  return (
    <div>
      {items.map((item, i) => (
        <div key={i} style={st.arrayRow}>
          <input
            style={st.arrayInput}
            disabled={disabled}
            value={item}
            placeholder={(field as any).placeholder ?? ''}
            onChange={(e) => update(i, e.target.value)}
          />
          {/* If array items are files or directories, render a Browse button per-item */}
          {((itemType === 'file' || itemType === 'directory') && (
            <button
              style={st.linkBtn}
              disabled={disabled}
              onClick={async () => {
                try {
                  // Determine properties based on itemType and hint.picker
                  let props: string[] = [];
                  const picker = hint?.picker as string | undefined;
                  if (picker === 'both') {
                    props = ['openFile', 'openDirectory'];
                  } else {
                    props = itemType === 'directory' ? ['openDirectory'] : ['openFile'];
                  }
                  // if hint.multiple is true, allow multiple selection
                  if (hint && hint.multiple) props.push('multiSelections');
                  const res = await window.pinsrAI.fs.showOpenDialog({ agentId: selectedAgentId ?? null, properties: props });
                  if (!res || res.canceled || !res.paths || res.paths.length === 0) return;
                  // If multiple selections, replace current item with first and append others
                  if (res.paths.length > 1) {
                    const next = [...items];
                    next[i] = res.paths[0].relpath ?? res.paths[0].realpath ?? res.paths[0].path;
                    for (let j = 1; j < res.paths.length; j++) next.push(res.paths[j].relpath ?? res.paths[j].realpath ?? res.paths[j].path);
                    onChange(next.filter((x) => x !== ''));
                  } else {
                    const p = res.paths[0];
                    const val = p.relpath ?? p.realpath ?? p.path;
                    update(i, val);
                  }
                } catch (err) {
                  console.error('Array item file picker failed', err);
                }
              }}
            >
              Browse…
            </button>
          )) || <button style={st.removeBtn} disabled={disabled} onClick={() => remove(i)}>✕</button>}
        </div>
      ))}
      <button style={st.addBtn} disabled={disabled} onClick={add}>+ Add</button>
    </div>
  );
}

// ─── Main Panel Component ─────────────────────────────────────────────────────

export function SkillConfigPanel({ skill, selectedAgentId, onClose }: Props): React.JSX.Element {
  const schema = skill.uiSchema;

  type Scope = 'global' | 'agent';
  const [scope, setScope] = useState<Scope>('global');
  const [resolved, setResolved] = useState<ResolvedSkillConfig | null>(null);
  const [localValues, setLocalValues] = useState<Record<string, unknown>>({});
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});
  const [actionResults, setActionResults] = useState<Record<string, { success: boolean; message: string } | null>>({});
  const [saveStatus, setSaveStatus] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await window.pinsrAI.skills.getUiConfig(
        skill.name,
        scope === 'agent' && selectedAgentId ? selectedAgentId : undefined,
      );
      setResolved(res);
      setLocalValues({ ...res.values });
    } catch (err) {
      console.error('Failed to load skill UI config:', err);
    } finally {
      setLoading(false);
    }
  }, [skill.name, scope, selectedAgentId]);

  useEffect(() => { loadConfig(); }, [loadConfig]);

  // Switch tab → reload
  const handleScopeChange = (s: Scope) => {
    setScope(s);
    setValidationErrors({});
    setSaveStatus('');
    setActionResults({});
  };

  const handleChange = (key: string, val: unknown) => {
    setLocalValues((prev) => ({ ...prev, [key]: val }));
    setValidationErrors((prev) => { const n = { ...prev }; delete n[key]; return n; });
    setSaveStatus('');
  };

  const handleAction = async (actionId: string) => {
    const agentId = scope === 'agent' ? selectedAgentId : null;
    try {
      const result = await window.pinsrAI.skills.invokeAction(actionId, skill.name, agentId);
      setActionResults((prev) => ({ ...prev, [actionId]: result }));
    } catch (err) {
      setActionResults((prev) => ({
        ...prev,
        [actionId]: { success: false, message: String(err) },
      }));
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveStatus('');
    try {
      const agentId = scope === 'agent' ? selectedAgentId : null;
      const result = await window.pinsrAI.skills.saveUiConfig(
        skill.name,
        scope,
        agentId,
        localValues,
      );
      if (result.success) {
        setSaveStatus('Saved ✓');
        await loadConfig();
        setTimeout(() => setSaveStatus(''), 3000);
      } else {
        setValidationErrors(result.validationErrors as Record<string, string>);
      }
    } catch (err) {
      setSaveStatus(`Error: ${err}`);
    } finally {
      setSaving(false);
    }
  };

  const canUseAgentScope = !!selectedAgentId;
  const isAgentScopeDisabled = scope === 'agent' && !canUseAgentScope;

  const getSource = (key: string): ConfigSource | undefined =>
    resolved?.sources[key];

  // Get the action result for a given actionId field
  const getActionResult = (actionId: string) => actionResults[actionId] ?? null;

  return (
    <div style={st.overlay} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={st.panel}>
        {/* Header */}
        <div style={st.header}>
          <div>
            <div style={st.title}>{skill.name} — Configuration</div>
            <div style={st.subtitle}>v{skill.version}</div>
          </div>
          <button style={st.closeBtn} onClick={onClose}>✕</button>
        </div>

        {/* Scope Tabs */}
        <div style={st.tabs}>
          <button
            style={{ ...st.tab, ...(scope === 'global' ? st.tabActive : {}) }}
            onClick={() => handleScopeChange('global')}
          >
            Global
          </button>
          {canUseAgentScope && (
            <button
              style={{ ...st.tab, ...(scope === 'agent' ? st.tabActive : {}) }}
              onClick={() => handleScopeChange('agent')}
            >
              Agent Override
            </button>
          )}
        </div>

        {/* Body */}
        <div style={st.body}>
          {!schema || schema.fields.length === 0 ? (
            <div style={st.noSchema}>
              This skill has no configurable UI fields.
            </div>
          ) : loading ? (
            <div style={st.noSchema}>Loading…</div>
          ) : (
            <>
              {scope === 'agent' && (
                <div style={st.inheritedNote}>
                  Agent-scope values override global values. Fields marked{' '}
                  <span style={{ ...st.sourceBadge, ...sourceColors.global }}>global</span>{' '}
                  are inherited; fields marked{' '}
                  <span style={{ ...st.sourceBadge, ...sourceColors.agent }}>agent override</span>{' '}
                  are set for this agent specifically.
                </div>
              )}
              {schema.fields.map((field) => (
                <FieldRenderer
                  key={field.key}
                  field={field}
                  value={localValues[field.key]}
                  source={getSource(field.key)}
                  error={validationErrors[field.key]}
                  onChange={handleChange}
                  onAction={handleAction}
                  actionResult={field.type === 'action' ? getActionResult((field as any).actionId) : null}
                  disabled={isAgentScopeDisabled || saving}
                  selectedAgentId={selectedAgentId}
                />
              ))}
            </>
          )}
        </div>

        {/* Footer */}
        {schema && schema.fields.some((f) => f.type !== 'link' && f.type !== 'action') && (
          <div style={st.footer}>
            {saveStatus && <span style={st.saveStatus}>{saveStatus}</span>}
            <button style={st.cancelBtn} onClick={onClose}>Cancel</button>
            <button
              style={{ ...st.saveBtn, opacity: (saving || isAgentScopeDisabled) ? 0.5 : 1 }}
              disabled={saving || isAgentScopeDisabled}
              onClick={handleSave}
            >
              {saving ? 'Saving…' : `Save (${scope})`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
