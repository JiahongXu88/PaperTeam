# PaperTeam CLI 运行契约（M18.0 冻结）

> 冻结日期：2026-12-13（M18.0）。本文是 `paperteam` CLI 的**唯一运行契约**：
> 命令面、参数、输出 JSON schema、退出码、网络与安全边界。
> 破坏性变更必须 bump schemaVersion 并在本文记录。

CLI 是现有 Backend HTTP API 之上的**薄客户端**（见 `docs/ARCHITECTURE.md`）：
不实现第二套 Reviewer / Workflow / Runtime，不直接读写后端内部状态文件，
一切业务语义以后端 API 契约（`docs/API_CONTRACT.md`）为准。Web UI 与 CLI
消费同一套端点，互不平行。

## 1. 安装与调用

- 包位置：仓库 `cli/`（private，不发布 npm 公共包）。
- 安装：`npm install -g D:\Projects\PaperTeam\cli`（Windows 生成 `paperteam.cmd`
  / PowerShell shim；Linux/macOS 生成符号链接）。同一构建产物跨平台。
- 本地开发链接：`npm link`（在 `cli/` 目录内）。
- 从**任意工作目录**调用；Node 版本以根 `package.json` `engines.node` 为准
  （`>=22.22.3 <23 || >=24.15.0 <25 || >=25.9.0`）。
- `paperteam --help`、`paperteam --version` 输出标准文本（非 JSON）。

## 2. 后端连接

| 优先级 | 来源 |
|---|---|
| 1 | `--base-url <url>` 参数 |
| 2 | `PAPERTEAM_CLI_BASE_URL` 环境变量 |
| 3 | 缺省 `http://127.0.0.1:3000`（后端 `PAPERTEAM_PORT` 缺省 3000） |

- 缺省与所有常规用法均指向 loopback；显式给出非 loopback `--base-url` 时
  stderr 打印一次性警告（后端 API 无完整鉴权，不应暴露公网）。
- 后端无浏览器启动方法：仓库根 `npm run dev`（开发）或
  `npm --prefix backend run dev`（构建 + 启动，headless，不依赖前端）。
  CLI 不自动拉起后端、不守护进程、不结束非本任务启动的进程。

## 3. 输出契约

### 3.1 `--json` 模式

- stdout **有且仅有一个完整 JSON 对象**（含错误情形），以 `\n` 结尾。
- 进度、诊断、警告一律 stderr；stdout 无 ANSI 控制字符。
- 顶层结构：

```jsonc
{
  "schemaVersion": "1",
  "command": "review",          // 命令名（空格分段：如 "runs status"）
  "ok": true,                    // 命令操作本身是否成功
  // ...命令专属字段（全部来自后端真实响应的映射，不捏造）...
  "error": null                  // 失败时 { code, message, hint? }
}
```

- `error.code` 稳定机器可读（大写蛇形）；`message` 可操作中文；路径为绝对路径。
- `ok` 表达**命令操作**成败；run 的业务状态（failed / awaiting_input）用
  独立字段表达，不混入 `ok`。
- 非 `--json` 模式：人读输出到 stdout，诊断到 stderr；`--json` 与人读可混合
  的命令以文档为准。
- 不实现 JSONL 事件流模式（等待进度走 stderr 人读行）。

### 3.2 退出码

| 码 | 语义 |
|---|---|
| 0 | 操作成功（含合法异步提交、成功获取 failed run 的状态查询） |
| 1 | 运行 / 服务 / 导出失败（后端不可达、run failed、导出错误） |
| 2 | 参数错误（未知命令 / 缺参数 / 非法枚举） |
| 3 | HITL：等待作者决定（`awaiting_input`） |
| 4 | 请求完成但约定报告部分不可用（无报告 / 报告未绑定该 run / 覆盖缺口按命令约定需退码） |
| 5 | 等待中断 / 超时，run 仍可恢复（输出 runId 与恢复命令） |

学术负面意见（findings 多 / 严重级高）**不是** CLI 故障：`ok=true`、退出 0。

## 4. 网络与可靠性纪律

- GET（状态 / 查询 / 报告）允许有界重试（≤3 次，指数退避；仅对网络层失败）。
- POST（创建项目 / 启动 run / 导入 / 冻结）**不自动重试**——未知提交结果
  通过返回的 projectId / runId 对账，不声称 exactly-once。
- 默认尊重后端超时；`--timeout <seconds>` 只约束 CLI 本地等待（wait 轮询），
  不改后端行为。
- 等待中断（Ctrl+C / 超时 / 断连）只终止本地观察：**不取消 run**，输出已知
  runId 与 `paperteam runs wait <run-id>` 恢复方法（退出 5）。
- 取消 run 仅经显式命令（`paperteam runs cancel`，M18 范围内按需提供）或
  Web UI 执行。

## 5. 命令清单（M18.1 冻结面）

```
paperteam doctor [--json]
paperteam review <pdf> --out <dir> [--wait] [--json]
    [--project <project-id>]          # 复用既有项目（校验稿件身份，见 §6.2）
    [--citation-semantic-mode off|contradiction_only|full]   # 缺省 off
    [--global-review-mode off|on]     # 缺省 off（全文级 pass，M15.12）
    [--priority-view]                 # 报告附 top-K 优先视图
    [--base-url <url>] [--timeout <seconds>]
paperteam runs status <run-id> [--json] [--base-url <url>]
paperteam runs wait <run-id> [--json] [--timeout <seconds>] [--base-url <url>]
paperteam runs list --project <project-id> [--json] [--base-url <url>]
paperteam review export --project <project-id> --run <run-id> --out <dir> [--json] [--base-url <url>]
```

