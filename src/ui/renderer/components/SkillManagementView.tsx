/**
 * SkillManagementView.tsx — View for managing skills, verification, and quarantine.
 */

import React, { useState, useEffect } from 'react';
import type { SkillInfo } from '../types';
import { SkillConfigPanel } from './SkillConfigPanel';

interface Props {
  selectedAgentId: string | null;
}

const styles = {
  container: {
    flex: 1,
    overflowY: 'auto',
    padding: '20px',
  } as React.CSSProperties,
  header: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '20px',
  } as React.CSSProperties,
  title: {
    fontSize: '20px',
    fontWeight: 600,
    color: '#7c5cff',
  } as React.CSSProperties,
  actionBtns: {
    display: 'flex',
    gap: '8px',
  } as React.CSSProperties,
  btn: {
    padding: '8px 16px',
    borderRadius: '6px',
    border: 'none',
    cursor: 'pointer',
    fontSize: '12px',
    fontWeight: 600,
    background: '#2a2a4a',
    color: '#ccc',
  } as React.CSSProperties,
  primaryBtn: {
    background: '#7c5cff',
    color: '#fff',
  } as React.CSSProperties,
  skillCard: {
    border: '1px solid #2a2a4a',
    borderRadius: '8px',
    padding: '16px',
    marginBottom: '12px',
    background: '#1e1e38',
  } as React.CSSProperties,
  skillHeader: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: '8px',
  } as React.CSSProperties,
  skillName: {
    fontSize: '16px',
    fontWeight: 600,
    color: '#e0e0e0',
  } as React.CSSProperties,
  skillVersion: {
    fontSize: '12px',
    color: '#888',
    marginLeft: '8px',
  } as React.CSSProperties,
  skillDesc: {
    fontSize: '13px',
    color: '#aaa',
    marginBottom: '8px',
  } as React.CSSProperties,
  skillMeta: {
    display: 'flex',
    gap: '8px',
    flexWrap: 'wrap',
    marginBottom: '8px',
  } as React.CSSProperties,
  tag: {
    padding: '2px 8px',
    background: '#2a2a4a',
    borderRadius: '4px',
    fontSize: '11px',
    color: '#aaa',
  } as React.CSSProperties,
  statusBadge: {
    padding: '4px 10px',
    borderRadius: '4px',
    fontSize: '11px',
    fontWeight: 600,
  } as React.CSSProperties,
  verificationRow: {
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    marginTop: '8px',
    paddingTop: '8px',
    borderTop: '1px solid #2a2a4a',
    fontSize: '12px',
  } as React.CSSProperties,
  decisionBtn: {
    padding: '4px 10px',
    borderRadius: '4px',
    border: 'none',
    cursor: 'pointer',
    fontSize: '11px',
    fontWeight: 600,
  } as React.CSSProperties,
  errors: {
    color: '#ff5555',
    fontSize: '12px',
    marginTop: '4px',
  } as React.CSSProperties,
  empty: {
    color: '#666',
    fontSize: '14px',
    textAlign: 'center',
    padding: '40px',
  } as React.CSSProperties,
};

const statusColors: Record<string, { bg: string; color: string }> = {
  verified: { bg: '#1a3a1a', color: '#44cc44' },
  unverified: { bg: '#3a3a1a', color: '#ffaa00' },
  trusted: { bg: '#1a2a3a', color: '#44aaff' },
  quarantined: { bg: '#3a1a1a', color: '#ff5555' },
};

