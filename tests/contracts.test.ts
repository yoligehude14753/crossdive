import { test } from "node:test";
import assert from "node:assert/strict";
import { clampNorm, stringifyCliJson } from "../src/contracts.js";

test("contracts: clampNorm", () => { assert.equal(clampNorm(1234), 1000); });

// Every code unit outside ASCII must be \uXXXX-escaped so legacy Windows code
// pages cannot corrupt CLI JSON; output must stay one line.
const win32AsciiOnly = (out: string) => {
  assert.match(out, /^[\x00-\x7f]*$/);
  assert.doesNotMatch(out, /[\r\n]/);
};

test("contracts: stringifyCliJson win32 serializes nested paths as single-line ASCII", () => {
  const value = {
    ok: true,
    label: "桌面 项目",
    paths: {
      desktop: "C:\\Users\\张三\\Desktop\\项目 一\\报告 2024.docx",
      emoji: "C:\\Users\\张三\\😀 文件夹\\🚀 launch.txt",
      spaces: "C:\\Program Files\\My App\\file name.txt",
    },
  };
  const out = stringifyCliJson(value, "win32");

  win32AsciiOnly(out);
  assert.ok(out.includes("\\u5f20\\u4e09")); // 张三
  assert.ok(out.includes("\\ud83d\\ude00")); // 😀 as a surrogate pair
  assert.deepEqual(JSON.parse(out), value); // exact roundtrip of nested paths
});

test("contracts: stringifyCliJson win32 escapes quotes, backslashes, newlines and literal \\u", () => {
  const value = {
    quote: 'C:\\dir "quoted"\\file.txt',
    backslash: "C:\\a\\\\b\\c",
    newline: "C:\\line1\nline2\r\nline3",
    literal: "keep \\u0041 and \\u4e2d literally",
  };
  const out = stringifyCliJson(value, "win32");

  win32AsciiOnly(out);
  assert.ok(out.includes('\\"quoted\\"'));
  assert.ok(out.includes("\\\\u0041"));
  assert.deepEqual(JSON.parse(out), value);
});

test("contracts: stringifyCliJson win32 keeps error reports ASCII and lossless", () => {
  const report = {
    ok: false,
    code: "HELPER_FAILED",
    message: '拒绝访问: "C:\\受保护\\文件.txt" 不存在',
    hints: ["以管理员身份运行", "检查 C:\\路径\n是否存在"],
    data: { attempt: 2, path: "C:\\Users\\张三\\AppData\\Local\\Temp\\😀.log" },
  };
  const out = stringifyCliJson(report, "win32");

  win32AsciiOnly(out);
  assert.ok(out.includes("HELPER_FAILED"));
  assert.deepEqual(JSON.parse(out), report);
});

test("contracts: stringifyCliJson darwin/linux preserve JSON.stringify UTF8 bytes", () => {
  const value = {
    path: "C:\\Users\\张三\\😀 文件夹\\file name.txt",
    text: 'quote " backslash \\ newline \n',
    literal: "\\u0041",
  };
  const platforms: NodeJS.Platform[] = ["darwin", "linux"];

  for (const platform of platforms) {
    const out = stringifyCliJson(value, platform);
    assert.equal(out, JSON.stringify(value));
    assert.deepEqual(Buffer.from(out, "utf8"), Buffer.from(JSON.stringify(value), "utf8"));
    assert.ok(out.includes("张三"));
    assert.deepEqual(JSON.parse(out), value);
  }
});
