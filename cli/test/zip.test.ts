import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { buildDeterministicZip, crc32, type ZipInputEntry } from "../src/zip.js";

/** 极简 ZIP 读取（校验用）：EOCD → central directory → 本地头 → 数据 */
function readZipEntries(zip: Buffer): Map<string, Buffer> {
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let eocd = -1;
  for (let i = zip.length - 22; i >= 0; i -= 1) {
    if (zip.subarray(i, i + 4).equals(eocdSig)) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("EOCD not found");
  const entryCount = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) throw new Error("central dir signature mismatch");
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const uncompressedSize = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    // 本地头
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error("local header signature mismatch");
    const localNameLength = zip.readUInt16LE(localOffset + 26);
    const localExtraLength = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const payload = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 0 ? payload : inflateRawSync(payload);
    if (data.length !== uncompressedSize) throw new Error(`size mismatch for ${name}`);
    if (crc32(data) !== crc) throw new Error(`CRC mismatch for ${name}`);
    if ((flags & 0x0800) === 0) throw new Error(`UTF-8 flag missing for ${name}`);
    entries.set(name, data);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

describe("buildDeterministicZip", () => {
  const entries: ZipInputEntry[] = [
    { path: "results/main-results.csv", data: Buffer.from("metric,value\nmota,72.3\n", "utf8") },
    { path: "results/消融实验.xlsx", data: Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]) },
    { path: "metrics.json", data: Buffer.from(JSON.stringify({ idfp: 1145 }), "utf8") },
  ];

  it("同输入恒同字节（确定性 → 同 packageId 幂等）", () => {
    const first = buildDeterministicZip(entries);
    const second = buildDeterministicZip([...entries].reverse());
    expect(first.equals(second)).toBe(true);
  });

  it("条目可读回且字节一致（CRC / 大小 / UTF-8 flag）", () => {
    const zip = buildDeterministicZip(entries);
    const read = readZipEntries(zip);
    expect(read.size).toBe(3);
    expect(read.get("results/main-results.csv")!.toString("utf8")).toBe("metric,value\nmota,72.3\n");
    expect(read.get("results/消融实验.xlsx")!.equals(entries[1]!.data)).toBe(true);
    expect(read.get("metrics.json")!.toString("utf8")).toContain("1145");
  });

  it("大文件走 deflate（压缩生效），已压缩数据退化为 store", () => {
    const big = Buffer.alloc(100_000, 0x61);
    const zip = buildDeterministicZip([{ path: "big.txt", data: big }, ...entries]);
    expect(readZipEntries(zip).get("big.txt")!.length).toBe(100_000);
    expect(zip.length).toBeLessThan(big.length);
    const alreadyCompressed = buildDeterministicZip([{ path: "x.xlsx", data: entries[1]!.data.subarray(0, 8) }]);
    expect(readZipEntries(alreadyCompressed).get("x.xlsx")!.length).toBe(8);
  });

  it("非法路径（../、绝对、反斜杠、超深）拒绝", () => {
    expect(() => buildDeterministicZip([{ path: "../escape.txt", data: Buffer.from("x") }])).toThrow();
    expect(() => buildDeterministicZip([{ path: "/abs.txt", data: Buffer.from("x") }])).toThrow();
    expect(() => buildDeterministicZip([{ path: "back\\slash.txt", data: Buffer.from("x") }])).toThrow();
    expect(() =>
      buildDeterministicZip([{ path: Array.from({ length: 17 }, (_, i) => `d${i}`).join("/") + "/f.txt", data: Buffer.from("x") }]),
    ).toThrow();
  });

  it("NFC 大小写不敏感重复路径拒绝；空包拒绝", () => {
    expect(() =>
      buildDeterministicZip([
        { path: "A.csv", data: Buffer.from("x") },
        { path: "a.csv", data: Buffer.from("y") },
      ]),
    ).toThrow(/重复/);
    expect(() => buildDeterministicZip([])).toThrow(/不含文件/);
  });
});
