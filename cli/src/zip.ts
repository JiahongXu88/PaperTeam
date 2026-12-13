/**
 * 确定性 ZIP 写入器（M18.2 实验目录导入；仅 Node 内置 zlib，无第三方依赖）。
 *
 * 约束对齐后端 `backend/src/experiments/archive.ts`（visitArchive 校验）：
 * - 路径：POSIX 分隔符、无 `..`/`.`/绝对路径、深度 ≤16、长度 ≤512、
 *   NFC 归一后大小写不敏感去重；
 * - 文件名 bit 11（0x0800）置位 → yauzl 按 UTF-8 解码（中文名必需）；
 * - external attrs = 0o100644 << 16（常规文件；不允许符号链接条目）；
 * - CRC32 / 压缩大小 / 原始大小逐条一致；deflate 压缩（method 8），
 *   压缩不占优时退化为 store（method 0）；
 * - 固定 DOS 时间戳 → 同一输入恒同字节（同一目录重复导入 → 同 packageId 幂等）。
 */

import { deflateRawSync } from "node:zlib";

export interface ZipInputEntry {
  /** POSIX 风格相对路径（调用方保证已归一） */
  readonly path: string;
  readonly data: Buffer;
}

export interface ZipLimits {
  readonly archiveBytes: number;
}

/** 与后端 PACKAGE_LIMITS 对齐（16 MiB 包 / 20 MiB 单文件 / 2000 条 / 16 层 / 512 路径长） */
export const ZIP_LIMITS = {
  archiveBytes: 16 * 1024 * 1024,
  fileBytes: 20 * 1024 * 1024,
  entries: 2000,
  depth: 16,
  pathLength: 512,
} as const;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

export function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/** 固定时间戳（2026-01-01 00:00:00 DOS 字段）——确定性 ZIP 的关键 */
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** 校验路径合法性（与后端 safePath 同口径；不合法直接抛错，不静默改名） */
export function assertZipPath(path: string): void {
  if (!path || path.includes("\\") || path.includes("\0") || path.startsWith("/")) {
    throw new Error(`非法 ZIP 路径：${path.slice(0, 160)}`);
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || segment.trim() !== segment)) {
    throw new Error(`非法 ZIP 路径（穿越或非规范）：${path.slice(0, 160)}`);
  }
  if (segments.length > ZIP_LIMITS.depth) {
    throw new Error(`路径层级超过 ${ZIP_LIMITS.depth}：${path.slice(0, 160)}`);
  }
  if (path.length > ZIP_LIMITS.pathLength) {
    throw new Error(`路径长度超过 ${ZIP_LIMITS.pathLength}：${path.slice(0, 160)}`);
  }
  if (Array.from(path).some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    throw new Error(`路径含控制字符：${path.slice(0, 160)}`);
  }
}

export function buildDeterministicZip(entries: readonly ZipInputEntry[], limits: ZipLimits = { archiveBytes: ZIP_LIMITS.archiveBytes }): Buffer {
  // 排序（UTF-16 码元序）+ NFC 大小写不敏感去重 —— 与后端校验同口径
  const seen = new Set<string>();
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const entry of sorted) {
    assertZipPath(entry.path);
    if (entry.data.length > ZIP_LIMITS.fileBytes) {
      throw new Error(`单文件超过 20 MiB：${entry.path}`);
    }
    const key = entry.path.toLocaleLowerCase("en-US").normalize("NFC");
    if (seen.has(key)) {
      throw new Error(`路径重复（Unicode/大小写冲突）：${entry.path}`);
    }
    seen.add(key);
  }
  if (sorted.length === 0) {
    throw new Error("ZIP 不含文件（没有可导入的实验材料）");
  }
  if (sorted.length > ZIP_LIMITS.entries) {
    throw new Error(`文件数量超过 ${ZIP_LIMITS.entries}`);
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.path, "utf8");
    const crc = crc32(entry.data);
    let method = 8;
    let payload: Buffer = deflateRawSync(entry.data, { level: 9 });
    if (payload.length >= entry.data.length) {
      method = 0;
      payload = entry.data;
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: UTF-8 filename
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // version made by (UNIX, ZIP 3.0)
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attrs: regular file 0644（<<16 超 2^31 需 >>>0）
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // comment length

  const zip = Buffer.concat([...localParts, centralDirectory, end]);
  if (zip.length > limits.archiveBytes) {
    throw new Error(
      `ZIP 超过 16 MiB 上限（${(zip.length / 1024 / 1024).toFixed(1)} MiB）；请缩小导入范围（拆分目录或移除大文件）`,
    );
  }
  return zip;
}
