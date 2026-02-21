/**
 * AgentList.tsx — Sidebar list of agents with create/delete controls.
 */

import React, { useState } from 'react';
import type { AgentInfo } from '../types';

interface Props {
  agents: AgentInfo[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreate: (name: string) => void;
  onDelete: (id: string) => void;
}

const styles = {
  container: {
    flex: 1,
    overflowY: 'auto',
    padding: '8px',
  } as React.CSSProperties,
  createRow: {
    display: 'flex',
    gap: '4px',
    padding: '8px',
    marginBottom: '8px',
  } as React.CSSProperties,
  input: {
    flex: 1,
    padding: '8px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '6px',
    color: '#e0e0e0',
    fontSize: '13px',
    outline: 'none',
  } as React.CSSProperties,
  createBtn: {
    padding: '8px 12px',
    background: '#7c5cff',
    border: 'none',
    borderRadius: '6px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '13px',
    fontWeight: 600,
  } as React.CSSProperties,
  agentItem: {
    padding: '10px 12px',
    borderRadius: '8px',
    cursor: 'pointer',
    marginBottom: '4px',
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    transition: 'background 0.15s',
  } as React.CSSProperties,
  agentItemSelected: {
    background: '#2a2a4a',
  } as React.CSSProperties,
  agentName: {
    fontSize: '14px',
    fontWeight: 500,
  } as React.CSSProperties,
  agentStatus: {
    fontSize: '11px',
    padding: '2px 6px',
    borderRadius: '4px',
  } as React.CSSProperties,
  deleteBtn: {
    background: 'none',
    border: 'none',
    color: '#ff5555',
    cursor: 'pointer',
    fontSize: '14px',
    padding: '2px 6px',
    borderRadius: '4px',
    opacity: 0.6,
  } as React.CSSProperties,
  agentInfo: {
    flex: 1,
  } as React.CSSProperties,
  agentDesc: {
    fontSize: '11px',
    color: '#888',
    marginTop: '2px',
  } as React.CSSProperties,
};

const statusColors: Record<string, string> = {
  running: '#44cc44',
  stopped: '#888',
  starting: '#ffaa00',
  error: '#ff5555',
};

export function AgentList({ agents, selectedId, onSelect, onCreate, onDelete }: Props): React.JSX.Element {
  const [newName, setNewName] = useState('');

  const handleCreate = () => {
    const trimmed = newName.trim();
    if (trimmed) {
      onCreate(trimmed);
      setNewName('');
    }
  };

  return (
    <div style={styles.container}>
      <div style={styles.createRow}>
        <input
          style={styles.input}
          placeholder="New agent name..."
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
        />
        <button style={styles.createBtn} onClick={handleCreate}>
          +
        </button>
      </div>

      {agents.length === 0 && (
        <div style={{ padding: '12px', color: '#666', fontSize: '13px', textAlign: 'center' }}>
          No agents yet. Create one above.
        </div>
      )}

      {agents.map((agent) => (
        <div
          key={agent.id}
          style={{
            ...styles.agentItem,
            ...(selectedId === agent.id ? styles.agentItemSelected : {}),
          }}
          onClick={() => onSelect(agent.id)}
        >
          <div style={styles.agentInfo}>
            <div style={styles.agentName}>{agent.name}</div>
            {agent.description && <div style={styles.agentDesc}>{agent.description}</div>}
          </div>
          <span
            style={{
              ...styles.agentStatus,
              color: statusColors[agent.status] || '#888',
            }}
          >
            {agent.status}
          </span>
          <button
            style={styles.deleteBtn}
            onClick={(e) => {
              e.stopPropagation();
              if (confirm(`Delete agent "${agent.name}"?`)) {
                onDelete(agent.id);
              }
            }}
            title="Delete agent"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
