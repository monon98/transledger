import React, { useEffect, useState } from 'react';

export default function App() {
  const [tasks, setTasks] = useState<any[]>([]);
  const [nodes, setNodes] = useState<any[]>([]);
  const [audit, setAudit] = useState<any[]>([]);
  const [glossary, setGlossary] = useState<any[]>([]);
  const [logs, setLogs] = useState<string[]>([]);
  const [debug, setDebug] = useState(false);

  const load = async () => {
    const t = await fetch('/tasks').then(r => r.json()).catch(() => []);
    const n = await fetch('/nodes').then(r => r.json()).catch(() => []);
    const a = await fetch('/audit').then(r => r.json()).catch(() => []);
    const g = await fetch('/glossary').then(r => r.json()).catch(() => []);
    const l = await fetch('/logs').then(r => r.json()).catch(() => []);
    setTasks(t); setNodes(n); setAudit(a); setGlossary(g || []); setLogs(Array.isArray(l) ? l : []);
  };

  useEffect(() => { load(); const id = setInterval(load, 5000); return () => clearInterval(id); }, []);

  const createTask = async () => {
    await fetch('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'default' }) });
    load();
  };
  const toggleNode = async (id: string, enabled: boolean) => {
    await fetch(`/nodes/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
    load();
  };
  const updateNode = async (id: string, patch: any) => {
    await fetch(`/nodes/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    load();
  };
  const toggleDebug = async (enabled: boolean) => {
    await fetch('/debug', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
    setDebug(enabled);
  };

  return (
    <div style={{ fontFamily: 'system-ui', padding: 20, maxWidth: 1200, margin: '0 auto' }}>
      <h1>Translate System (React)</h1>

      <section>
        <h2>调试开关</h2>
        <label><input type="checkbox" checked={debug} onChange={e => toggleDebug(e.target.checked)} /> 启用调试卡点</label>
      </section>

      <section>
        <h2>节点管理</h2>
        <table><thead><tr><th>ID</th><th>类型</th><th>启用</th><th>最大字符</th><th>批量</th><th>成人</th><th>操作</th></tr></thead>
        <tbody>{nodes.map((n: any) => (
          <tr key={n.id}>
            <td>{n.id}</td><td>{n.type}</td>
            <td><input type="checkbox" checked={!!n.enabled} onChange={e => toggleNode(n.id, e.target.checked)} /></td>
            <td><input type="number" defaultValue={n.max_chars} style={{ width: 70 }} onBlur={e => updateNode(n.id, { maxChars: Number(e.target.value) })} /></td>
            <td><input type="checkbox" checked={!!n.batch} onChange={e => updateNode(n.id, { batch: e.target.checked })} /></td>
            <td><input type="checkbox" checked={!!n.adult} onChange={e => updateNode(n.id, { adult: e.target.checked })} /></td>
            <td>-</td>
          </tr>
        ))}</tbody></table>
      </section>

      <section>
        <h2>任务列表</h2>
        <button onClick={createTask}>创建示例任务</button>
        <table><thead><tr><th>ID</th><th>Profile</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
        <tbody>{tasks.map((t: any) => (
          <tr key={t.id}>
            <td>{t.id}</td><td>{t.profile}</td><td>{t.status}</td><td>{new Date(t.created_at).toLocaleString()}</td>
            <td>
              <button onClick={async () => { await fetch(`/tasks/${t.id}/pause`, { method: 'POST' }); load(); }}>暂停</button>
              <button onClick={async () => { await fetch(`/tasks/${t.id}/resume`, { method: 'POST' }); load(); }}>恢复</button>
              <button onClick={async () => { await fetch(`/tasks/${t.id}/cancel`, { method: 'POST' }); load(); }}>取消</button>
              <button onClick={async () => { if (confirm('删除任务将强制导出已翻译文件，确认？')) { await fetch(`/tasks/${t.id}`, { method: 'DELETE' }); load(); } }}>删除(导出)</button>
            </td>
          </tr>
        ))}</tbody></table>
      </section>

      <section>
        <h2>术语管理</h2>
        <table><thead><tr><th>术语</th><th>类型</th><th>译文</th></tr></thead>
        <tbody>{glossary.map((g: any) => (
          <tr key={g.term}><td>{g.term}</td><td>{g.kind}</td><td>{g.target || '-'}</td></tr>
        ))}</tbody></table>
      </section>

      <section>
        <h2>审计日志</h2>
        <pre style={{ maxHeight: 200, overflow: 'auto', fontSize: 12 }}>{audit.map((a: any) => `[${new Date(a.ts).toLocaleString()}] ${a.actor} ${a.action} ${a.target || ''}`).join('\n')}</pre>
      </section>

      <section>
        <h2>日志 Tail</h2>
        <pre style={{ maxHeight: 200, overflow: 'auto', fontSize: 12 }}>{logs.join('\n')}</pre>
      </section>
    </div>
  );
}
