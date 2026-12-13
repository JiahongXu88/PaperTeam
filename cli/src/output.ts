/**
 * 输出契约实现（docs/cli/contract.md §3）。
 *
 * --json 模式：stdout 有且仅有一个完整 JSON 对象；一切诊断走 stderr；
 * 任何路径都写入实际绝对路径。非 JSON 模式：人读输出走 stdout / stderr。
 */

export interface JsonErrorShape {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

export interface JsonEnvelope {
  readonly schemaVersion: "1";
  readonly command: string;
  readonly ok: boolean;
  readonly error: JsonErrorShape | null;
  [key: string]: unknown;
}

export interface Reporter {
  readonly json: boolean;
  /** 人读信息（非 JSON 模式 → stdout；JSON 模式丢弃） */
  info(text: string): void;
  /** 诊断 / 进度（始终 stderr，单行） */
  diag(text: string): void;
}

export function createReporter(json: boolean, streams?: { out?: NodeJS.WriteStream; err?: NodeJS.WriteStream }): Reporter {
  const out = streams?.out ?? process.stdout;
  const err = streams?.err ?? process.stderr;
  return {
    json,
    info(text) {
      if (!json) {
        out.write(`${text}\n`);
      }
    },
    diag(text) {
      err.write(`${text}\n`);
    },
  };
}

/** 唯一的 stdout JSON 写入点：保证 --json 模式 stdout 仅一个对象 */
export function emitJsonResult(result: JsonEnvelope, stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(`${JSON.stringify(result)}\n`);
}

export function buildOk(command: string, fields: Record<string, unknown>): JsonEnvelope {
  return { schemaVersion: "1", command, ok: true, error: null, ...fields };
}

export function buildError(
  command: string,
  error: { code: string; message: string; hint?: string },
  fields: Record<string, unknown> = {},
): JsonEnvelope {
  return {
    schemaVersion: "1",
    command,
    ok: false,
    error: { code: error.code, message: error.message, ...(error.hint !== undefined ? { hint: error.hint } : {}) },
    ...fields,
  };
}
