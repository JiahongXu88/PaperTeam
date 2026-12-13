import { describe, expect, it } from "vitest";

import { parseArgs, optionalEnumFlag, optionalPositiveIntFlag, requireStringFlag } from "../src/args.js";
import { CliError } from "../src/errors.js";

describe("parseArgs", () => {
  it("解析 --flag value、--flag=value、布尔 flag 与位置参数", () => {
    const parsed = parseArgs(["a.pdf", "--out", "D:/dir with space", "--json", "--timeout=30"], new Set(["out", "timeout"]));
    expect(parsed.positionals).toEqual(["a.pdf"]);
    expect(parsed.flags.get("out")).toBe("D:/dir with space");
    expect(parsed.flags.get("json")).toBe(true);
    expect(parsed.flags.get("timeout")).toBe("30");
  });

  it("布尔 flag 后跟位置参数不被吞掉", () => {
    const parsed = parseArgs(["--wait", "paper.pdf"], new Set(["wait"]));
    expect(parsed.flags.get("wait")).toBe(true);
    expect(parsed.positionals).toEqual(["paper.pdf"]);
  });

  it("未知 flag → USAGE；重复 flag → USAGE", () => {
    expect(() => parseArgs(["--nope"], new Set())).toThrow(CliError);
    expect(() => parseArgs(["--out", "a", "--out", "b"], new Set(["out"]))).toThrow(CliError);
  });

  it("-- 终止符后全部视为位置参数", () => {
    const parsed = parseArgs(["--", "--weird-name.pdf"], new Set());
    expect(parsed.positionals).toEqual(["--weird-name.pdf"]);
  });

  it("中文 / 空格路径值原样保留", () => {
    const parsed = parseArgs(["--out", "D:\\论文 审稿 目录"], new Set(["out"]));
    expect(parsed.flags.get("out")).toBe("D:\\论文 审稿 目录");
  });

  it("枚举值 flag 的值不被吞成位置参数（回归：--global-review-mode on 曾把 on 当位置参数）", () => {
    const parsed = parseArgs(
      ["paper.pdf", "--out", "o", "--global-review-mode", "on", "--citation-semantic-mode", "full"],
      new Set(["out", "global-review-mode", "citation-semantic-mode"]),
    );
    expect(parsed.positionals).toEqual(["paper.pdf"]);
    expect(parsed.flags.get("global-review-mode")).toBe("on");
    expect(parsed.flags.get("citation-semantic-mode")).toBe("full");
  });
});

describe("flag 读取", () => {
  const flags = new Map([["project", "p-abc"], ["timeout", "45"], ["mode", "banana"], ["empty", ""]]);

  it("requireStringFlag：缺失 / 空 → USAGE", () => {
    expect(requireStringFlag(flags, "project")).toBe("p-abc");
    expect(() => requireStringFlag(flags, "missing")).toThrow(CliError);
    expect(() => requireStringFlag(flags, "empty")).toThrow(CliError);
  });

  it("optionalEnumFlag：非法枚举 → USAGE", () => {
    expect(() => optionalEnumFlag(flags, "mode", ["off", "full"])).toThrow(CliError);
  });

  it("optionalPositiveIntFlag：非正整数 → USAGE", () => {
    expect(optionalPositiveIntFlag(flags, "timeout")).toBe(45);
    expect(() => optionalPositiveIntFlag(new Map([["t", "1.5"]]), "t")).toThrow(CliError);
    expect(() => optionalPositiveIntFlag(new Map([["t", "-3"]]), "t")).toThrow(CliError);
    expect(() => optionalPositiveIntFlag(new Map([["t", "abc"]]), "t")).toThrow(CliError);
  });
});
