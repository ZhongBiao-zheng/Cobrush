/** 原子节点（chip、变量、主体）在字符串层的写法；返回 null 表示它不是原子节点。 */
export type AtomToken = (element: HTMLElement) => string | null;

const BLOCK_TAGS = new Set(['DIV', 'P']);

function isBlock(node: ChildNode): boolean {
  return node instanceof HTMLElement && BLOCK_TAGS.has(node.tagName);
}

// 删提及、编辑残留都会留下空文本节点，判「前后还有没有内容」时要跳过它们。
function isEmptyText(node: ChildNode): boolean {
  return node.nodeType === Node.TEXT_NODE && !(node.textContent ?? '');
}

/**
 * contentEditable DOM → 纯文本。浏览器在 contenteditable 里换行不是插 "\n"：Chrome / Firefox 把一行
 * 包进 <div>，空行是 <div><br></div>，行首换行会把新空行放在行内文本前面（<div><br></div>abc）。
 * 块末尾的 <br> 只是让空行有高度的占位，不多占一行。所以：块与前面的内容之间、块与后面紧跟的
 * 行内内容之间各一个换行，占位 <br> 不算换行。把占位 <br> 也算一行，就是「按一次换行出两行」。
 */
export function editorText(nodes: NodeListOf<ChildNode>, atomToken: AtomToken): string {
  const meaningful = Array.from(nodes).filter(node => !isEmptyText(node));
  let value = '';
  meaningful.forEach((node, index) => {
    if (node.nodeType === Node.TEXT_NODE) {
      value += node.textContent ?? '';
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const token = atomToken(node);
    if (token !== null) {
      value += token;
      return;
    }
    if (node.tagName === 'BR') {
      if (index < meaningful.length - 1) value += '\n';
      return;
    }
    if (isBlock(node)) {
      if (index > 0) value += '\n';
      value += editorText(node.childNodes, atomToken);
      const next = meaningful[index + 1];
      if (next && !isBlock(next)) value += '\n';
      return;
    }
    value += editorText(node.childNodes, atomToken);
  });
  return value;
}
