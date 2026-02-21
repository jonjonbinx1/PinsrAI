/**
 * AgentChatView.tsx — Chat interface for interacting with an agent.
 */

import React, { useState, useEffect, useRef } from 'react';
import type { ConversationMessage } from '../types';

interface Props {
  agentId: string;
  onAgentsChanged: () => void;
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
};

export function AgentChatView({ agentId, onAgentsChanged }: Props): React.JSX.Element {
  const [messages, setMessages] = useState<ConversationMessage[]>([]);
  const [input, setInput] = useState('');
  const [isRunning, setIsRunning] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [agentName, setAgentName] = useState('Agent');
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    loadAgentState();
    const cleanup = window.pinsrAI.onAgentMessage(({ agentId: id, message }) => {
      if (id === agentId) {
        setMessages((prev) => [
          ...prev,
          {
            id: Date.now().toString(),
            role: message.role,
            content: message.content,
            timestamp: new Date().toISOString(),
          },
        ]);
      }
    });
    return cleanup;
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
      setMessages((prev) => [
        ...prev,
        {
          id: (Date.now() + 1).toString(),
          role: 'assistant',
          content: `Error: ${err}`,
          timestamp: new Date().toISOString(),
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const handleCancel = async () => {
    try {
      await window.pinsrAI.agents.cancelMessage(agentId);
      // Mark sending as finished and show a cancellation message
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
          disabled={!isRunning}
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
    </div>
  );
}
