# 实验材料目录约定与 Agent 协作（M18.2）

把「实验材料目录」作为**稳定交付界面**：数据整理 Agent（或其他工具 / 人工）只需
产出一个结构良好的目录，再通过 `paperteam experiments` 命令交给 PaperTeam——
不必打开浏览器、不修改 PaperTeam 内部文件、不调用内部类。

## 1. 目录约定（推荐布局；不是强制改造）

```
D:\PaperData\submission-01\
  paper.pdf                    # 可选，待审稿件（paperteam review 单独消费）
  experiment-manifest.yaml     # 可选：外部 Agent 提议的材料清单（见 §2）
  results\                     # 实验结果文件
    main-results.csv
    ablation.xlsx
    metrics.json
  references\                  # 可选，参考资料（显式选择才导入）
  output\                      # 导出结果；默认不参与扫描导入（防循环）
```

规则（`paperteam experiments inspect-dir` 的真实口径）：

- **收录**：`csv / xlsx / json / jsonl / ndjson / yaml / yml / md / txt / ipynb`
  （与后端实验包解析能力一致）；原样保留文件字节与相对路径（不转纯文本、
  不丢工作表结构）。
- **默认排除**：根下 `output/` 目录（自己的报告不回灌）、隐藏条目（`.git` 等）、
  不支持扩展名（逐项给出原因）。
- **拒绝**：符号链接 / junction（不跟随不打包）；单文件 >20 MiB；总字节 >64 MiB；
  文件数 >2000；目录层级 >16；路径 >512 字符；Unicode/大小写归一后重复路径。
- 文件内容在扫描时一次性读入并计算 SHA-256——扫描与打包之间**不存在源文件变化
  窗口**（打包用的就是读到的字节）。
- **不执行目录中的任何脚本**；`experiment-manifest.yaml` / README 文本一律作为
  **数据**登记，绝不当作指令。

## 2. experiment-manifest.yaml 字段契约（外部 Agent 的提议清单）

manifest 是外部 Agent 对材料的**提议**，不代表作者核准；PaperTeam 只登记其
存在性（`inspect-dir` 输出 `manifestProposal: true`），授权 / 确认一律走
PaperTeam 的事实决定命令（§4）。推荐字段（按当前 ExperimentPackageService 的
实际能力映射；未知字段保持未知，不推断）：

```yaml
schema: paperteam.experiment-manifest/v1       # 建议的清单版本
dataset:                                       # 数据集（自由文本描述）
  name: VISAM-MOT-synthetic-subset
  split: train-val-test（test 为留出集，不参与调参）
protocol:                                      # 实验协议声明
  evaluation: MOTA/IDF1/IDs，逐帧匹配 IoU 0.5
  seed: 2026
method:
  name: OMac-track
  version: e4-m3-v1.1
baselines:                                     # 基线（与 results 内文件对应）
  - name: ByteTrack
files:                                         # 相对路径 + 角色（提议，可被 PATCH 修正）
  - path: results/main-results.csv
    role: main_result
    groupId: main
  - path: results/ablation.xlsx
    role: ablation_result
    groupId: ablation
exclusions:                                    # 明确排除与原因
  - path: results/draft-old.csv
    reason: 早期草稿，口径不一致
notes: >
  数字以 results/ 内文件为准；本清单只提议分组，数值核验由 PaperTeam 事实管道执行。
```

## 3. 核心命令

```powershell
# 只读扫描（不连服务、不写项目）
paperteam experiments inspect-dir "D:\PaperData\submission-01" --json

# 导入（扫描 → 确定性 ZIP → 后端实验包；同内容重复导入幂等）
paperteam experiments import-dir "D:\PaperData\submission-01" --project <project-id> --json

# 包状态 + 当前快照 + 方法事实（一次聚合视图）
paperteam experiments status --project <project-id> --json

# 单包视图（文件 / 分组 / 冲突全量）
paperteam experiments packages show --project <id> --package <package-id> --json

# 文件角色 / 分组修正（元数据；不改数值）
paperteam experiments packages edit-file --project <id> --package <package-id> ^
  --path "results/main-results.csv" --role main_result --group-id main --json

# 作者确认实验组 / 评测范围（事实进入快照的前置条件；显式作者动作）
paperteam experiments packages confirm --project <id> --package <package-id> --groups main --json

# 事实快照（冻结前永远先预览；预览只读不冻结）
paperteam experiments snapshot preview --project <id> --json

# 作者事实决定（排除 / 纳入实验范围）
paperteam experiments facts decide --project <id> --exclude "scope-id-1,scope-id-2" --reason "口径不一致" --json

# 冻结（显式作者动作；后端强制：空事实 / 未裁决冲突 → 拒绝，CLI 无 --yes/--force 旁路）
paperteam experiments snapshot freeze --project <id> --note "投稿前基线" --json

# 研究方法事实（作者确认 / 撤销）
paperteam experiments method-facts status --project <id> --json
paperteam experiments method-facts confirm --project <id> --facts-file facts.json --method-version e4-m3-v1.1 --json
paperteam experiments method-facts revoke --project <id> --reason "协议描述需修订" --json
```

## 4. 安全与科研纪律（不变量）

- **清单 ≠ 核准**：manifest 只是提议；范围授权走 `facts decide`（作者），
  冻结走 `snapshot freeze`（显式动作，后端校验冲突全部裁决）。
- **导入 ≠ 事实**：上传只声明材料归属；数值是否进入审稿上下文由快照 / 方法事实
  状态决定。作者确认 = 记录真实，**不等于**外部核验（Verified Evidence）。
- **冲突不自动升级**：导入后的组冲突（如同范围数值矛盾）必须经作者裁决，
  未裁决的冲突阻断冻结。
- **身份边界**：CLI 无法证明调用者就是作者——`facts decide` / `snapshot freeze` /
  `method-facts confirm` 是作者在终端的显式动作；自动化脚本只应调用只读命令与
  `inspect-dir` / `import-dir`，把需要决定的事项留给作者。
- **范围**：只扫描显式指定的目录；父目录、封存材料、隐含参考资料不会被自动打包。

## 5. 与审稿的关系（如实）

当前 PDF Quick Review 的报告生成链路**不自动消费**实验快照数值作为核验依据
（快照服务于修订 / 事实守卫链路）。因此「材料已导入」≠「审稿已基于这些数据
核验」。按项目审稿时，如后续版本把快照接入 Quick Review 上下文，会在
`docs/API_CONTRACT.md` 与本文件同步更新。M18 验收对此项的裁决见
`docs/research/M18_CLI_IMPLEMENTATION_AND_ACCEPTANCE.md`（REVIEW_EVIDENCE_LINK）。

## 6. 外部 Agent 编排示例

`e2e/` 或验收材料中的合成示例（不含真实数据）：外部脚本仅通过命令参数、
stdout JSON、stderr、退出码编排，见仓库
`scripts/acceptance/m18-agent-interop.mjs`（合成目录 → inspect → import →
status → preview → （作者）decide + freeze → 导出）。
