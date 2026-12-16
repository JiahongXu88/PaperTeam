#!/usr/bin/env python3
"""PaperTeam PDF 解析工具。

由 backend/src/paper/PdfParser.ts 经 child_process.execFile 调用（无 shell）。
协议：stdin 无输入；argv[1] = PDF 绝对路径；stdout 的最后一行是单个 JSON 对象；
日志 / 告警走 stderr。stdout 强制 UTF-8（Windows GBK 控制台兼容）。

职责边界（刻意保持薄）：
  Python = 原始提取：页文本块、块内每一行的版面几何（bbox / 字号 / 字体标记 / 基线 /
           数学字体占比 / 上下标区间）、TOC 及其跳转锚点、页面尺寸。
           只做「忠实观测」——行 bbox / 字号 / 上下标区间都来自 PDF 文本层的几何事实，
           不做任何语义判断（页眉识别、标题 / 摘要组装、章节归属、段落重组都在 Node 侧：
           backend/src/paper/layoutAnalysis.ts，可单测、确定性）。
  Node   = 领域组装：标题 / 摘要、section/chunk 划分、ID、质量评级、持久化。

兼容字段：title / abstract / pdfPath 仍由本脚本按旧启发式给出（研究脚本直接消费本
协议时沿用）；Node 侧在有版面几何时会用版面证据重新组装标题 / 摘要。

几何坐标系：pymupdf 文本提取返回的是**未旋转页**的左上角原点坐标（page.rotation
不为 0 时亦然），pageSizes 给出的宽高与之同一坐标系。TOC 锚点统一换算到该坐标系：
显式跳转（LINK_GOTO）已是左上角原点；命名目标（hyperref 的 section.N 等）存的是
PDF 用户空间（左下角原点），经 transformation_matrix 与 derotation_matrix 换算。

stdout 隔离：MuPDF 的 C 层会把 "MuPDF error: syntax error ..." 一类告警直接写到
进程 fd 1（不经 Python 的 sys.stdout），Word/WPS 生成的中文 PDF 几乎必然触发。
因此解析期间把 fd 1 重定向到 fd 2，最终 JSON 经保留的原始 stdout 句柄写出。
"""

import json
import os
import re
import sys

MAX_BLOCKS = 20000          # 防御性上限（超大 PDF）
MAX_TEXT_CHARS = 2_000_000  # 提取总字符上限
MAX_WARNING_CHARS = 400     # 进 notes 的 MuPDF 告警摘要上限

# 数学专用字体（Computer Modern 数学族 / AMS 符号 / MathTime / 数学 OpenType）。
# CMR 不在内：它既是数学模式里的数字 / 算子字体，也是英文正文的罗马字体。
MATH_FONT = re.compile(
    r"^(?:CMMI|CMSY|CMEX|MSAM|MSBM|CMBSY|RSFS|WASY|MTMI|MTSY|MTEx|Euclid|Symbol"
    r"|txsy|txmi|txex|ntsy|ntmi|ntex|nsymsy|msam|msbm|wasy|rsfs"
    r"|STIXMath|XITSMath|LMMath|[A-Za-z]*Math)",
    re.IGNORECASE,
)
SUBSET_PREFIX = re.compile(r"^[A-Z]{6}\+")
SCRIPT_SIZE_RATIO = 0.82   # 相对行主字号：≤ 该比例才算脚本级字号
SUPER_RAISE_RATIO = 0.15   # 基线上移 ≥ 主字号 × 该比例 → 上标
SUB_DROP_RATIO = 0.10      # 基线下移 ≥ 主字号 × 该比例 → 下标
SEGMENT_GAP_RATIO = 1.0    # 行内相邻 span 的水平间隙 ≥ 字号 × 该比例 → 拆成片段


