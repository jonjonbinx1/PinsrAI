import React, { useState, useEffect, useMemo } from 'react';
import type { MarketplaceSkill } from '../types';

interface Props {}

const styles = {
  container: {
    display: 'flex',
    height: '100%',
    color: '#ddd',
  } as React.CSSProperties,
  sidebar: {
    width: '300px',
    borderRight: '1px solid #2a2a4a',
    display: 'flex',
    flexDirection: 'column',
    background: '#16162a',
    padding: '10px',
  } as React.CSSProperties,
  searchBar: {
    padding: '6px 8px',
    borderRadius: '4px',
    border: '1px solid #2a2a4a',
    marginBottom: '8px',
    background: '#1e1e38',
    color: '#fff',
  } as React.CSSProperties,
  button: {
    padding: '6px 12px',
    borderRadius: '4px',
    border: 'none',
    background: '#2a2a4a',
    color: '#ccc',
    cursor: 'pointer',
    fontSize: '12px',
    marginRight: '6px',
  } as React.CSSProperties,
  list: {
    flex: 1,
    overflowY: 'auto',
  } as React.CSSProperties,
  listItem: {
    padding: '6px 8px',
    borderRadius: '4px',
    cursor: 'pointer',
  } as React.CSSProperties,
  listItemActive: {
    background: '#7c5cff',
    color: '#fff',
  } as React.CSSProperties,
  explorerHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: '4px',
  } as React.CSSProperties,
  explorerEntry: {
    padding: '4px 0',
  } as React.CSSProperties,
  detail: {
    flex: 1,
    padding: '16px',
    overflowY: 'auto',
  } as React.CSSProperties,
  metaRow: {
    marginBottom: '6px',
  } as React.CSSProperties,
  installBtn: {
    padding: '8px 16px',
    borderRadius: '6px',
    border: 'none',
    cursor: 'pointer',
    fontSize: '14px',
    fontWeight: 600,
    background: '#7c5cff',
    color: '#fff',
  } as React.CSSProperties,
  tag: {
    display: 'inline-block',
    padding: '2px 6px',
    background: '#2a2a4a',
    borderRadius: '4px',
    fontSize: '11px',
    color: '#aaa',
    marginRight: '4px',
    marginBottom: '4px',
  } as React.CSSProperties,
};

// basic fuzzy match: all characters of query appear in order in text
function fuzzyMatch(text: string, query: string): boolean {
  let qi = 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) qi++;
  }
  return qi === q.length;
}

