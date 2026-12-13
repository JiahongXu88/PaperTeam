# M18 — CLI 产品化与投稿前审稿准备：实现与验收报告

- 日期：2026-12-13
- 范围：M18.0 审计与契约冻结 / M18.1 PDF 只读审稿 CLI / M18.2 实验材料目录与 Agent 协作
- 仓库：`main`（06eeef9 → 91708a2 M18.1 → 826f85f M18.2）
- 私有原始验收证据：`D:\PaperTeamData\M18`（本文件为脱敏公开版）

## 1. 架构与包结构（实际实现）

```
用户 / Claude Code / Codex / 外部 Agent
              │  paperteam（cli/ 包，npm install -g 安装，无第三方运行时依赖）
              │  参数解析 · 文件收集 · HTTP · 等待 · 导出
              ▼
     既有 PaperTeam Backend HTTP API（零平行服务）
        ├─ 原有 Web UI（不变，同一套端点）
        └─ 既有 Workflow / Pi Runtime / Review / Guards / 持久化
```

- `cli/` 为独立 npm 包（private，不发布公共 npm）；bin → `dist/index.js`
  （Node ≥22.22.3，内置 fetch/crypto/zlib，**零运行时依赖**；devDeps 仅
  typescript/vitest/@types/node）。
- 后端仅做**最小兼容扩展**（run-scoped 报告绑定，§2）；无第二 Runtime /
  Reviewer / Workflow / 数据库；CLI 不读写后端内部状态文件。

## 2. M18.0 审计结论与契约冻结

审计发现的真实缺陷（已最小修复 + 回归）：

1. **run 归属缺陷**：`reviews/existing-review-r{n}.json` 不记录 `runId`，
   round 按 run 内 stage 完成数计数——同项目第二个 run 会覆盖 r1；
   `/paper-review/export.md` 的 run 元数据独立取「最新 run」，与报告本体
   可能不属于同一 run。
   修复：报告落盘写 `runId`；新增 `GET /api/runs/:runId/report` 与
   `/report/export.md`（未绑定如实 null/404，绝不回退「最新报告」冒充）；
   既有导出的 run 元数据按报告 `runId` 选取；导出 Markdown 增加 Review Run
   归属行。契约测试 5 例（backend/test/review/runScopedReport.test.ts）。
2. `reviewPurpose` 只对 `idea_to_paper` 合法（PDF Quick Review 不适用）——
   CLI 不提供该参数（文档如实说明），只暴露真实存在的
   `--citation-semantic-mode` / `--global-review-mode` / `--priority-view`。
3. LaTeX 工程输入不在 CLI v1（后端 latex 导入只走 improvement 链路，
   与只读审稿语义不符；用户先导出 PDF）。

契约冻结于 `docs/cli/contract.md`：安装与任意目录调用、连接解析
（flag > `PAPERTEAM_CLI_BASE_URL` > loopback 缺省，非 loopback 警告）、
`--json` stdout 单对象 + stderr 分离、退出码 0/1/2/3/4/5、GET 有界重试 /
  POST 不重试、等待中断只停本地观察、导出幂等与冲突拒绝、凭据零经手。

## 3. M18.1 实现与验收

### 3.1 命令面

`paperteam doctor` / `review <pdf> --out <dir> [--wait]` / `runs status|wait|list` /
`review export --project --run --out`；选项 `--project`（稿件身份核验 +
`--replace-paper`）/ `--citation-semantic-mode` / `--global-review-mode` /
`--priority-view` / `--timeout` / `--base-url`。

### 3.2 工程验收（确定性，全部真实执行）

| 项 | 结果 |
|---|---|
| CLI 测试（args 8 / mock 契约 16 / 真实后端 scripted E2E 3 / zip 5 / scandir 6） | 38/38 PASS |
| 全仓 typecheck / build / test（backend + frontend + cli） | PASS（后台任务 exit 0） |
| 真实安装（`npm install -g ./cli`，Windows junction）任意目录调用 | PASS（含入口检测 junction 修复：import.meta.main + realpath 兜底） |
| Agent 互操作脚本（m18-agent-interop.mjs，18 步） | 全 PASS（见 §4.3） |

