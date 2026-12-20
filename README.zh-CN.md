# PaperTeam

[![CI](https://github.com/JiahongXu88/PaperTeam/actions/workflows/ci.yml/badge.svg)](https://github.com/JiahongXu88/PaperTeam/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**PaperTeam 是一个自托管的 AI 学术写作工作台。** 它检索真实文献、把论断落在
已核验的证据上、起草并审阅论文、编译 LaTeX/PDF；当你手里已经有一篇稿件和
审稿意见时，它逐条意见地修订稿件——不破坏你的事实与引用，并且如实告诉你
哪些决定属于作者本人。它还能把你的稿件与目标期刊做经验对标、审查图表与
表格（确定性检查 + 可选视觉模型）、并从真实数据集编译出版级矢量图表。

[Read this README in English](README.md)

![PaperTeam V2.1 工作台（浅色）](docs/images/projects-light.png)

![PaperTeam V2.1 工作台（深色）](docs/images/projects-dark.png)

![创建新论文：研究论文、综述论文与学位论文类型选择](docs/images/create-paper.png)

## 它能帮你做什么

### 场景一：从主题或研究想法写一篇论文

选择「创建新论文」，再选论文类型，PaperTeam 跑完整闭环：

- **综述论文** —— 只输入一个主题。系统制定研究计划、检索并遴选文献、准备
  全文、构建逐篇综述矩阵与跨论文综合，等你确认大纲后继续综述写作、审阅、
  修订，最终编译综述 PDF。已在真实运行中端到端验证，引用零捏造。
- **研究论文** —— 输入研究想法。链路里多一道可行性评估：如果目标论文需要
  你还没有的实验数据，系统会如实说明，并输出**实验清单**（目的 / 数据集 /
  基线 / 指标 / 消融）而不是编造结果。你确认计划后，走 大纲 → 分节写作 →
  引用核验 → 审稿 → 修订 → 质量门禁 → Draft/Final PDF。
- **用已有成果写学位论文** —— 登记 1–3 篇或更多你自己的论文 / 手稿 / 实验
  报告作为研究输入。系统提取研究贡献（逐字引文锚定）并跨输入对账科研事实，
  然后由**你**决定材料入选、版本跟随、未发表材料范围和冲突数值——这些
  决定不会交给模型。你确认研究主线、两级大纲与章节—来源映射后，逐章写作：
  只有作者确认过的事实可作为具体数值（缺实验的章节按你选定的口径写成明确的
  研究限制，绝不编造），审稿覆盖可证明，`published_facts_zero_drift` 门禁
  挡住未授权数值漂移，最终编译为 ctexbook 学位论文 PDF（M14.2；通用模板，
  不冒充任何高校标准格式）。

### 场景二：按审稿意见修改已有论文

导入**已有论文**（PDF 或 LaTeX 工程压缩包），粘贴期刊外审 / 编辑 / 导师的
修改意见，PaperTeam 会：

1. 把论文重建为可按章节修改的稿件，并建立审稿基线（含 Crossref / OpenAlex /
   arXiv 引用真实性核验）。
2. 针对意见从你自己的材料里定向补充证据。
3. 制定修订计划（你确认后生效），由受限范围的 Writer 逐条打补丁——每个
   补丁都经机器校验：修改范围、事实保持、引用保持、证据支持。
4. 逐条报告意见处理结果：*已处理 / 当前稿已满足 / 与材料冲突 / 需要你决策*，
   并给出分层质量报告（完整性 / 已证实缺陷 / AI 审稿意见 / 修订闭环 / 外部效度）——「返修任务完成」
   不等于「论文可投稿」；目标期刊水平未经独立校准，系统不判定「达到某期刊要求」。

你也可以对任意 PDF 跑只读的**快速 Review**：引用完整性 + 分章节审阅，可导出
报告，不改动论文。

### 场景三：把论文对标目标期刊

配置目标画像（论文类型、目标期刊、研究领域），PaperTeam 建立经验参照系：
按投稿目标过滤、按引用数排序的 benchmark 文献发现（真实 OpenAlex 服务端
过滤）→ 自动遴选 8–15 篇参照文献 → 冻结 benchmark / profile / readiness 三个
artifact。你得到六个就绪维度的四档判决（达到 / 部分达到 / 低于目标 / 证据
不足）与来自真实语料分位带——并作为 advisory 上下文进入可行性、审稿人、
Planner 提示词。

诚实边界：这是**对参照语料的质量对标，不是投稿成功保证**。刻意不设数值
「评分」；target 阶段纯 advisory，永不阻断或改变工作流判定；benchmark 文献
按角色隔离，永远不会渗入证据池。

**目标期刊评估**（「目标投稿」页顶部）：选择期刊（当前内置中国图象图形学报、PLOS ONE，
规则逐句摘自官方页面并可在线原句复核）与文章类型，得到四块结果——官方投稿要求逐条
（满足 / 不符 / 未评估 / 不适用，附官方原句、链接与稿件位置）、复用分层质量报告的已证实
缺陷与待核验意见、稿型 / 语言 / 范围匹配，以及五态结论（可检查要求无阻断 / 需要修改 /
已证实阻断 / 证据不足 / 期刊规则来源未验证）。可改写的不符条目可逐条转入修改意见，之后
仍受编辑契约约束。它**不预测录用、不给分数**，主观维度只有未校准的模型意见。

**发表目标**（可选，创建 / 导入时或项目概览中设置）：北大核心 / CSCD / CSSCI、中科院分区或
JCR 分区（体系独立校验，不混用）与可选目标期刊。它只调整审稿关注点与建议排序（按研究论文 /
综述 / 学位论文区分口径），每次运行开始时冻结；不核实分区事实、不设分数线、不预测录用。详见
[产品指南 §7.5](docs/product-guide.md)。

### 场景四：图表与表格的多模态审查

对项目**已登记的视觉资产**——解析 PDF 的图表块、LaTeX 环境、生成图表——
跑一遍视觉审查：六项确定性检查恒跑（label 引用解析 / 重复 label / 缺
caption / 未引用资产 / 表格数值一致性 / caption-引用错配）；配置视觉模型后
再加四项模型辅助检查（图-caption / 图-论断 / 图例-坐标轴 / 方法图-方法
描述一致性）。

诚实边界：审查的是**已支持的视觉资产，不代表任意 PDF 视觉理解**——无法
抽取独立图像资产的 PDF 内嵌图会如实报 skipped，绝不猜测。模型观察永不自动
标 verified，视觉 findings 不进入任何阻断性门禁。

### 场景五：从真实数据编译学术图表

上传数据集（CSV/XLSX/JSON 或已解析来源的表格块），PaperTeam 编译出版级
矢量图表：校验过的 PlotSpec / DiagramSpec → 确定性 pgfplots/TikZ codegen →
单遍 xelatex → 矢量 PDF，内容寻址缓存（同 spec 同图，figId 字节稳定）。图表
经受控通道插入手稿（环境 emitter + 白名单 label + 唯一受控 `\ref`），并由
题注真实性检查守卫——caption 里的数值声明会与数据集本身核验。

诚实边界：这是**由真实数据驱动的确定性图表编译器，不是生成式图像模型**——
数据必须来自锚定的来源块（或显式声明的 manual origin），篡改数据集会在生成
时被拒；未核验的 caption 声明需要你确认后才能插入。覆盖 = 4 种数据图 + 2 种
方法图模板；明确不宣称任意实验 ZIP 自动识别。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 文献发现 | 多源学术检索（OpenAlex / Semantic Scholar / arXiv / AMiner，可选 SearXNG Web 搜索）；检索结果默认只是候选，显式入库才生效 |
| 文献库与检索 | 五种入库（PDF / DOI / arXiv / URL / BibTeX）；确定性分块 + BM25 + 可选 dense + RRF 混合检索，零 Vector DB |
| 证据接地 | **Retrieved ≠ Verified ≠ Grounded**：候选证据通过逐字引文、权威元数据、语义三段核验后，写作侧才能引用 |
| 确定性质量门禁 | 17+ 条可解释规则（引用完整性 / 事实保持 / 可行性 / 综述契约 / 学位论文零漂移·映射·结构·冲突）；Build Gate（真实 LaTeX 编译）与 Quality Gate 分离 |
| 修订安全 | 受限范围 patch + 不可变快照；事实 / 引用 / 证据保持守卫用代码拒绝未授权数值改动、结论升级、引用丢失 |
| 人工决策（HITL） | 15 类决策点（大纲 / 计划 / 可行性 / 修订超限 / 学位论文范围·版本·贡献·事实冲突·缺材料……），任务暂停等你确认，随 checkpoint 持久化，刷新与重启后可恢复 |
| 模型配置 | 按角色独立指定模型（Writer / Researcher / Reviewer / Planner），内置 + 自定义 Provider（三种协议）、Z.AI 双通道、测试连接 |
| 目标投稿情报 | 按期刊过滤的 benchmark 文献发现 → 冻结 benchmark/profile/readiness artifact；六维 × 四档判决 + 分位带；纯 advisory、benchmark 与证据隔离（M12.1） |
| 多模态审查 | 6 项确定性 + 4 项可选视觉模型检查覆盖已登记图表/表格资产；模型观察永不自动 verified；findings 不进阻断门禁（M12.2） |
| 学术图表 | 从真实数据集确定性生成图表（已解析的 CSV/XLSX/JSON/表格 → PlotSpec/DiagramSpec → pgfplots/TikZ → 矢量 PDF）；题注真实性守卫；受控插入手稿（M12.3） |
| 产物 | 不可变 Draft / Final；xelatex + bibtex 显式编排编译；修订历史可比较、可恢复 |
| 可观测 | SSE 实时阶段进度、运行历史、按 Agent × 模型的 token / 成本归因 |

![证据工作台](docs/images/evidence-light.png)

![论文产出与修订历史](docs/images/paper-output-light.png)

## 快速开始

[用 ChatGPT 账号登录](#用-chatgpt-账号登录)

已在 Windows 11 + Node 22/24/25 完整验证；Linux 由 CI 与 Docker 镜像覆盖
（单机单用户）。

```bash
git clone https://github.com/JiahongXu88/PaperTeam.git
cd PaperTeam
npm run install:all   # backend + frontend + cli
npm run doctor        # 环境自检：Node / 依赖 / PDF 工具链
npm run dev           # backend :3000 + 工作台 :5173
```

使用 API Key 时，浏览器打开 <http://localhost:5173>，到 **设置 → 模型设置** 配置 Provider /
Model / API Key（Key 只保存在本机 `~/.paperteam`，任何接口不回显）。不配置
模型应用也能启动；Agent 调用会返回结构化失败，不会伪造成功。

可选依赖（用到才装）：

| 依赖 | 用途 |
| --- | --- |
| Python 3.10+ 与 `pymupdf` | 导入已有论文 PDF（`pip install "pymupdf>=1.24"`） |
| LaTeX 发行版（`xelatex` + `bibtex`，如 MiKTeX / TeX Live） | 编译 Draft/Final PDF；快速 Review 不需要 |
| [Docling](https://github.com/docling-project/docling)（可选） | 材料结构化解析（版面 / 表格）；缺省回退 PyMuPDF |

Docker（单机单用户）：

```bash
cp .env.example .env    # 可选：模型 Key 也可在 UI 中配置
docker compose build && docker compose up -d
curl -fsS http://localhost:8080/ready
```

更多细节：[docs/getting-started.md](docs/getting-started.md) ·
[Docker/Linux 部署](docs/DEPLOYMENT.md) ·
[Linux 服务器手册](docs/deployment/linux-server.md) ·
[双运行时（Windows 本地 + Linux 服务器）](docs/deployment/dual-runtime.md) ·
[模型配置](docs/model-configuration.md)

### 在终端里用（CLI）

`paperteam` CLI 复用同一套后端——日常审稿与实验材料导入在 CMD / PowerShell
即可完成，无需打开浏览器；外部 Agent 也能通过同一套命令驱动 PaperTeam
（稳定的 JSON 输出与退出码）：

```powershell
npm install -g D:\path\to\PaperTeam\cli   # 一次性安装；之后任意目录可用：
paperteam doctor --json
paperteam review "D:\Papers\投稿初稿.pdf" --out "D:\Papers\审稿输出" --wait
paperteam experiments inspect-dir "D:\PaperData\submission-01" --json
```

文档：[CLI 快速开始](docs/cli/getting-started.md) ·
[CLI 运行契约](docs/cli/contract.md) ·
[实验材料目录与 Agent 协作](docs/cli/experiment-directory.md)。
Web UI 保持完全可用。

## 用 ChatGPT 账号登录

已有符合条件的 ChatGPT 订阅？在自己的电脑上运行上面的 `npm run dev`，网页和后台会一起启动，无需另填 API Key。Windows 上会为 ChatGPT 使用系统已启用的单一本机 HTTP 代理。请确认该代理可信。[网络选项与故障排查](docs/cli/contract.md#chatgpt-network)

1. 打开[模型设置](http://localhost:5173/settings/model)，点击 **Sign in with ChatGPT**。浏览器会打开 OpenAI 授权页。没有弹出时点备用链接。
2. 用自己的账号确认授权，回到 PaperTeam 等待 **已连接**。点击 **刷新可用模型**，选中想用的模型。新型号通常只需刷新，标有“在线识别”的型号来自账号返回的配置。信息不全或使用受限时会列出原因。
3. 点击 **测试连接**。看到 **连接正常** 后再保存。测试只发一条固定消息，会使用少量订阅额度。
4. 若要让写作、审稿等所有角色使用同一个模型，勾选 **保存时清除角色单独设置** 再保存。不勾选时，单独设置过的角色保持原模型。独立视觉模型不受影响。
5. 要换账号，点 **更换账号** 并确认。旧会话会先退出。取消新授权后需重新登录。退出后若提示撤销失败，请到 ChatGPT 设置断开原连接。

### 让 Agent 使用 CLI

从仓库根目录另开终端。已安装全局命令时可将 `node cli/dist/index.js` 换成 `paperteam`。普通登录命令会尝试打开浏览器。使用 Agent 时建议运行下面的命令，授权由本人完成。

```powershell
npm --prefix cli run build
node cli/dist/index.js chatgpt login --open --json
node cli/dist/index.js chatgpt status --json
node cli/dist/index.js chatgpt models --json
```

确认列表中有目标型号后，按需测试、保存。下面第二行会清除所有文字角色的单独配置。只想更改默认模型时去掉 `--all-roles`。查看返回的 `effectiveRoles` 确认各角色实际使用的模型。

```powershell
node cli/dist/index.js chatgpt test --model gpt-6.3-astra --json
node cli/dist/index.js chatgpt select --model gpt-6.3-astra --all-roles --json
```

`chatgpt switch` 更换账号，`chatgpt logout` 退出。授权链接不要分享。备份或迁移项目时排除整个 `runtime/pi/agent` 目录。任务提示、稿件片段和工具结果会发送至 OpenAI，请先确认材料权限和[用量](https://chatgpt.com/settings/usage)。请求关闭存储不保证服务端零保留。

### 审稿与稿件命令

见 [CLI 契约](docs/cli/contract.md) 和 node cli/dist/index.js --help。相同请求和输出目录默认恢复原 run，重新审稿使用 --again。--submission 请求全局、引用语义 full 和优先视图，最多 80 节，请检查实际覆盖。已有项目可用 --review-evidence numeric、method 或 both 绑定当前作者确认材料。视觉解读和全部断言核验仍待完成。

本人授权后才使用 chatgpt test --model SLUG，固定连接测试会消耗额度。manuscript 子命令支持 LaTeX ZIP 导入、外审意见、审稿、受控改进、期刊评估、视觉检查、版本比较与恢复、Gate、Draft 和 PDF 下载。作者决定仍须本人完成。egress 查看配置，PAPERTEAM_RESEARCH_EGRESS=deny 只限制集中注入的研究客户端。handoff 从本地审稿 JSON 生成计数摘要。

## 工作原理

```mermaid
flowchart LR
    T["主题 / 研究想法"] --> R["调研与<br/>文献发现"] --> E["证据接地<br/>（只要 verified）"]
    E --> F["可行性评估"] --> O["大纲（确认）"] --> W["分节写作"]
    W --> RV["三路审阅"] --> G{"Quality Gate"}
    G -->|通过| P["编译 → Draft → Final PDF"]
    G -->|未通过| V["修订计划 → 受限改写"] --> RV
```

```mermaid
flowchart LR
    M["已有论文<br/>（PDF / LaTeX）"] --> B["基线编译与审阅"]
    C["审稿意见"] --> S["定向证据补充"]
    B --> PL["修订计划（确认）"] --> SW["受限范围 Writer 补丁"]
    S --> SW
    SW --> PV["补丁校验<br/>（事实 / 引用 / 范围）"]
    PV --> TG["返修任务判定"]
    TG --> PR["分层质量报告（L0–L4）"]
    PR --> D["修订稿 Draft PDF"]
```

关键设计：**流程控制是确定性 TypeScript 代码，不交给 LLM。** 少量专业 Agent
（Researcher / Writer / Reviewer / Citation）跑在进程内 Runtime（[Pi SDK](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)）上，
而编排、校验、门禁都是可以检查与测试的普通代码。详见
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 科研诚实边界

PaperTeam 明确不做这些事：

- **不伪造实验。** 没有真实数据的研究论文停在实验计划处；可行性门禁会阻止
 达不到目标的论文出 Final，除非你知情接受。
- **不伪造引用。** 只有 verified 证据能进写作上下文；参考文献对外部学术库核验。
- **不伪造图表。** 图表由锚定的真实数据集确定性编译；caption 数值声明与数据
  核验，未核验声明需作者确认后才能插入；图表永远不等同于证据。
- **返修成功 ≠ 可投稿。** 意见闭环、确定性守卫、已证实缺陷与 AI 审稿意见分层报告，
  作者决策如实呈现，不会被静默消化；分数与目标期刊层未经独立人类标签校准，只作参考。
- **不静默重写。** 修订是受限范围的补丁；未授权的数值改动与结论升级由代码
  拒绝，不靠提示词自律。

## 隐私与数据

自托管、本地优先：项目、稿件、证据与产物都在你机器的 `projects/` 目录；
API Key 保存在 `~/.paperteam`，不进仓库、不被任何接口回显。**无任何
telemetry。** 你的论文只在你配置的模型 Provider 的 API 调用中离开本机。

## 文档

| 文档 | 内容 |
| --- | --- |
| [上手指南](docs/getting-started.md) | 安装、前置依赖、首次运行、排障 |
| [产品指南](docs/product-guide.md) | 工作台使用：项目、标签页、HITL、修订 |
| [已有论文返修](docs/existing-paper-revision.md) | 审稿意见工作流、返修任务 vs 投稿就绪性 |
| [证据与引用](docs/evidence-and-citations.md) | 检索 → 候选 → 文献 → 证据 → 引用；为什么 Source ≠ Evidence |
| [模型配置](docs/model-configuration.md) | Provider、按角色配模型、自定义 Provider、Key 存储 |
| [系统架构](docs/ARCHITECTURE.md) | 系统设计与架构红线 |
| [开发指南](docs/development.md) | 开发环境、测试层次、仓库结构 |
| [部署](docs/DEPLOYMENT.md) | Docker / 单机 Linux 部署 |
| [Linux 服务器手册](docs/deployment/linux-server.md) | Ubuntu 24.04 自托管（Docker / 原生、docling、备份） |
| [双运行时](docs/deployment/dual-runtime.md) | Windows 本地 + Linux 服务器，各机独立 credentials |
| [项目状态](docs/PROJECT_STATUS.md) | 当前工程状态与里程碑记录 |
| [研究报告索引](docs/research/README.md) | 实验 / 验收 / 审计报告总目录 |
| [API 契约](docs/API_CONTRACT.md) | HTTP API / DTO / SSE 契约 |
| [决策记录](docs/DECISIONS.md) | 架构决策记录（ADR） |

## 项目状态

**Alpha / MVP，持续开发中。** 两条核心工作流（从主题写论文、已有论文返修）
已实现并经真实运行验证：返修工作流完成了 21 次真实运行的可靠性收口，守卫
零误报、零捏造内容泄漏。M12 产品线——目标投稿情报、多模态审查、确定性学术
图表——已功能收口，Windows 真实 GLM 模型调用与 Linux 真实服务器部署
（Docker Compose，容器内 xelatex 图表编译）均验证通过。确定性组件由
3,281 backend + 334 frontend 测试与 CI Docker smoke 覆盖（scripted Agent
runtime——跑测试不需要模型）。M13 最终收口（2026-10-13）：科研事实边界守卫（否定性命题立场、审稿意见非证据、具名实体 / 未知引用 key fail-closed）与 Reviewer 带内复核已落地；真实 Topic → PDF 在生产 Orchestrator 上跑到 Draft 终态——abstract-only 语料不产生正式 Evidence、Final 需全文可得，判 `M13 PARTIAL`（见 docs/research/M13_FINAL_CLOSURE.md）。

当前的诚实限制：视觉审查只覆盖已登记资产（无可抽取资产的 PDF 内嵌图报
skipped）；图表覆盖 = 4 种数据图 + 2 种方法图模板；PDF 重建为文本级 + 受控
图表插入；M12 功能的浏览器 E2E 仍待补；PaperTeam V2.1 工作台与新建论文
界面截图已展示；单用户、无鉴权 / 多租户；
部分决定按设计保留给作者。完整清单见
[docs/PROJECT_STATUS.md](docs/PROJECT_STATUS.md) 与
[docs/product-guide.md](docs/product-guide.md)。

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。欢迎提 Bug 与 issue；请勿在 issue 中
粘贴真实 API Key、未发表论文或保密审稿意见。

## 许可证

[MIT](LICENSE)
