import { describe, expect, it } from "vitest";
import { orderSettingsItems } from "./settings-list-order";

describe("orderSettingsItems", () => {
  it("sorts both enabled groups by character class, pinyin and natural numbers", () => {
    const names = ["学术搜索", "Tool 10", "图片生成", "Tool 2", " 文献检索", "!other", "10D Tool", "数据库", " 2D Tool", "GitHub存储", "代码分析", ""];
    const expected = [" 2D Tool", "10D Tool", "GitHub存储", "Tool 2", "Tool 10", "代码分析", "数据库", "图片生成", " 文献检索", "学术搜索", "", "!other"];
    const entries = Object.freeze([false, true].flatMap((enabled) => names.map((name) => ({ id: name, enabled, name }))));
    const sorted = orderSettingsItems(entries, (entry) => entry);

    expect(sorted.filter(({ enabled }) => enabled).map(({ name }) => name)).toEqual(expected);
    expect(sorted.filter(({ enabled }) => !enabled).map(({ name }) => name)).toEqual(expected);
    expect(sorted.map(({ enabled }) => enabled)).toEqual([...names.map(() => true), ...names.map(() => false)]);
    expect(entries[0].name).toBe("学术搜索");
  });

  it("breaks equivalent names by internal ID and retains order for fully equal keys", () => {
    const entry = { enabled: true, name: "TOOL 02", id: "a", label: "first" };
    const input = [{ ...entry, name: "tool 2", id: "z" }, entry, { ...entry, label: "second" }];
    const sorted = orderSettingsItems(input, (item) => item);
    expect(sorted.map(({ id, label }) => [id, label])).toEqual([["a", "first"], ["a", "second"], ["z", "first"]]);
    expect(orderSettingsItems([], () => entry)).toEqual([]);
  });
});