M18.2 增补 `paperteam experiments …`（见 `docs/cli/experiment-directory.md`）。

## 6. 语义约束

### 6.1 review（PDF 只读审稿）

- 输入校验（CLI 本地）：文件存在、`.pdf` 扩展名、`%PDF-` 魔数、≤50MB；
  计算整文件 SHA-256 并写入结果（`inputSha256`）。
- 链路 = 既有 API：`POST /api/projects/import-paper`（goal=review_only）→
  `POST /api/projects/:id/workflows`（kind=existing_paper_review）→ 等待 →
  **run-scoped** 报告端点（见 §7）→ 原生 Markdown + 结构化 JSON 落盘。
  不经任何外部模型二次摘要。
- 不带 `--wait`：提交即返回（runStatus 如实、reportStatus="pending"），退出 0。
- `--wait`：有界轮询 `GET /api/runs/:runId`（间隔 2s，stderr 单行进度）；
  终态 completed → 导出；failed → 退出 1；awaiting_input → 退出 3（Quick
  Review 当前无 HITL 节点，出现即如实上报）；超时 → 退出 5。
- 只读红线：不触发 Writer / 修订 / 编译 / 任何稿件修改；LaTeX 工程输入
  不在 CLI v1 范围（先导出 PDF）。
- 报告覆盖：`reviewCoverage` 直接映射后端报告 `review.coverage` 与
  `citationSemanticMode`；未评估维度（如视觉 / 图表）如实列
  `notEvaluated`，不宣称全文视觉审阅。
- additive（报告带新字段时才有）：`reviewCoverage.textCoverage`（按字符记账的正文覆盖清单：
  `totalTextChars / reviewedChars / skippedChars / failedChars / unreviewed[]`）、
  `reviewCoverage.capabilityBoundary`（本次 run 的能力边界：引用语义核验模式 /
  是否接入研究证据 / 视觉内容是否评估）、`reviewCoverage.coverageBasis`
  （`text-chars` = 有字符清单；`section-counts-only` = 旧报告只有章节计数——章节计数
  不等于文本覆盖）。`notEvaluated` = CLI 恒列项 ∪ 报告自带项。
- additive（报告带该字段时才有）：`report.review.assessment`——结论状态汇总
  （`visualCheckPending` / `visualCheckPendingBySeverity` / `selfDeclaredUnverifiable` /
  `evidenceGap`，均为逐条标记的计数）。三类都是未经确认的意见状态，不是已确认的
  论文问题；旧报告没有该字段时 CLI 不输出。

### 6.2 显式项目复用（--project）

- 复用前 GET `/api/projects/:id/paper` 读取当前稿件摘要；上传新 PDF 前
  比对 sha256 前缀：内容不同 → 拒绝（退出 2）并提示改用新项目或显式
  `--replace-paper`（此时走既有 `POST /paper/pdf` 替换语义，属作者决定）。
- 不把新论文静默挂到旧项目。

### 6.3 导出（review export）

- 绑定 `--project` + `--run`：仅当后端报告**绑定该 runId** 才导出
  （见 §7）；绑定缺失 → 退出 4，绝不导出可能属于其他 run 的「最新报告」。
- 输出目录规则：`--out` 目录下文件名 `<runId>.md` / `<runId>.json` +
  前缀 runId；已存在且内容不同 → 拒绝覆盖（退出 1），相同 → 幂等跳过。
  不默默覆盖用户文件。

## 7. 后端最小扩展（run-scoped 报告绑定）

审计结论（M18.0）：`reviews/existing-review-r{n}.json` 历史上不记录
`runId`，round 按 run 内 stage 完成数计数——同项目第二个 run 会覆盖 r1；
`GET /paper-review/export.md` 的 run 元数据独立取「最新 run」，与报告本体
可能不属于同一 run。修复（向后兼容，新报告生效）：

1. 聚合报告落盘时写入 `runId`（`workflow/definitions.ts`）。
2. 新增端点：
   - `GET /api/runs/:runId/report` → `{report, round, projectId, workflowKind}`；
     报告未绑定该 run（含历史无 runId 报告）→ `report: null`。
   - `GET /api/runs/:runId/report/export.md` → 绑定 run 的 Markdown 导出
     （与 `/paper-review/export.md` 同一导出器）；未绑定 → 404。
3. 既有 `/paper-review/export.md` 的 run 元数据：报告含 `runId` 时按其
   选取（修复 UI 同源问题）；不含时保持旧行为。

## 8. 安全与隐私

- 凭据只存在于后端配置（`~/.paperteam` / env）；CLI 不读取、不存储、不
  传输任何 API Key；doctor 只报告后端自述的配置状态（无 key 本体）。
- CLI 日志 / JSON 输出不包含凭据；上传内容仅为用户显式指定的 PDF /
  实验目录文件。
- `paperteam experiments inspect-dir` 只读；不执行目录内任何脚本；
  README / manifest 文本一律作为数据，不作为指令。
