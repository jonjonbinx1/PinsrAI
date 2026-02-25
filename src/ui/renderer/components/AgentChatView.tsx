/**
 * AgentChatView.tsx — Chat interface for interacting with an agent.
 */

import React, { useState, useEffect, useRef } from 'react';
import type { ConversationMessage } from '../types';

interface Props {
  agentId: string;
  onAgentsChanged: () => void;
  onOpenAgentSettings: () => void;
}

const styles = {
  container: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
  } as React.CSSProperties,
  header: {
    padding: '12px 20px',
    borderBottom: '1px solid #2a2a4a',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    background: '#16162a',
  } as React.CSSProperties,
  headerTitle: {
    fontSize: '16px',
    fontWeight: 600,
  } as React.CSSProperties,
  headerBtns: {
    display: 'flex',
    gap: '8px',
  } as React.CSSProperties,
  btn: {
    padding: '6px 14px',
    borderRadius: '6px',
    border: 'none',
    cursor: 'pointer',
    fontSize: '12px',
    fontWeight: 600,
  } as React.CSSProperties,
  settingsBtn: {
    padding: '6px 10px',
    borderRadius: '6px',
    border: 'none',
    cursor: 'pointer',
    fontSize: '16px',
    background: '#2a2a4a',
    color: '#aaa',
    lineHeight: 1,
  } as React.CSSProperties,
  startBtn: {
    background: '#44cc44',
    color: '#000',
  } as React.CSSProperties,
  stopBtn: {
    background: '#ff5555',
    color: '#fff',
  } as React.CSSProperties,
  messages: {
    flex: 1,
    overflowY: 'auto',
    padding: '16px 20px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
  } as React.CSSProperties,
  messageBubble: {
    maxWidth: '75%',
    padding: '10px 14px',
    borderRadius: '12px',
    fontSize: '14px',
    lineHeight: '1.5',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  } as React.CSSProperties,
  userMsg: {
    alignSelf: 'flex-end',
    background: '#7c5cff',
    color: '#fff',
  } as React.CSSProperties,
  assistantMsg: {
    alignSelf: 'flex-start',
    background: '#2a2a4a',
    color: '#e0e0e0',
  } as React.CSSProperties,
  systemMsg: {
    alignSelf: 'center',
    background: '#1a1a3a',
    color: '#888',
    fontSize: '12px',
    maxWidth: '90%',
  } as React.CSSProperties,
  skillMsg: {
    alignSelf: 'flex-start',
    background: '#2a3a2a',
    color: '#88cc88',
    fontFamily: 'monospace',
    fontSize: '12px',
  } as React.CSSProperties,
  inputRow: {
    padding: '12px 20px',
    borderTop: '1px solid #2a2a4a',
    display: 'flex',
    gap: '8px',
    background: '#16162a',
  } as React.CSSProperties,
  textInput: {
    flex: 1,
    padding: '10px 14px',
    background: '#2a2a4a',
    border: '1px solid #3a3a5a',
    borderRadius: '8px',
    color: '#e0e0e0',
    fontSize: '14px',
    outline: 'none',
    resize: 'none',
  } as React.CSSProperties,
  sendBtn: {
    padding: '10px 20px',
    background: '#7c5cff',
    border: 'none',
    borderRadius: '8px',
    color: '#fff',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: 600,
  } as React.CSSProperties,
  loading: {
    alignSelf: 'flex-start',
    color: '#888',
    fontSize: '13px',
    padding: '8px',
  } as React.CSSProperties,
  planPanel: {
    padding: '8px 20px',
    background: '#222',
    color: '#eee',
    fontSize: '13px',
    maxHeight: '150px',
    overflowY: 'auto',
    borderBottom: '1px solid #2a2a4a',
  } as React.CSSProperties,
  planStep: {
    marginBottom: '4px',
  } as React.CSSProperties,
};