def main() -> int:
    protocol_out = os.fdopen(os.dup(1), "w", encoding="utf-8", closefd=True)
    # 解析期间任何写到 fd 1 的内容（含 C 层）都改道 stderr
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    def emit(payload: dict) -> None:
        protocol_out.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
        protocol_out.write("\n")
        protocol_out.flush()

    if len(sys.argv) != 2:
        emit({"ok": False, "code": "usage", "error": "用法: parse_paper_pdf.py <pdf-path>"})
        return 2
    pdf_path = sys.argv[1]
    try:
        import pymupdf  # noqa: PLC0415（延迟导入：依赖缺失时输出结构化错误而非 traceback）
    except ImportError:
        emit(
            {
                "ok": False,
                "code": "dependency_missing",
                "error": "pymupdf 未安装（PaperTeam PDF 解析依赖 pymupdf>=1.24，请运行: pip install pymupdf）",
            }
        )
        return 3

    # MuPDF 告警不再直接打印；统一收集进 notes（对损坏 PDF 的诊断仍可见）
    try:
        pymupdf.TOOLS.mupdf_display_errors(False)
        pymupdf.TOOLS.mupdf_display_warnings(False)
    except Exception:  # noqa: BLE001（旧版本无此 API 时退回 fd 重定向兜底）
        pass

    try:
        doc = pymupdf.open(pdf_path)
    except Exception as exc:  # noqa: BLE001（任何打开失败都收敛为结构化错误）
        emit({"ok": False, "code": "open_failed", "error": f"无法打开 PDF：{exc}"})
        return 4

    try:
        result = extract(doc, pdf_path, pymupdf, getattr(pymupdf, "__version__", "unknown"))
        warnings = collect_mupdf_warnings(pymupdf)
        if warnings:
            result["notes"].append(f"MuPDF 告警：{warnings}")
        emit(result)
        return 0
    except Exception as exc:  # noqa: BLE001
        emit({"ok": False, "code": "extract_failed", "error": f"解析失败：{exc}"})
        return 5


def collect_mupdf_warnings(pymupdf) -> str:
    try:
        text = pymupdf.TOOLS.mupdf_warnings(reset=True)
    except Exception:  # noqa: BLE001
        return ""
    text = " | ".join(line.strip() for line in str(text or "").splitlines() if line.strip())
    if len(text) > MAX_WARNING_CHARS:
        text = text[:MAX_WARNING_CHARS] + "…"
    return text


def _round(value: float) -> float:
    return round(float(value), 2)


def text_flags(pymupdf) -> int:
    """get_text("dict") 的提取标志：dict 模式的默认值，只去掉 TEXT_PRESERVE_IMAGES。

    - 去图片：默认值会把每页嵌入图片的数据一并抽出（图片多的论文每页要多花约 0.2 s，
      只为首页找题名时无所谓，逐页取行几何时不能这样）。文本行用不到图片。
    - 其余位必须保持库的默认值（与 "blocks" 模式相同）：其中有「未知 Unicode 用 CID
      表示」一位，漏掉它时映射损坏的嵌入字体会整片变成 U+FFFD。
    不手写数值：这些常量在不同版本里取值不同，按名字从库的默认值里减。
    """
    return int(pymupdf.TEXTFLAGS_DICT) & ~int(pymupdf.TEXT_PRESERVE_IMAGES)


def extract(doc, pdf_path: str, pymupdf, parser_version: str) -> dict:
    page_count = doc.page_count
    notes = []

    # ---- 页文本块 + 行级版面几何（Node 侧版面分析与 chunk provenance 的单位） ----
    page_sizes = []
    blocks = []
    total_chars = 0
    truncated = False
    first_page = None
    for page_index in range(page_count):
        page = doc[page_index]
        page_number = page_index + 1
        unrotated = page.rect * page.derotation_matrix
        page_sizes.append({"w": _round(abs(unrotated.width)), "h": _round(abs(unrotated.height))})
        try:
            data = page.get_text("dict", flags=text_flags(pymupdf))
        except Exception as exc:  # noqa: BLE001（单页提取失败如实记录，不拖垮整份文档）
            notes.append(f"第 {page_number} 页文本提取失败：{str(exc)[:120]}")
            continue
        if page_index == 0:
            first_page = data
        for raw in data.get("blocks", []):
            # dict block：type 0 = 文本（含 lines/spans），type 1 = 图像（不进正文）
            if raw.get("type") != 0:
                continue
            lines = [line for line in extract_lines(raw.get("lines", [])) if line["t"] != ""]
            if not lines:
                continue
            text = normalize_block_text("\n".join(line["t"] for line in lines))
            if text == "":
                continue
            x0 = min(line["b"][0] for line in lines)
            y0 = min(line["b"][1] for line in lines)
            x1 = max(line["b"][2] for line in lines)
            y1 = max(line["b"][3] for line in lines)
            blocks.append(
                {
                    "page": page_number,
                    "text": text,
                    "bbox": [_round(x0), _round(y0), _round(x1), _round(y1)],
                    "lines": lines,
                }
            )
            total_chars += len(text)
            if len(blocks) >= MAX_BLOCKS or total_chars >= MAX_TEXT_CHARS:
                truncated = True
                break
        if truncated:
            notes.append(f"达到提取上限（blocks={len(blocks)}），后续内容截断")
            break

    # ---- TOC（存在则作为 section 结构的权威来源）+ 每条书签的跳转锚点 ----
    toc = []
    anchors = []
    for entry in doc.get_toc(simple=False):
        toc.append([entry[0], str(entry[1]), int(entry[2])])
        anchors.append(toc_anchor(pymupdf, doc, entry, page_count))

    # ---- 标题 / 摘要：旧启发式（兼容字段；有版面几何时 Node 侧会重新组装） ----
    # 元数据 > 首页最大字号行（复用上面已取到的首页数据，不再重复提取）
    metadata_title = (doc.metadata or {}).get("title", "") or ""
    title = metadata_title.strip() if plausible_title(metadata_title.strip()) else largest_font_line(first_page)

    abstract = extract_abstract(blocks)

    if not toc:
        notes.append("PDF 无 TOC outline；section 结构将退化为标题正则识别")
    if doc.is_encrypted:
        notes.append("PDF 带加密标记（pymupdf 已按空密码打开，内容可能不完整）")

    return {
        "ok": True,
        "parser": {"id": "pymupdf", "version": parser_version},
        "pdfPath": pdf_path,
        "pageCount": page_count,
        "pageSizes": page_sizes,
        "title": title,
        "abstract": abstract,
        "toc": toc,
        "tocAnchors": anchors,
        "blocks": blocks,
        "totalChars": total_chars,
        "notes": notes,
    }