export function MarketplaceView({}: Props): React.JSX.Element {
  const [skills, setSkills] = useState<MarketplaceSkill[]>([]);
  const [filtered, setFiltered] = useState<MarketplaceSkill[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<MarketplaceSkill | null>(null);
  const [showExplorer, setShowExplorer] = useState(true);
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [message, setMessage] = useState('');

  const load = async () => {
    setLoading(true);
    try {
      const list: MarketplaceSkill[] = await window.pinsrAI.marketplace.list();
      setSkills(list);
      setFiltered(list);
    } catch (err) {
      console.error('Failed to load marketplace:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value;
    setQuery(q);
    if (!q) {
      setFiltered(skills);
      return;
    }
    const newList = skills.filter((s) => {
      // check metadata fields, contributor, folder
      if (fuzzyMatch(s.contributor, q)) return true;
      if (fuzzyMatch(s.folderName, q)) return true;
      for (const [k, v] of Object.entries(s.metadata)) {
        if (typeof v === 'string' && fuzzyMatch(v, q)) return true;
        if (Array.isArray(v) && v.some((item) => fuzzyMatch(String(item), q))) return true;
      }
      return false;
    });
    setFiltered(newList);
  };

  const groupedByContributor = useMemo(() => {
    const map: Record<string, MarketplaceSkill[]> = {};
    filtered.forEach((s) => {
      if (!map[s.contributor]) map[s.contributor] = [];
      map[s.contributor].push(s);
    });
    return map;
  }, [filtered]);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggleContributor = (c: string) => {
    setExpanded((prev) => ({ ...prev, [c]: !prev[c] }));
  };

  const handleSelect = (skill: MarketplaceSkill) => {
    setSelected(skill);
    setMessage('');
  };

  const handleInstall = async () => {
    if (!selected) return;
    setInstalling(true);
    setMessage('');
    try {
      const res = await window.pinsrAI.marketplace.install(selected.relativePath);
      if (res.success) {
        setMessage('Installed successfully');
        // reload local skills so user can immediately use the new skill
        await window.pinsrAI.skills.reload();
      } else {
        setMessage(res.error || 'Installation failed');
      }
    } catch (err: any) {
      setMessage(err.message || String(err));
    } finally {
      setInstalling(false);
    }
  };

  const refresh = async () => {
    setLoading(true);
    try {
      await window.pinsrAI.marketplace.refresh();
      await load();
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={styles.container}>
      <div style={styles.sidebar}>
        <div style={{ marginBottom: '8px', display: 'flex', alignItems: 'center' }}>
          <input
            type="text"
            placeholder="Search skills..."
            style={styles.searchBar}
            value={query}
            onChange={handleSearch}
          />
          <button style={styles.button} onClick={refresh} disabled={loading} title="Refresh catalog">
            🔄
          </button>
          <button
            style={styles.button}
            onClick={() => setShowExplorer((prev) => !prev)}
            title="Toggle explorer"
          >
            {showExplorer ? 'Hide' : 'Show'} explorer
          </button>
        </div>
        <div style={styles.list}>
          {showExplorer ? (
            Object.entries(groupedByContributor).map(([contrib, skills]) => (
              <div key={contrib} style={styles.explorerEntry}>
                <div
                  style={{ cursor: 'pointer', fontWeight: 600 }}
                  onClick={() => toggleContributor(contrib)}
                >
                  {expanded[contrib] ? '▾' : '▸'} {contrib}
                </div>
                {expanded[contrib] && (
                  <div style={{ paddingLeft: '12px' }}>
                    {skills.map((s) => (
                      <div
                        key={s.relativePath}
                        style={{
                          ...styles.listItem,
                          ...(selected?.relativePath === s.relativePath ? styles.listItemActive : {}),
                        }}
                        onClick={() => handleSelect(s)}
                      >
                        {s.folderName} <span style={{ color: '#888', fontSize: '12px' }}>({s.contributor}/{s.folderName})</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))
          ) : (
            filtered.map((s) => (
              <div
                key={s.relativePath}
                style={{
                  ...styles.listItem,
                  ...(selected?.relativePath === s.relativePath ? styles.listItemActive : {}),
                }}
                onClick={() => handleSelect(s)}
              >
                  {s.folderName} <span style={{ color: '#888', fontSize: '12px' }}>({s.contributor}/{s.folderName})</span>
              </div>
            ))
          )}
          {loading && <div style={{ padding: '8px' }}>Loading...</div>}
          {!loading && filtered.length === 0 && <div style={{ padding: '8px' }}>No skills found</div>}
        </div>
      </div>
      <div style={styles.detail}>
        {selected ? (
          <>
            <h2>
              {selected.metadata.name || selected.folderName}{' '}
              <span style={{ fontSize: '14px', color: '#888' }}>
                ({selected.contributor}/{selected.metadata.name || selected.folderName})
              </span>
            </h2>
            <div style={styles.metaRow}>
              {Object.entries(selected.metadata).map(([k, v]) => (
                <div key={k} style={{ marginBottom: '4px' }}>
                  <strong>{k}:</strong> {JSON.stringify(v)}
                </div>
              ))}
            </div>
            {selected.metadata.tags && Array.isArray(selected.metadata.tags) && (
              <div style={styles.metaRow}>
                {selected.metadata.tags.map((tag: string) => (
                  <span key={tag} style={styles.tag}>{tag}</span>
                ))}
              </div>
            )}
            {selected.readme && (
              <div style={{ whiteSpace: 'pre-wrap', marginTop: '12px' }}>{selected.readme}</div>
            )}
            <div style={{ marginTop: '20px' }}>
              <button style={styles.installBtn} onClick={handleInstall} disabled={installing}>
                {installing ? 'Installing...' : 'Install Skill'}
              </button>
              {message && <span style={{ marginLeft: '10px' }}>{message}</span>}
            </div>
          </>
        ) : (
          <div>Select a skill to see details</div>
        )}
      </div>
    </div>
  );
}