export function AgentChatView({ agentId, onAgentsChanged, onOpenAgentSettings }: Props): React.JSX.Element {
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [input, setInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [agentName, setAgentName] = useState('Agent');
  const [showToolLimitModal, setShowToolLimitModal] = useState(false);
  const [toolLimitInfo, setToolLimitInfo] = useState<{ skillName?: string; reason?: string } | null>(null);
  // plan panel state
  const [plan, setPlan] = useState<any | null>(null);
  const [showPlan, setShowPlan] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Clear previous agent messages immediately when switching agents
    setMessages([]);
    setIsSending(false);
    setAgentName('Agent');
    loadAgentState();

    // Subscribe to the per-agent channel to avoid any cross-agent delivery.
    try {
      if ((window as any).pinsrAI && typeof (window as any).pinsrAI.onAgentMessageForAgent === 'function') {
        const cleanupMsg = (window as any).pinsrAI.onAgentMessageForAgent(agentId, (message: any) => {
          try {
            setMessages((prev) => [
              ...prev,
              {
                id: Date.now().toString(),
                role: message.role,
                content: message.content,
                timestamp: new Date().toISOString(),
              },
            ]);
          } catch (e) {
            console.error('Failed to append agent message', e);
          }
        });
        // plan updates
        const cleanupPlan = (window as any).pinsrAI.onAgentPlanForAgent
          ? (window as any).pinsrAI.onAgentPlanForAgent(agentId, (p: any) => {
              setPlan(p);
            })
          : () => {};

        const cleanupTool = (window as any).pinsrAI.onAgentToolLimitForAgent
          ? (window as any).pinsrAI.onAgentToolLimitForAgent(agentId, (data: any) => {
              try {
                setToolLimitInfo({ skillName: data?.skillName, reason: data?.reason });
                setShowToolLimitModal(true);
              } catch (e) {
                console.error('Failed handling tool-limit event', e);
              }
            })
          : () => {};

        return () => {
          try { cleanupMsg(); } catch (e) { /* ignore */ }
          try { cleanupPlan(); } catch (e) { /* ignore */ }
          try { cleanupTool(); } catch (e) { /* ignore */ }
        };
      } else {
        console.warn('pinsrAI IPC bridge not available in renderer');
        return () => {};
      }
    } catch (e) {
      console.error('Failed to subscribe to agent messages', e);
      return () => {};
    }
  }, [agentId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const loadAgentState = async () => {
    try {
      const config = await window.pinsrAI.agents.getConfig(agentId);
      setAgentName(config.name || 'Agent');

      const agents = await window.pinsrAI.agents.list();
      const agent = agents.find((a: any) => a.id === agentId);
      setIsRunning(agent?.status === 'running');

      if (agent?.status === 'running') {
        const history = await window.pinsrAI.agents.getHistory(agentId);
        setMessages(history);
      }
    } catch (err) {
      console.error('Failed to load agent state:', err);
    }
  };

  const handleStart = async () => {
    try {
      await window.pinsrAI.agents.start(agentId);
      setIsRunning(true);
      onAgentsChanged();
    } catch (err) {
      console.error('Failed to start agent:', err);
    }
  };

  const handleStop = async () => {
    try {
      await window.pinsrAI.agents.stop(agentId);
      setIsRunning(false);
      setMessages([]);
      onAgentsChanged();
    } catch (err) {
      console.error('Failed to stop agent:', err);
    }
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || isSending || !isRunning) return;

    const userMsg: ConversationMessage = {
      id: Date.now().toString(),
      role: 'user',
      content: trimmed,
      timestamp: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInput('');
    setIsSending(true);

    try {
      const { response } = await window.pinsrAI.agents.sendMessage(agentId, trimmed);
      setMessages((prev) => [
        ...prev,
        {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: response,
          timestamp: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      // When the request was aborted (cancel/stop), suppress the error — the
      // cancel handler already appended a "Request cancelled" message.
      const isAbort = err instanceof Error && /aborted/i.test(err.message);
      if (!isAbort) {
        setMessages((prev) => [
          ...prev,
          {
            id: (Date.now() + 1).toString(),
            role: 'assistant',
            content: `Error: ${err}`,
            timestamp: new Date().toISOString(),
          },
        ]);
      }
    } finally {
      setIsSending(false);
    }
  };

  const handleCancel = async () => {
    try {
      await window.pinsrAI.agents.cancelMessage(agentId);
      setIsSending(false);
      setMessages((prev) => [
        ...prev,
        {
          id: (Date.now() + 2).toString(),
          role: 'assistant',
          content: 'Request cancelled by user.',
          timestamp: new Date().toISOString(),
        },
      ]);
    } catch (err) {
      console.error('Failed to cancel request', err);
    }
  };

  const getMsgStyle = (role: string) => {
    switch (role) {
      case 'user': return { ...styles.messageBubble, ...styles.userMsg };
      case 'assistant': return { ...styles.messageBubble, ...styles.assistantMsg };
      case 'system': return { ...styles.messageBubble, ...styles.systemMsg };
      case 'skill': return { ...styles.messageBubble, ...styles.skillMsg };
      default: return styles.messageBubble;
    }
  };

  return (
    <div style={styles.container}>
      <div style={styles.header}>
        <span style={styles.headerTitle}>{agentName}</span>
        <div style={styles.headerBtns}>
            <button
              style={styles.settingsBtn}
              onClick={onOpenAgentSettings}
              title="Agent Settings"
            >
              ⚙
            </button>
            <button
              style={{ ...styles.btn, fontSize: '12px' }}
              onClick={() => setShowPlan((v) => !v)}
            >
              {showPlan ? 'Hide plan' : 'Show plan'}
            </button>
          {isRunning ? (
            <button style={{ ...styles.btn, ...styles.stopBtn }} onClick={handleStop}>
              Stop
            </button>
          ) : (
            <button style={{ ...styles.btn, ...styles.startBtn }} onClick={handleStart}>
              Start
            </button>
          )}
        </div>
      </div>
      {showPlan && plan && (
        <div style={styles.planPanel}>
          <strong>Plan:</strong>
          {plan.steps && plan.steps.length > 0 ? (
            plan.steps.map((s: any, idx: number) => (
              <div key={s.id || idx} style={styles.planStep}>
                {idx + 1}. {s.description}
              </div>
            ))
          ) : (
            <div style={styles.planStep}>(no steps)</div>
          )}
        </div>
      )}

      <div style={styles.messages}>
        {messages
          .filter((m) => m.role !== 'system')
          .map((msg) => (
            <div key={msg.id} style={getMsgStyle(msg.role)}>
              {msg.content}
            </div>
          ))}
        {isSending && <div style={styles.loading}>Thinking...</div>}
        <div ref={messagesEndRef} />
      </div>

      <div style={styles.inputRow}>
        <textarea
          style={styles.textInput}
          rows={1}
          placeholder={isRunning ? 'Type a message...' : 'Start the agent first'}
          value={input}
          disabled={!isRunning || showToolLimitModal}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSend();
            }
          }}
        />
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            style={{ ...styles.sendBtn, opacity: isRunning && input.trim() ? 1 : 0.5 }}
            onClick={handleSend}
            disabled={!isRunning || !input.trim()}
          >
            Send
          </button>
          {isSending && (
            <button
              style={{ ...styles.sendBtn, background: '#cc4444' }}
              onClick={handleCancel}
            >
              Cancel
            </button>
          )}
        </div>
      </div>

      {showToolLimitModal && toolLimitInfo && (
        <div style={{ position: 'fixed', left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#12121e', padding: 20, borderRadius: 8, width: 520, maxWidth: '90%' }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: '#fff', marginBottom: 8 }}>Agent paused — tool-call limit reached</div>
            <div style={{ color: '#ccc', marginBottom: 12 }}>{toolLimitInfo.reason || 'This agent has reached its configured tool-call limit.'}</div>
            <div style={{ color: '#aaa', marginBottom: 16 }}>Skill: {toolLimitInfo.skillName || 'unknown'}</div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button style={{ ...styles.sendBtn, background: '#cc4444' }} onClick={async () => {
                try {
                  await (window as any).pinsrAI.agents.respondToolcall(agentId, false);
                } catch (e) { console.error(e); }
                setShowToolLimitModal(false);
                setToolLimitInfo(null);
              }}>Decline</button>
              <button style={{ ...styles.sendBtn }} onClick={async () => {
                try {
                  // reset agent's tool-call counter before approving
                  await (window as any).pinsrAI.toolcalls.resetAgent(agentId);
                } catch (e) { console.error('Failed to reset agent toolcalls', e); }
                try {
                  await (window as any).pinsrAI.agents.respondToolcall(agentId, true);
                } catch (e) { console.error(e); }
                setShowToolLimitModal(false);
                setToolLimitInfo(null);
              }}>Approve and Continue</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
