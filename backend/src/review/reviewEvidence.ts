import { readFile } from "node:fs/promises";
import type { ExperimentPackageService } from "../experiments/ExperimentPackageService.js";
import { auditMethodFacts } from "../experiments/methodFacts.js";
import { BusinessError } from "../errors.js";
import type { PaperStore } from "../paper/PaperStore.js";
import type { PaperDocument } from "../paper/types.js";
import { fingerprintJson, sha256Hex } from "../util/hash.js";
import { auditExperimentFacts } from "./experimentFactAudit.js";

export async function selectReviewEvidence(
  projectId: string,
  mode: unknown,
  store: PaperStore,
  experiments: ExperimentPackageService,
  document: PaperDocument | null,
) {
  if (mode !== "numeric" && mode !== "method" && mode !== "both")
    throw new BusinessError(
      "INVALID_REQUEST",
      "reviewEvidence 只能是 numeric / method / both",
    );
  if (
    !document ||
    sha256Hex(await readFile(store.sourcePath(projectId))) !== document.sha256
  )
    throw new BusinessError(
      "INVALID_REQUEST",
      "PDF 与解析版本不一致，请重新导入",
    );
  const numeric =
    mode === "method" ? null : await experiments.activeSnapshotState(projectId);
  const method =
    mode === "numeric" ? null : await experiments.methodFactState(projectId);
  if (
    (mode !== "method" && numeric?.status !== "valid") ||
    (mode !== "numeric" && method?.status !== "valid")
  )
    throw new BusinessError(
      "INVALID_REQUEST",
      "所选快照或方法事实不存在、已过期或未确认。请先由作者核对，或取消实验核查。",
    );
  const binding = {
    mode,
    projectId,
    sha256: document.sha256,
    chunksHash: fingerprintJson(document.chunks),
    numeric: numeric && {
      id: numeric.snapshot.snapshotId,
      hash: numeric.snapshot.contentHash,
    },
    method:
      method?.status === "valid"
        ? { id: method.sheet.sheetId, hash: method.sheet.contentHash }
        : null,
  };
  return { binding, document, numeric, method };
}

export async function reconcileReviewEvidence(
  projectId: string,
  runId: string,
  expected: unknown,
  store: PaperStore,
  experiments: ExperimentPackageService,
  document: PaperDocument | null,
) {
  if (expected === undefined)
    return {
      status: "not_requested",
      reason: "未选择实验事实，仅审阅稿件文本",
    };
  const selected = await selectReviewEvidence(
    projectId,
    (expected as { mode: unknown }).mode,
    store,
    experiments,
    document,
  );
  if (fingerprintJson(selected.binding) !== fingerprintJson(expected))
    throw new BusinessError(
      "INVALID_REQUEST",
      "审稿期间稿件或事实版本变化，拒绝混用",
    );
  const texts = selected.document.chunks
    .filter((c) => c.sectionId !== selected.document.referencesSectionId)
    .flatMap((c) => {
      const escape = (text: string) => text.replaceAll("%", "\\%");
      return c.units?.length
        ? c.units.map((u) => ({
            file: "p" + u.page + "/" + c.chunkId + "@" + u.start + "-" + u.end,
            content: escape(c.text.slice(u.start, u.end)),
          }))
        : [
            {
              file: "p" + c.pageStart + "-" + c.pageEnd + "/" + c.chunkId,
              content: escape(c.text),
            },
          ];
    });
  const numeric = selected.numeric
    ? auditExperimentFacts(
        texts,
        selected.numeric.snapshot,
        selected.numeric.status,
      )
    : null;
  const method = selected.method
    ? auditMethodFacts(texts, selected.method, {
        stage: "pdf-review",
        metricKeys: selected.numeric?.snapshot.facts.map((f) => f.metricKey),
      })
    : null;
  return {
    status: "partial",
    runId,
    binding: selected.binding,
    bindingHash: fingerprintJson({ runId, ...selected.binding }),
    scope:
      "仅核查可识别的对比幅度、方法参数及组件。水平值、协议归属、跨块推理与视觉内容未全面核验。未命中不表示通过。",
    textUnits: texts.length,
    numeric,
    method,
  };
}