E2E 覆盖的契约点：异步提交不重复启动 run、等待完成导出、run failed 退出 1 而
`runs status` 查询退出 0、HITL 退出 3、超时退出 5（run 保留 + 恢复提示）、
报告未绑定退出 4、导出冲突 FILE_CONFLICT、原 PDF 字节不变、无凭据形状泄漏、
中文/空格路径、`--project` 身份核验。

### 3.3 真实模型验收（M18_REAL_MODEL_SMOKE）— PASS

执行记录（私有）：`D:\PaperTeamData\M18\acceptance\real_model_acceptance_record.json`
（数字由 `tools/summarize_acceptance.py` 从产物提取，非手抄）。

- 渠道：产品 Runtime 已存配置 **zai-coding-cn/glm-5.3**（凭据本机存储，
  CLI/验收脚本零经手 key）；授权范围 = PaperTeam 自产无身份信息合成材料。
- 输入：9 页合成中文稿件（sha256 `26f8028e…`，6348 bytes），4 类刻意探针。
- 命令：`paperteam review <pdf> --out … --wait --global-review-mode on
  --priority-view --json`（junction 安装的真实 `paperteam` shim，任意目录）。
- 结果：**exit 0 / ok=true / runStatus=completed / reportStatus=available**；
  runId `w-7259a823fed9`；报告 JSON sha256 `21fa3a0c…`、Markdown（9188 字）
  sha256 `9de84457…`；全程约 6 分钟。
- 只读验证：原 PDF 字节不变（sha256 前后一致）；报告 `runId` 与 run 一致
  （run-scoped 绑定生效）。

### 3.4 报告逐项抽查（真实模型输出）

- **发现量与结构**：36 条 findings（critical 6 / major 18 / minor 10 / info 2；
  consistency 8 / academic 18 / style 6 / fact 2 / citation 2）；**36/36 均带
  可执行修改建议且带章节定位**；全文级 pass（globalReviewMode=on）另产出
  7 条发现、解析零失败。
- **覆盖**：reviewable 8 节，reviewed 6 + skipped 2（参考文献等非评审节）、
  failed 0、complete=true（如实口径）。
- **探针命中（4/4）**：
  1. 数值不一致：critical finding 精确定位「实验部分 MOTA 71.8% vs 摘要
     72.3%」，建议以实测值为准统一。
  2. 过度断言：critical 指出「首次完全解决」「全面超越」无对比/统计支撑，
     且交叉引用 SEC03 相关工作自相矛盾（存在遮挡处理工作）。
  3. 防御性措辞：6 条 style findings 跨章节追踪致歉/自谦表述（摘要、引言、
     讨论、结论），建议客观陈述局限。
  4. 引用支撑：指出单条引用（SORT）支撑多重强结论、引用范围不覆盖论断。
- **中文输出**：确认（findings / 建议全中文）。
- **如实边界**：以上为单次合成稿抽查（非质量研究）；未检出能力不外推；
  图片/图表/版式未评估（`notEvaluated` 如实列出）；无独立证据的创新性
  判断未宣称查新。

## 4. M18.2 实现与验收

### 4.1 命令面

`experiments inspect-dir / import-dir / status / packages show|edit-file|confirm /
snapshot preview|freeze|list / facts decide / method-facts status|confirm|revoke`。
确定性 ZIP（同输入恒同字节 → 同 packageId 幂等）；扫描边界与后端
PACKAGE_LIMITS 同口径；符号链接/越界/重复归一拒绝；不执行目录内脚本。

### 4.2 快照与作者决定语义

冻结走后端真实约束：无已确认事实 → 拒绝；未裁决冲突 → 409。CLI 无
`--yes/--force` 旁路。作者动作（confirm / facts decide / freeze /
method-facts confirm）与机器调用（inspect / import / status / preview）在
文档中明确区分。

