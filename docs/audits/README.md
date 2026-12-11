# audits/ · 审计层

历次架构审计与分析报告。均为历史记录：文中的代码路径（`src/runtime/daemon/*`、旧 `web/**` JS 等）
为成文时状态，不回写修正；当前路径换算见 [../architecture/traceability.md](../architecture/traceability.md) 注记。

| 文档 | 职责 |
|---|---|
| [architecture-audit-backlog.md](architecture-audit-backlog.md) | 架构审计 Backlog（待办池） |
| [architecture-audit-round2.md](architecture-audit-round2.md) | Round 2 审计：对 HEAD `a04e8b6` 复验 backlog |
| [architecture-audit-round3.md](architecture-audit-round3.md) | Round 3 审计：对 HEAD `a159ba2` 复验（含 §8 目录结构审计与目标树，t12/t14 的依据） |
| [domain-layer-and-web-separation-analysis.md](domain-layer-and-web-separation-analysis.md) | t13 分析：domain 层必要性（保留但收缩）与 web src/output 分离程度（D1；实际落位见 ADR-0002） |
