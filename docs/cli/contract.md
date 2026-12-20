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

## Post-M18 增补契约

以本节覆盖 M18 的同名行为。以下命令都接受 --json。review 会在输出目录写入隐藏的 .paperteam-*.json 提交回执，指纹包含后端地址、原始项目选择、稿件 SHA-256 与审稿选项。重复调用只查原任务。更换事实后需显式 --again，新建项目模式也会新建项目。丢失首次项目导入响应时无法自动归属，先核对已有项目。不得共享提交回执。双格式导出要求文件系统支持硬链接，同目录发生冲突时拒绝覆盖。异常回滚不保证断电原子性。

- review --submission 请求全局审稿、完整引用语义模式与优先视图，最多 80 节，服从更低的服务端配置。与独立模式开关互斥。检查 reviewModes、未排期章节和引用记录。扫描图、跨页表及曲线未自动核查。
- review --project ID --review-evidence numeric|method|both 绑定当前有效版本。变化时拒绝聚合，显式新审请用 --again。查看 evidenceAudit，未发现冲突不代表核实通过。
- chatgpt login 自动请求打开本机浏览器。--no-open 只给链接，--json 默认不弹窗，Agent 可用 --open --json。不要记录或转发临时链接。本人授权后查 chatgpt status 和 chatgpt models。chatgpt test --model SLUG 消耗额度，仅发送固定 OK 测试。chatgpt select --model SLUG [--role ROLE] 写入模型设置，角色选择需要已有默认模型。chatgpt logout 清除本地会话。远程撤销失败需在 ChatGPT 设置断开。
- egress 获取配置摘要。启动后端前设置 PAPERTEAM_RESEARCH_EGRESS=deny 只禁用集中注入的学术检索客户端，不封锁模型、OAuth 或外部工具。handoff REPORT.json 仅读本机文件，输出固定计数摘要。完整报告包含正文和对账材料，应按稿件保密等级处理。
- runs cancel RUN 明确取消。runs resume RUN DECISION.json 接受作者填写的 UTF-8 文件，包含 runId、stageId、updatedAt、decision 和可选 payload。先读 runs status RUN。按 awaiting.stageId、updatedAt 和该节点可用选项填写，不可委托 Agent 批准。
- manuscript import-latex ZIP 创建项目。其余 manuscript 操作后接项目 ID。comment FILE 录入单条 UTF-8 外审意见，comments 查看，review 独立审稿，improve [suggest_only|apply_once] 启动改进并按节点等待作者，journal JOURNAL TYPE 评估期刊，visual 检查视觉，versions 查看历史，compare FROM TO 比较，restore REV 以历史内容创建修订，gate 重评，build 构建 Draft，artifacts 列表，download ID FILE 下载 PDF。apply_once 允许作者选择一次语言润色，不保证其他工作流步骤仅处理语言。主动操作不自动重试，断连后应先查状态。Gate 命令成功表示取得结果，必须另读其判定。

### Windows 示例

在仓库根目录启动本机服务，另开 PowerShell。以下示例使用公开测试夹具并假定已授权模型处理。真实稿件需先核查目的地、保留政策和材料权限。

```powershell
Set-Location D:\Projects\PaperTeam
$pt = '.\cli\dist\index.js'
node $pt egress --json
node $pt chatgpt login
node $pt chatgpt status --json
$account = node $pt chatgpt models --json | ConvertFrom-Json
if ($account.ok -and $account.models.Count) {
  $slug = $account.models[0]
  node $pt chatgpt test --model $slug --json
}
node $pt review '.\backend\test\fixtures\pdf\attention.pdf' --out 'D:\Reports\PaperTeam 示例' --wait --json
node $pt --help
```

### ChatGPT network

在后端启动后运行 `paperteam chatgpt check --json`。只访问 OpenAI 公开发现文档和 JWKS，不读取会话、不测试订阅资格。reachable 为 true 才表示这两项可用。浏览器返回本地页只说明回调已到达，仍须运行 `paperteam chatgpt status --json` 查看 connected、busy、problem。登录链接三分钟有效，失败后需重新发起。不要转发登录链接或回调地址。

DISCOVERY、JWKS、TOKEN、MODELS 分别表示身份配置、签名公钥、令牌、模型列表请求。HTTP_403 表示该请求被拒绝，NETWORK_ERROR 表示连接异常。若浏览器可用而后端直连不通，可在确认本机 HTTP 代理可信且允许用于 OpenAI 后，停止旧后端，改用以下命令启动。Windows 脚本只接受系统当前启用的单个回环 HTTP 代理。

```powershell
Set-Location D:\Projects\PaperTeam
.\scripts\start-chatgpt-proxy.ps1
```

也可在启动后端前显式设置 PAPERTEAM_CHATGPT_PROXY 为 http://127.0.0.1:端口。仅供 PaperTeam ChatGPT 登录、刷新、验签、撤销、模型发现和 Responses 使用。代理可观察目标和连接元数据。保持 TLS 校验，失败不回退直连。脚本不改 Windows 配置，不接管其他提供商、研究检索或本机回调。Windows 的 npm run dev 默认读取已启用的单一本机 HTTP 代理，只传给 ChatGPT 后端。显式 PAPERTEAM_CHATGPT_PROXY 优先。PAPERTEAM_CHATGPT_SYSTEM_PROXY=0 可关闭自动检测。脚本默认启动前后端，用 -BackendOnly 只启动后端。仅在本人授权后使用 chatgpt test 进行实际推理。

### 账号和角色

- 登录或换号时，browserLaunched 仅表示已请求系统打开浏览器。以 status 的 connected、busy 和 problem 确认结果。switch 会先退出，取消或授权失败不会恢复旧会话。logout 移除本机绑定，保持主机标识。每次只激活一个账号。远端撤销未确认时先在 ChatGPT 设置断开连接。
- models 刷新账号列表。accountModelCount 为可见总数，models 是可选择的 ID，liveModels 是其中按在线参数注册的子集，unavailable 列出其余 ID 和原因。新型号优先复用 Pi 已知规格，目录缺项时按 OpenAI 当前上下文、文字或图像输入、兼容推理档位注册。只采用声明式参数，不执行返回的指令。缺少必要规格或需要新协议时仍可能要升级。在线识别的输出预留采用现有上下文预算公式，不代表官方最大输出。无 API 价格时以 0 记账，不代表免费，调用数和 token 仍计入预算。
- select --model ID 只修改默认模型，warning 说明保留的角色设置。--role KEY 只改指定角色。--all-roles 清空单独配置，七个文字角色跟随默认模型。两者互斥。effectiveDefault 和 effectiveRoles 给出生效结果。单独设置的视觉模型另管。环境变量锁定不同默认值时拒绝覆盖。