### 4.3 Agent 互操作验收（合成场景，全部 PASS）

`scripts/acceptance/m18-agent-interop.mjs`：inspect（output/ 与 model.bin
排除、manifest 登记、逐文件 sha256）→ import → 作者确认组 → preview 有事实 →
冲突包导入 → preview 检出 SAME_KEY_DIFFERENT_VALUE → 冻结被拒 → 作者裁决 →
合法冻结（efs-0001）→ 快照生效。**冲突数据不自动升级为事实**得证。

### 4.4 Review 证据关联（如实边界）

当前 PDF Quick Review 报告链路不消费实验快照数值（快照服务于修订 / 事实
守卫链路）。因此「材料已导入」≠「审稿已基于这些数据核验」；该边界已写入
`docs/cli/experiment-directory.md` §5 与 CLI 帮助。**M18_REVIEW_EVIDENCE_LINK =
NOT_SUPPORTED（当前版本）**；接入属后续最小任务（把 FactSnapshot 投影进
ReviewContextBuilder 的受控上下文，复用既有 Evidence 服务）。

## 5. 阶段裁决

| 字段 | 状态 | 依据 |
|---|---|---|
| M18_0_CLI_CONTRACT | COMPLETE | docs/cli/contract.md 冻结并落实（安装/输出/退出码/网络纪律 + 契约测试） |
| M18_1_REVIEW_CLI | COMPLETE | 真实 CLI 可用；PDF 导入、审稿工作流、run 绑定、报告导出全链路验收通过 |
| M18_REAL_MODEL_SMOKE | **PASS** | run w-7259a823fed9（zai-coding-cn/glm-5.3）；36 findings、4/4 探针命中、只读与 run 绑定验证通过（§3.3–3.4） |
| M18_2_EXPERIMENT_CLI | COMPLETE | 目录导入、预览、确认、快照、冲突状态全部可在终端操作（互操作脚本 PASS） |
| M18_AGENT_INTEROP | COMPLETE | 外部脚本仅经命令参数/stdout/stderr/退出码/ID/路径完成编排 |
| M18_REVIEW_EVIDENCE_LINK | NOT_SUPPORTED（如实） | §4.4 |
| REGRESSION_STATUS | PASS | 全仓 typecheck/build/test exit 0（backend + frontend + cli 39 例） |
| CI_HEAD_GATE | **PASS** | 最终 HEAD 937a957：CI run 49065201045 success + Linux Integration run 49065200905 success（826f85f CI 亦 success；其 LI 被后续推送按并发组取消，属预期） |
| USER_PAPER_REVIEW | PENDING（固定） | 真实稿件与授权渠道未提供；不适用合成验收置 PASS |

## 6. 已知边界与不做项

- CLI v1 不含 LaTeX 工程只读审稿、M18.3+（Writer 多轮修稿 / 全工作流 CLI /
  MCP / TUI）、npm 公共发布。
- M17 已知限制保留：中文防御性写作改善未充分证实；方法事实隐式参数继承
  漏洞；Quality Gate 支持性误判可能；PDF 文本审稿 ≠ 视觉审稿。
- 历史文档中的内部地址属遗留，本轮不改写历史。

## 7. 用户下一步（提供真实稿件后）

1. 启动后端（`npm run dev` 或 headless `npm --prefix backend run dev`），
   `paperteam doctor --json` 确认全绿。
2. 固定稿件 PDF 与目标期刊；确认允许处理未发表材料的模型渠道。
3. `paperteam review "<稿件.pdf>" --out "<输出目录>" --wait --json`
   （按需 `--citation-semantic-mode full` / `--global-review-mode on`）。
4. 实验材料：`paperteam experiments inspect-dir "<材料目录>"` → `import-dir
   --project <id>` → 作者 `packages confirm` / `facts decide` / `snapshot freeze`。
5. 报告意见区分已证实缺陷 / 可疑项 / 未评估项 / 建议 / 需作者补证；是否返修
   由作者决定。
