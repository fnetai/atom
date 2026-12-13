// The shell's JSX (SH3): Bun turns `<tag a={b}>children</tag>` into `h("tag", { a: b }, children)`
// (`jsxFactory` in this folder's tsconfig.json), and `h` makes DOM elements of it. No framework:
// a component is a function that returns an element. Text is always set as text, never as
// markup, so that nothing an atom or an app says is run.

type Child = Node | string | number | boolean | null | undefined | Child[];
type Props = Record<string, unknown> | null;
type Component = (props: Record<string, unknown> & { children: Child[] }) => Node;

/** An element, or what a component makes, with its properties and its children. */
export function h(tag: string | Component, props: Props, ...children: Child[]): Node {
  if (typeof tag === "function") return tag({ ...(props ?? {}), children });
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "ref" && typeof value === "function") (value as (node: HTMLElement) => void)(node);
    else if (/^on[A-Z]/.test(key) && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    else if (key === "className") node.className = String(value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  append(node, children);
  return node;
}

/** `<>…</>`: its children, as they are. */
export function Fragment(props: { children: Child[] }): Node {
  const fragment = document.createDocumentFragment();
  append(fragment, props.children);
  return fragment;
}

function append(parent: Node, children: Child[]): void {
  for (const child of children.flat(Infinity as 1) as Child[]) {
    if (child === null || child === undefined || child === false || child === true) continue;
    parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

declare global {
  namespace JSX {
    type Element = Node;
    interface ElementChildrenAttribute {
      children: unknown;
    }
    interface IntrinsicElements {
      [tag: string]: Record<string, unknown>;
    }
  }
}
