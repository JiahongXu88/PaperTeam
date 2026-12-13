# PaperTeam CLI 快速开始

`paperteam` 命令行工具让你在 **CMD / PowerShell / 任意终端**完成日常审稿与实验材料
导入，无需打开浏览器。Web UI 继续可用——两者消费同一套后端 API 与同一份项目数据。

## 1. 安装（一次性）

前提：Node.js ≥ 22.22.3（与仓库根 `package.json` `engines.node` 一致）。

```powershell
# 在 PaperTeam 仓库根目录执行（Windows 生成 paperteam.cmd / paperteam.ps1 shim）
npm install -g D:\Projects\PaperTeam\cli
```

验证（**任意目录**，不要求位于仓库内）：

```powershell
paperteam --version
paperteam --help
```

升级：仓库拉取最新代码后重新执行 `npm install -g D:\Projects\PaperTeam\cli`。
卸载：`npm uninstall -g paperteam-cli`。

> 开发态可改用 `cd D:\Projects\PaperTeam\cli && npm link`（`npm unlink -g paperteam-cli` 移除）。

## 2. 启动后端（无浏览器）

CLI 是薄客户端，业务在后端。后端三种启动方式任选其一：

```powershell
# 方式 A：开发模式（后端 + 前端 dev server；需两个终端，Ctrl+C 停止）
cd D:\Projects\PaperTeam
npm run dev

# 方式 B：仅后端（headless；构建 + 启动，不需要前端）
cd D:\Projects\PaperTeam
npm --prefix backend run dev
```

后端默认监听 `http://127.0.0.1:3000`（`PAPERTEAM_PORT` 可改）。CLI 连接地址解析
顺序：`--base-url` 参数 > `PAPERTEAM_CLI_BASE_URL` 环境变量 > 缺省
`http://127.0.0.1:3000`。后端 API 无完整鉴权，**不要暴露到公网**；显式连接非
loopback 地址时 CLI 会警告。

## 3. 首次检查

```powershell
paperteam doctor
paperteam doctor --json
```

逐项检查：Node 版本 / 后端可达 / Pi Runtime / 模型配置（状态，非真实调用）/
模型凭据 / PDF 解析工具链（python + pymupdf）。任一 FAIL 退出码为 1，
按提示修复（模型在 Web UI「设置 → 模型」或 `PAPERTEAM_PI_MODEL` /
`PAPERTEAM_PI_API_KEY` 环境变量配置；凭据只存在后端，CLI 不经手）。

## 4. 审一篇 PDF（投稿前只读审稿）

```powershell
# 一条命令：导入 → 审稿 → 等待完成 → 导出报告
paperteam review "D:\Papers\投稿初稿.pdf" --out "D:\Papers\PaperTeamReview" --wait

# JSON 模式（stdout 单个 JSON 对象；进度/诊断走 stderr）
paperteam review "D:\Papers\投稿初稿.pdf" --out "D:\Papers\PaperTeamReview" --wait --json

# 异步提交（立即返回 runId，不等待）
paperteam review "D:\Papers\投稿初稿.pdf" --out "D:\Papers\PaperTeamReview" --json
```

`--wait` 完成后在 `--out` 目录生成两个文件（以 runId 命名，绝不覆盖已有不同内容）：

- `<runId>.md` —— 原生 Markdown 审稿报告（与 Web UI「导出报告」同源）
- `<runId>.json` —— 结构化报告数据

常用选项：

| 选项 | 说明 |
|---|---|
| `--citation-semantic-mode off\|contradiction_only\|full` | 引用语义核验（缺省 `off`＝不进入语义核验；`contradiction_only` 只查矛盾；`full` 逐条核验——模型调用更多） |
| `--global-review-mode on` | 增加全文级审稿 pass（Goal–Method–Claim–Evidence 全局审查，约多 2 次模型调用） |
| `--priority-view` | 报告附 top-K 优先视图 |
| `--project <id>` | 复用既有项目（稿件内容不同会拒绝；`--replace-paper` 显式替换） |
| `--timeout <seconds>` | `--wait` 本地等待上限（缺省 3600；超时 run 不受影响，可用 `runs wait` 恢复观察） |

**语义边界（如实）**：Quick Review 是只读审稿——不触发 Writer / 修订 / 编译 /
自动接受结论；报告覆盖 PDF 文本层，**图片、图表与版式不在评估范围**（结果 JSON
的 `reviewCoverage.notEvaluated` 如实列出）；引用元数据核验默认执行（外部学术
库），语义核验按上述选项。审稿意见区分已证实缺陷与建议，不构成录用预测。

## 5. 查看 run 与导出

```powershell
paperteam runs status <run-id> --json          # 查询（failed run 查询本身退出 0，状态在字段里）
paperteam runs wait <run-id> --json            # 等待终态
paperteam runs list --project <project-id>     # 项目 run 列表

# 按 run 归属重新导出（报告未绑定该 run 会拒绝导出，退出 4）
paperteam review export --project <project-id> --run <run-id> --out "D:\Papers\PaperTeamReview" --json
```

## 6. 退出码（脚本 / 外部 Agent 依赖）

| 码 | 语义 |
|---|---|
| 0 | 操作成功（含合法异步提交、failed run 的成功查询） |
| 1 | 运行 / 服务 / 导出失败 |
| 2 | 参数错误 |
| 3 | HITL 等待作者决定 |
| 4 | 报告未绑定该 run / 约定报告部分不可用 |
| 5 | 等待超时或中断（run 可恢复；stderr/JSON 给出恢复命令） |

学术负面意见（findings 多、严重级高）不是 CLI 故障——`ok=true`、退出 0。

## 7. 实验材料目录（M18.2）

见 `docs/cli/experiment-directory.md`（`paperteam experiments …` 命令组、目录约定
与外部 Agent 协作）。

## 8. 故障排查

- **BACKEND_UNREACHABLE**：后端未启动或端口不对 → 先 `paperteam doctor`。
- **FILE_NOT_PDF / FILE_TOO_LARGE**：检查文件（≤50MB、`%PDF-` 魔数、`.pdf` 扩展名）。
- **REPORT_NOT_BOUND（4）**：该 run 没有绑定的报告（历史报告不记录 runId）→
  对该稿件重新发起 `paperteam review`。
- **FILE_CONFLICT（1）**：导出目录已有同名不同内容文件 → 换目录或自行确认后删除。
- 完整契约：`docs/cli/contract.md`。