export function SkillManagementView({ selectedAgentId }: Props): React.JSX.Element {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [verificationStatus, setVerificationStatus] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(false);
  const [configuringSkill, setConfiguringSkill] = useState<SkillInfo | null>(null);

  useEffect(() => {
    loadSkills();
  }, [selectedAgentId]);

  const loadSkills = async () => {
    try {
      const list = await window.pinsrAI.skills.list();
      setSkills(list);

      if (selectedAgentId) {
        const status = await window.pinsrAI.skills.getVerificationStatus(selectedAgentId);
        setVerificationStatus(status);
      }
    } catch (err) {
      console.error('Failed to load skills:', err);
    }
  };

  const handleSync = async () => {
    setLoading(true);
    try {
      await window.pinsrAI.skills.sync();
      await loadSkills();
    } catch (err) {
      console.error('Sync failed:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async () => {
    setLoading(true);
    try {
      const results = await window.pinsrAI.skills.verify();
      setVerificationStatus(results);
    } catch (err) {
      console.error('Verification failed:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleUpdate = async () => {
    setLoading(true);
    try {
      const result = await window.pinsrAI.skills.update();
      if (result.updated.length > 0) {
        await loadSkills();
      }
    } catch (err) {
      console.error('Update failed:', err);
    } finally {
      setLoading(false);
    }
  };

  const handleReload = async () => {
    await window.pinsrAI.skills.reload();
    await loadSkills();
  };

  const handleDecision = async (skillName: string, decision: string) => {
    if (!selectedAgentId) return;
    await window.pinsrAI.skills.setDecision(selectedAgentId, skillName, decision);
    await loadSkills();
  };

  const getVerificationInfo = (skill: any) => {
    // prefer relative path if available, fallback to name
    const key = skill.path || skill.name;
    return verificationStatus[key];
  };

  return (
    <div style={styles.container}>
      {configuringSkill && (
        <SkillConfigPanel
          skill={configuringSkill}
          selectedAgentId={selectedAgentId}
          onClose={() => setConfiguringSkill(null)}
        />
      )}
      <div style={styles.header}>
        <div style={styles.title}>Skills</div>
        <div style={styles.actionBtns}>
          <button style={styles.btn} onClick={handleReload} disabled={loading}>
            Reload
          </button>
          <button style={styles.btn} onClick={handleSync} disabled={loading}>
            {loading ? 'Syncing...' : 'Sync Remote'}
          </button>
          <button style={styles.btn} onClick={handleVerify} disabled={loading}>
            Verify All
          </button>
          <button style={{ ...styles.btn, ...styles.primaryBtn }} onClick={handleUpdate} disabled={loading}>
            Update All
          </button>
        </div>
      </div>

      {skills.length === 0 ? (
        <div style={styles.empty as React.CSSProperties}>
          No skills found. Place skill folders in the /skills/ directory.
        </div>
      ) : (
        skills.map((skill) => {
          const displayId = skill.contributor && skill.contributor.trim() !== '' ? `${skill.contributor}/${skill.name}` : skill.name;
          const vInfo = getVerificationInfo(displayId);
          const vStatus = vInfo?.status || 'unverified';
          const colors = statusColors[vStatus] || statusColors.unverified;

          return (
            <div key={displayId} style={styles.skillCard}>
              <div style={styles.skillHeader}>
                <div>
                  <span style={styles.skillName}>{skill.name}</span>
                  {skill.contributor && (
                    <span style={{ ...styles.tag, marginLeft: '8px', background: '#2a2a4a', color: '#ccc' }}>
                      {skill.contributor}
                    </span>
                  )}
                  {skill.path && skill.path !== displayId && (
                    <span style={{ ...styles.tag, marginLeft: '8px', background: '#2a2a4a', color: '#ccc' }}>
                      {skill.path}
                    </span>
                  )}
                  <span style={styles.skillVersion}>v{skill.version}</span>
                  <span
                    style={{
                      ...styles.tag,
                      marginLeft: '8px',
                      background: skill.requiresCode ? '#2a3a2a' : '#2a2a3a',
                      color: skill.requiresCode ? '#88cc88' : '#8888cc',
                    }}
                  >
                    {skill.requiresCode ? 'executable' : 'prompt-only'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  {skill.uiSchema && (
                    <button
                      style={{
                        ...styles.btn,
                        background: '#2a2a4a',
                        color: '#7c5cff',
                        border: '1px solid #3a3a5a',
                        fontSize: '11px',
                        padding: '4px 10px',
                      }}
                      onClick={() => setConfiguringSkill(skill)}
                    >
                      ⚙ Configure
                    </button>
                  )}
                  <span
                    style={{
                      ...styles.statusBadge,
                      background: skill.valid ? '#1a3a1a' : '#3a1a1a',
                      color: skill.valid ? '#44cc44' : '#ff5555',
                    }}
                  >
                    {skill.valid ? 'Valid' : 'Invalid'}
                  </span>
                </div>
              </div>

              <div style={styles.skillDesc}>{skill.description}</div>

              {skill.tags.length > 0 && (
                <div style={styles.skillMeta}>
                  {skill.tags.map((tag) => (
                    <span key={tag} style={styles.tag}>{tag}</span>
                  ))}
                </div>
              )}

              {!skill.valid && (
                <div style={styles.errors}>
                  {skill.errors.map((err, i) => (
                    <div key={i}>• {err}</div>
                  ))}
                </div>
              )}

              {selectedAgentId && (
                <div style={styles.verificationRow}>
                  <span style={{ color: '#888' }}>Verification:</span>
                  <span
                    style={{
                      ...styles.statusBadge,
                      background: colors.bg,
                      color: colors.color,
                    }}
                  >
                    {vStatus}
                  </span>
                  {vStatus === 'unverified' && (
                    <>
                      <button
                        style={{ ...styles.decisionBtn, background: '#2a3a2a', color: '#44cc44' }}
                        onClick={() => handleDecision(skill.name, 'always-allow')}
                      >
                        Trust
                      </button>
                      <button
                        style={{ ...styles.decisionBtn, background: '#3a2a1a', color: '#ffaa00' }}
                        onClick={() => handleDecision(skill.name, 'allow-once')}
                      >
                        Allow Once
                      </button>
                      <button
                        style={{ ...styles.decisionBtn, background: '#3a1a1a', color: '#ff5555' }}
                        onClick={() => handleDecision(skill.name, 'quarantine')}
                      >
                        Quarantine
                      </button>
                    </>
                  )}
                  {vStatus === 'quarantined' && (
                    <button
                      style={{ ...styles.decisionBtn, background: '#2a3a2a', color: '#44cc44' }}
                      onClick={() => handleDecision(skill.name, 'always-allow')}
                    >
                      Un-quarantine
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
