/**
 * 极简参数解析器（无第三方依赖）。
 *
 * 支持：`--flag`（布尔）、`--flag value`、`--flag=value`、位置参数。
 * 规则：同一 flag 重复出现 = 参数错误（避免 --out 双写等歧义）；未知 flag
 * 由各命令自行校验（全局 flag 在这里白名单放行）。
 */

import { usageError } from "./errors.js";

export interface ParsedArgs {
  /** 位置参数（命令名已由调度层消费；这里只含命令后剩余位置参数） */
  readonly positionals: readonly string[];
  /** flag 名（不含 --）→ 字符串值或 true（布尔 flag） */
  readonly flags: ReadonlyMap<string, string | true>;
}

/** 所有命令都接受的连接性 flag（调度层消费） */
const GLOBAL_FLAGS: ReadonlySet<string> = new Set(["base-url", "json", "help", "version"]);

export function parseArgs(argv: readonly string[], knownFlags: ReadonlySet<string>): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const name = (equals === -1 ? token.slice(2) : token.slice(2, equals)).trim();
      if (name === "") {
        throw usageError(`无效参数："${token}"`);
      }
      if (!GLOBAL_FLAGS.has(name) && !knownFlags.has(name)) {
        throw usageError(`未知参数 --${name}`, "运行 paperteam --help 查看可用参数");
      }
      if (flags.has(name)) {
        throw usageError(`参数 --${name} 重复出现`);
      }
      if (equals !== -1) {
        const value = token.slice(equals + 1);
        flags.set(name, value);
        continue;
      }
      // 布尔 flag 后跟一个不以 -- 开头的 token 且 flag 需要值 → 消费为值
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--") && needsValue(name, knownFlags, GLOBAL_FLAGS)) {
        flags.set(name, next);
        index += 1;
        continue;
      }
      flags.set(name, true);
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "base-url",
  "out",
  "project",
  "run",
  "timeout",
  "citation-semantic-mode",
  "review-evidence",
  "global-review-mode",
  "package",
  "path",
  "model",
  "role",
  "group-id",
  "reason",
  "note",
  "method-version",
  "facts-file",
  "exclude",
  "include",
  "groups",
  "scopes",
  "max-bytes",
]);

function needsValue(name: string, knownFlags: ReadonlySet<string>, globalFlags: ReadonlySet<string>): boolean {
  if (VALUE_FLAGS.has(name)) {
    return true;
  }
  void knownFlags;
  void globalFlags;
  return false;
}

/** 读取字符串值 flag（布尔出现 = 参数错误） */
export function requireStringFlag(flags: ReadonlyMap<string, string | true>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value === true) {
    throw usageError(`缺少参数 --${name} <value>`);
  }
  if (value.trim() === "") {
    throw usageError(`参数 --${name} 不能为空`);
  }
  return value;
}

export function optionalStringFlag(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) {
    return undefined;
  }
  if (value === true) {
    throw usageError(`参数 --${name} 需要一个值（--${name} <value>）`);
  }
  if (value.trim() === "") {
    throw usageError(`参数 --${name} 不能为空`);
  }
  return value;
}

/** 逗号分隔的多值 flag（--exclude a,b,c） */
export function optionalListFlag(flags: ReadonlyMap<string, string | true>, name: string): string[] | undefined {
  const value = optionalStringFlag(flags, name);
  if (value === undefined) {
    return undefined;
  }
  const items = value.split(",").map((item) => item.trim()).filter((item) => item !== "");
  if (items.length === 0) {
    throw usageError(`参数 --${name} 至少需要一个非空条目`);
  }
  return items;
}

export function optionalEnumFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
  allowed: readonly string[],
): string | undefined {
  const value = optionalStringFlag(flags, name);
  if (value === undefined) {
    return undefined;
  }
  if (!allowed.includes(value)) {
    throw usageError(`参数 --${name} 只能是 ${allowed.join(" | ")}`, `当前值："${value}"`);
  }
  return value;
}

export function hasFlag(flags: ReadonlyMap<string, string | true>, name: string): boolean {
  return flags.get(name) === true;
}

/** 正整数 flag（秒数等） */
export function optionalPositiveIntFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
): number | undefined {
  const value = optionalStringFlag(flags, name);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== value.trim()) {
    throw usageError(`参数 --${name} 必须是正整数`, `当前值："${value}"`);
  }
  return parsed;
}
