/**
 * App.tsx — Main application shell with sidebar navigation.
 */

import React, { useState, useEffect } from 'react';
import { AgentList } from './AgentList';
import { AgentChatView } from './AgentChatView';
import { AgentSettingsView } from './AgentSettingsView';
import { SettingsPanel } from './SettingsPanel';
import { SkillManagementView } from './SkillManagementView';
import { MarketplaceView } from './MarketplaceView';
import type { AgentInfo } from '../types';

type View = 'chat' | 'settings' | 'skills' | 'marketplace' | 'agent-settings';

const styles = {
  container: {
    display: 'flex',
    height: '100vh',
    background: '#1a1a2e',
  } as React.CSSProperties,
  sidebar: {
    width: '280px',
    borderRight: '1px solid #2a2a4a',
    display: 'flex',
    flexDirection: 'column',
    background: '#16162a',
  } as React.CSSProperties,
  sidebarHeader: {
    padding: '16px',
    borderBottom: '1px solid #2a2a4a',
    fontSize: '18px',
    fontWeight: 700,
    color: '#7c5cff',
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  } as React.CSSProperties,
  navButtons: {
    display: 'flex',
    gap: '4px',
    padding: '8px 12px',
    borderBottom: '1px solid #2a2a4a',
  } as React.CSSProperties,
  navBtn: {
    flex: 1,
    padding: '8px',
    background: '#2a2a4a',
    color: '#aaa',
    border: 'none',
    borderRadius: '6px',
    cursor: 'pointer',
    fontSize: '12px',
    fontWeight: 600,
  } as React.CSSProperties,
  navBtnActive: {
    background: '#7c5cff',
    color: '#fff',
  } as React.CSSProperties,
  main: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  } as React.CSSProperties,
  empty: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: '#666',
    fontSize: '16px',
  } as React.CSSProperties,
};

export function App(): React.JSX.Element {
  const [view, setView] = useState<View>('chat');
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);

  const loadAgents = async () => {
    try {
      const list = await window.pinsrAI.agents.list();
      setAgents(list);
    } catch (err) {
      console.error('Failed to load agents:', err);
    }
  };

  useEffect(() => {
    loadAgents();
  }, []);

  const handleAgentSelect = (agentId: string) => {
    setSelectedAgentId(agentId);
    setView('chat');
  };

  const handleCreateAgent = async (name: string) => {
    const id = await window.pinsrAI.agents.create(name, '');
    await loadAgents();
    setSelectedAgentId(id);
    setView('chat');
  };

  const handleDeleteAgent = async (agentId: string) => {
    await window.pinsrAI.agents.delete(agentId);
    if (selectedAgentId === agentId) setSelectedAgentId(null);
    await loadAgents();
  };

  const openAgentSettings = () => {
    if (selectedAgentId) setView('agent-settings');
  };

  const renderMain = () => {
    switch (view) {
      case 'chat':
        if (!selectedAgentId) {
          return <div style={styles.empty}>Select an agent to start chatting</div>;
        }
        return (
          <AgentChatView
            agentId={selectedAgentId}
            onAgentsChanged={loadAgents}
            onOpenAgentSettings={openAgentSettings}
          />
        );
      case 'settings':
        return (
          <SettingsPanel
            selectedAgentId={selectedAgentId}
            onOpenAgentSettings={selectedAgentId ? openAgentSettings : undefined}
          />
        );
      case 'skills':
        return <SkillManagementView selectedAgentId={selectedAgentId} />;      case 'marketplace':
        return <MarketplaceView />;
      case 'agent-settings':
        if (!selectedAgentId) {
          setView('settings');
          return null;
        }
        return (
          <AgentSettingsView
            agentId={selectedAgentId}
            onBack={() => setView('chat')}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div style={styles.container}>
      <div style={styles.sidebar}>
        <div style={styles.sidebarHeader}>
          <span>⚡</span> PinsrAI
        </div>
        <div style={styles.navButtons}>
          {(['chat', 'skills', 'marketplace', 'settings'] as View[]).map((v) => (
            <button
              key={v}
              style={{ ...styles.navBtn, ...(view === v ? styles.navBtnActive : {}) }}
              onClick={() => setView(v)}
            >
              {v.charAt(0).toUpperCase() + v.slice(1)}
            </button>
          ))}
        </div>
        <AgentList
          agents={agents}
          selectedId={selectedAgentId}
          onSelect={handleAgentSelect}
          onCreate={handleCreateAgent}
          onDelete={handleDeleteAgent}
        />
      </div>
      <div style={styles.main}>{renderMain()}</div>
    </div>
  );
}
