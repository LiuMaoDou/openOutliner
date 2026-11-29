interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}

interface HighlightNode extends MarkdownNode {
  type: "highlight";
  data: { hName: "mark" };
  children: { type: "text"; value: string }[];
}

// Only ordinary text is transformed. Code, inline code and raw HTML stay literal.
export default function remarkHighlight() {
  return (tree: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (
        !node.children ||
        ["code", "inlineCode", "html", "highlight"].includes(node.type)
      )
        return;
      node.children = node.children.flatMap((child): MarkdownNode[] => {
        if (child.type !== "text" || !child.value?.includes("==")) {
          visit(child);
          return [child];
        }
        const text = child.value;
        const segments: MarkdownNode[] = [];
        let lastIndex = 0;
        const pattern = /(?<!=)==([^=\n]+)==(?!=)/g;
        for (const match of text.matchAll(pattern)) {
          const index = match.index;
          if (index > lastIndex)
            segments.push({
              type: "text",
              value: text.slice(lastIndex, index),
            });
          const highlight: HighlightNode = {
            type: "highlight",
            data: { hName: "mark" },
            children: [{ type: "text", value: match[1] }],
          };
          segments.push(highlight);
          lastIndex = index + match[0].length;
        }
        if (!segments.length) return [child];
        if (lastIndex < text.length)
          segments.push({ type: "text", value: text.slice(lastIndex) });
        return segments;
      });
    }
    visit(tree);
  };
}