def extract_lines(raw_lines) -> list:
    """dict line → {t, b, s, f, m[, o, sc, seg, rot]}（全部是文本层几何事实）。

    t 行文本；b 行 bbox；s 行主字号（按字符数加权的众数）；f 主字号 span 的字体标记
    （bit 4 = 粗体）；m 数学专用字体字符占比；o 主字号 span 的基线原点；
    sc 上下标区间 [[起, 止, 1|-1], …]；seg 行内被大间隙拆开的片段 [[x0, x1, 文本], …]；
    rot 非水平书写方向（竖排 / 旋转文字）。
    """
    out = []
    for line in raw_lines:
        spans = [span for span in line.get("spans", []) if span.get("text", "") != ""]
        if not spans:
            continue
        text = "".join(span["text"] for span in spans)
        # 行主字号：按字符数加权取众数（表格里混排字号时以内容为准）
        weights = {}
        for span in spans:
            key = round(float(span.get("size", 0) or 0), 1)
            weights[key] = weights.get(key, 0) + len(span["text"])
        size = max(weights, key=lambda key: (weights[key], key))
        dominant = [span for span in spans if round(float(span.get("size", 0) or 0), 1) == size]
        dominant = [span for span in dominant if span.get("text", "").strip() != ""] or dominant
        # 基线基准 = 主字号 span 的基线（按可见字符数取众数）。不能用行首 / 最长 span 的原点：
        # pymupdf 会把下标与它后面的正文合并在同一行，空格 span 的原点又落在下标基线上，
        # 以它为基准会把行首真正的下标当成正文、把正文降成下标。
        baselines = {}
        for span in dominant:
            span_origin = span.get("origin") or (0, 0)
            key = round(float(span_origin[1]))
            baselines[key] = baselines.get(key, 0) + len(span["text"].strip())
        base_y = float(max(baselines, key=lambda key: (baselines[key], key))) if baselines else 0.0
        lead = max(dominant, key=lambda span: len(span["text"].strip()))
        flags = int(lead.get("flags", 0) or 0)
        origin = (float((lead.get("origin") or (0, 0))[0]), base_y)
        math_chars = 0
        visible = 0
        scripts = []
        segments = []
        offset = 0
        previous_x1 = None
        for span in spans:
            length = len(span["text"])
            span_size = float(span.get("size", 0) or 0)
            span_origin = span.get("origin") or (0, base_y)
            non_space = len(span["text"].strip())
            if non_space == 0:
                offset += length
                continue
            visible += non_space
            font_name = SUBSET_PREFIX.sub("", str(span.get("font", "")))
            if MATH_FONT.match(font_name):
                math_chars += non_space
            kind = 0
            if size > 0 and span_size <= size * SCRIPT_SIZE_RATIO:
                delta = float(span_origin[1]) - base_y
                if delta <= -size * SUPER_RAISE_RATIO:
                    kind = 1
                elif delta >= size * SUB_DROP_RATIO:
                    kind = -1
            if kind != 0:
                if scripts and scripts[-1][2] == kind and scripts[-1][1] == offset:
                    scripts[-1][1] = offset + length
                else:
                    scripts.append([offset, offset + length, kind])
            box = span.get("bbox")
            x0, x1 = (float(box[0]), float(box[2])) if box else (None, None)
            if x0 is not None and x1 is not None:
                if previous_x1 is not None and x0 - previous_x1 >= size * SEGMENT_GAP_RATIO:
                    segments.append([])
                if not segments:
                    segments.append([])
                segments[-1].append([x0, x1, span["text"]])
                previous_x1 = x1
            offset += length
        entry = {
            "t": text,
            "b": [_round(value) for value in line["bbox"]],
            "s": round(float(size), 2),
            "f": flags,
        }
        if math_chars > 0 and visible > 0:
            entry["m"] = round(math_chars / visible, 3)
        entry["o"] = [_round(float(origin[0])), _round(float(origin[1]))]
        if scripts:
            entry["sc"] = scripts
        if len(segments) > 1:
            entry["seg"] = [
                [_round(min(part[0] for part in group)), _round(max(part[1] for part in group)), "".join(part[2] for part in group)]
                for group in segments
            ]
        direction = line.get("dir") or (1, 0)
        if abs(float(direction[0]) - 1) > 0.02 or abs(float(direction[1])) > 0.02:
            entry["rot"] = 1
        out.append(entry)
    return out


