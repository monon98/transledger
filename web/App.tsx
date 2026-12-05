import React, { useEffect, useState } from 'react';

export default function App() {
  const [tasks, setTasks] = useState<any[]>([]);
  const [nodes, setNodes] = useState<any[]>([]);
  const [audit, setAudit] = useState<any[]>([]);
  const [glossary, setGlossary] = useState<any[]>([]);

  const load = async () => {
    const t = await fetch('/tasks').then(r => r.json());
    const n = await fetch('/nodes').then(r => r.json());
    const a = await fetch('/audit').then(r => r.json());
    const g = await fetch('/glossary').then(r => r.json()).catch(() => []);
    setTasks(t); setNodes(n); setAudit(a); setGlossary(g || []);
  };

  useEffect(() => { load(); const id = setInterval(load, 5000); return () => clearInterval(id); }, []);

  const createTask = async () => {
    await fetch('/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'default' }) });
    load();
  };
  const toggleNode = async (id: string, enabled: boolean) => {
    await fetch(`/nodes/${id}/enabled`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
    load();
  };

  return (
    <div style={{ fontFamily: 'system-ui', padding: 20, maxWidth: 1100, margin: '0 auto' }}>
      <h1>Translate System</h1>
      <section>
        <h2>节点管理</h2>
        <table><thead><tr><th>ID</th><th>类型</th><th>启用</th><th>最大字符</th><th>操作</th></tr></thead>
        <tbody>{nodes.map((n: any) => (
          <tr key={n.id}>
            <td>{n.id}</td><td>{n.type}</td><td>{n.enabled ? '启用' : '禁用'}</td><td>{n.max_chars}</td>
            <td><button onClick={() => toggleNode(n.id, !n.enabled)}>{n.enabled ? '禁用' : '启用'}</button></td>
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
    </div>
  );
}
