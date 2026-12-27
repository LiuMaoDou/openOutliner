import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { markdownSanitizeSchema, remarkLiteralHtml } from "../src/web/markdownEditing";
import { isLiteralTitle, rehypeTitleFormatting, simpleTitleRuns, sourceTextOffsets, type TitleHastNode } from "../src/web/titleSourceMap";
function leaves(source: string) {
  const result: Array<{text: string; offsets: number[]}> = [];
  const inspect = () => (tree: TitleHastNode) => {
    const walk = (node: TitleHastNode) => {
      if (node.properties?.dataSourceStart !== undefined) {
        const start = Number(node.properties.dataSourceStart);
        const text = node.children?.[0]?.value ?? "";
        result.push({ text, offsets: Array.from({ length: text.length + 1 }, (_, i) => start + i) });
      }
      if (node.properties?.dataSourceOffsets) result.push({text: node.children?.[0]?.value ?? "", offsets: String(node.properties.dataSourceOffsets).split(",").map(Number)});
      node.children?.forEach(walk);
    }; walk(tree);
  };
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkLiteralHtml], rehypePlugins: [rehypeTitleFormatting, [rehypeSanitize, markdownSanitizeSchema], inspect], children: source }));
  return result;
}
describe("source coordinates through the actual Markdown pipeline", () => {
  it.each([
    ["Hello world", "world", 6], ["**Hello** world", "world", 10], ["**Hello** world", "Hello", 2],
    ["See [docs](https://example.com) next", "next", 32], ["See [docs](https://example.com) next", "docs", 5],
    ["{{color:red}}Title{{/color}} tail", "tail", 29], ["{{color:red}}Title{{/color}} tail", "Title", 13],
    ["==Hi== tail", "Hi", 2], ["**A *B* C** tail", "B", 5],
    ["Escaped \\*word\\* next", "word", 10], ["A &amp; B", "B", 8],
    ["`a &amp; b` end", "a", 1], ["` a b ` end", "a", 2], ["`\r\na\r\n`", "a", 3],
    ["first  \nsecond", "second", 8], ["x\n  second", "second", 4],
    ["**😀中文** tail", "中文", 4], ["<b>literal</b> tail", "literal", 3]
  ])("maps %s / %s back to source offset %i", (source, text, expected) => {
    const leaf=leaves(source).find(item => item.text.includes(text));
    expect(leaf, JSON.stringify(leaves(source))).toBeDefined();
    expect(leaf!.offsets[leaf!.text.indexOf(text)]).toBe(expected);
  });
  it("keeps named/numeric entity and surrogate-pair boundaries valid", () => {
    const leaf=leaves("A &#x1F600; &copy; Z")[0];
    expect(leaf.text).toBe("A 😀 © Z");
    expect(leaf.offsets[2]).toBe(2); expect(leaf.offsets[4]).toBe(11);
    expect(leaf.offsets[leaf.text.indexOf("Z")]).toBe(19);
  });
  it("does not interpret formatting markers inside code", () => {
    const leaf=leaves("`{{color:red}}a{{/color}} ==b==`")[0];
    expect(leaf.text).toBe("{{color:red}}a{{/color}} ==b=="); expect(leaf.offsets[0]).toBe(1);
  });
  it("does not manufacture a mapping for an unknown transformation", () => {
    expect(sourceTextOffsets("abc", "changed", 0)).toBeNull();
  });
});

describe("short title previews", () => {
  it.each([
    ["**Hello** world", "strong"], ["复习 *数学* 内容", "em"],
    ["Todo ~~later~~", "del"], ["==重点==", "mark"], ["Unit 4 **微积分**", "strong"],
    ["**a** and **b**", "strong,strong"], ["Unit 4: **Math** and *analysis*", "strong,em"],
    ["第 3 节：==重点== 与 ~~旧内容~~", "mark,del"], ["代码 5：`print(x)` 和 **示例**", "code,strong"],
    ["**📚中文** 第 4.1 节 (2026-12-27)", "strong"], ["*A* / ~~B~~ and ==c==", "em,del,mark"]
  ])("keeps the same text and caret offsets as Markdown for %s", (source, tags) => {
    const runs = simpleTitleRuns(source)!;
    expect(runs.filter(run => run.tag).map(run => run.tag).join(",")).toBe(tags);
    expect(runs.map(({ text, start }) => ({
      text, offsets: Array.from({ length: text.length + 1 }, (_, i) => i + start)
    }))).toEqual(leaves(source));
  });

  it.each(["**A *B* C**", "**[docs](https://example.com)**", " *indent*", "** spaced **",
    "one**two**", "==A &amp; B==", "**<b>text</b>**", "a\n*b*", "# heading", "1. item", "- test",
    "+ **list**", "3) item", "~~~text", "www.example.org", "Visit HTTP://example.com",
    "Title name@example.org", "A `code``", "`a``b`", "==a===b", "**https://example.org**", "x {{color:red}}y{{/color}}"])(
    "leaves ambiguous or complex input to the full parser: %s", source => {
      expect(isLiteralTitle(source)).toBe(false);
      expect(simpleTitleRuns(source)).toBeUndefined();
    });

  it.each(["第 3 讲：极限与连续性 (2026-09-01)", "Unit 1: f(x) = x + 1", "Notes 3 / 章节 3.2 - 导数和微分"])(
    "recognizes unformatted punctuation in %s", source => {
      expect(isLiteralTitle(source)).toBe(true);
      expect(leaves(source).map(leaf => leaf.text).join("")).toBe(source);
    });
});