def toc_anchor(pymupdf, doc, entry, page_count: int):
    """TOC 条目 → 目标位置 {page, x, y}（未旋转页、左上角原点）；无法解析 → None。"""
    dest = entry[3] if len(entry) > 3 else None
    if not isinstance(dest, dict):
        return None
    page_number = int(entry[2])
    if not (1 <= page_number <= page_count):
        return None
    target = dest.get("to")
    if not hasattr(target, "x") or not hasattr(target, "y"):
        return None
    kind = dest.get("kind")
    page = doc[page_number - 1]
    try:
        if kind == 4:  # LINK_NAMED：PDF 用户空间坐标（左下角原点）
            point = pymupdf.Point(target.x, target.y) * page.transformation_matrix * page.derotation_matrix
        elif kind in (1, 5):  # LINK_GOTO / LINK_GOTOR：已是 MuPDF 左上角坐标
            point = pymupdf.Point(target.x, target.y) * page.derotation_matrix
        else:
            return None
    except Exception:  # noqa: BLE001
        return None
    if not (point.x == point.x and point.y == point.y):  # NaN 防御
        return None
    return {"page": page_number, "x": _round(point.x), "y": _round(point.y)}


def normalize_block_text(text: str) -> str:
    # 统一换行符、去首尾空白；块内换行保留（行边界信息交给 Node 侧使用）
    return text.replace("\r\n", "\n").replace("\r", "\n").strip()


def largest_font_line(first_page) -> str:
    """首页最大字号的文本行（论文标题的稳定信号；没有数据 / 失败返回空串）。

    first_page 是 extract 里已经取到的首页 get_text("dict") 结果（同一份文本，不重复提取）。
    """
    if not first_page:
        return ""
    best_size, best_text = 0.0, ""
    for block in first_page.get("blocks", []):
        for line in block.get("lines", []):
            line_text = "".join(span.get("text", "") for span in line.get("spans", []))
            size = max((span.get("size", 0) for span in line.get("spans", [])), default=0)
            clean = line_text.strip()
            if not plausible_title(clean):
                continue
            if size > best_size and 3 <= len(clean) <= 200:
                best_size, best_text = size, clean
    return best_text


def plausible_title(text: str) -> bool:
    """标题候选过滤：排除页码、arXiv 侧边水印、邮箱行、Word 默认元数据等噪声。"""
    if len(text) < 3 or text.isdigit() or "@" in text:
        return False
    lowered = text.lower()
    if lowered.startswith("arxiv:") or "arxiv:" in lowered[:12]:
        return False
    # Word / WPS 常把文件名或占位字串写进 metadata title
    if lowered in {"untitled", "microsoft word", "document"} or lowered.endswith((".doc", ".docx", ".tex")):
        return False
    return True


def extract_abstract(blocks) -> str:
    """首页 Abstract / 摘要 标记后的首段文本（best-effort，找不到返回空串）。"""
    for index, block in enumerate(blocks):
        if block["page"] != 1:
            continue
        text = block["text"]
        stripped = text.strip()
        lowered = stripped.lower()
        # 常见形态：独立 "Abstract"/"摘要" 行，或 "Abstract—..." / "摘要：..." 行内前缀
        if lowered in ("abstract", "摘要", "摘  要", "摘 要") and index + 1 < len(blocks):
            return blocks[index + 1]["text"][:3000]
        for prefix in ("abstract—", "abstract:", "abstract ", "摘要：", "摘要:", "摘要 "):
            if lowered.startswith(prefix) and len(stripped) > len(prefix) + 40:
                return stripped[len(prefix):].strip()[:3000]
    return ""


if __name__ == "__main__":
    sys.exit(main())
