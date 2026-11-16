/**
 * A small DOM for rendering client components with react-dom in the node test environment, which has none. It keeps the
 * element tree, attributes and text that React writes, and dispatches events through the tree so React's root listeners
 * receive them. It is only as complete as the components rendered with it need.
 */
import React from "react";
import { vi } from "vitest";

type Listener = { type: string; callback: (event: FakeEvent) => void; capture: boolean };
export type FakeEvent = {
  type: string;
  target: FakeNode | null;
  currentTarget: FakeNode | null;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  timeStamp: number;
  button: number;
  preventDefault(): void;
  stopPropagation(): void;
};

function capture(options?: boolean | { capture?: boolean }) {
  return typeof options === "boolean" ? options : options?.capture === true;
}

export class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners: Listener[] = [];
  constructor(
    public ownerDocument: FakeDocument | null,
    readonly nodeType: number,
    readonly nodeName: string
  ) {}
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  appendChild<T extends FakeNode>(child: T) {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const index = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = null;
    return child;
  }
  get textContent(): string {
    return this.childNodes.map(child => child.textContent).join("");
  }
  set textContent(text: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (text) this.appendChild(new FakeText(this.ownerDocument, text));
  }
  addEventListener(type: string, callback: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners.push({ type, callback, capture: capture(options) });
  }
  removeEventListener(type: string, callback: (event: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners = this.listeners.filter(item => item.type !== type || item.callback !== callback || item.capture !== capture(options));
  }
  /** Runs the capture listeners from the top of the tree down to this node, then the bubble listeners back up. */
  dispatchEvent(event: FakeEvent) {
    const path: FakeNode[] = [];
    for (let current: FakeNode | null = this; current; current = current.parentNode) path.push(current);
    event.target = this;
    for (const [phase, nodes] of [
      [true, [...path].reverse()],
      [false, path]
    ] as const) {
      for (const node of nodes) {
        event.currentTarget = node;
        for (const item of node.listeners.filter(listener => listener.type === event.type && listener.capture === phase))
          item.callback.call(node, event);
      }
    }
    return !event.defaultPrevented;
  }
}

export class FakeText extends FakeNode {
  constructor(
    ownerDocument: FakeDocument | null,
    public nodeValue: string
  ) {
    super(ownerDocument, 3, "#text");
  }
  get textContent() {
    return this.nodeValue;
  }
}

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly localName: string;
  readonly attributes = new Map<string, string>();
  /** React writes inline styles as properties. */
  readonly style: Record<string, unknown> = {};
  constructor(
    ownerDocument: FakeDocument | null,
    tag: string,
    readonly namespaceURI = "http://www.w3.org/1999/xhtml"
  ) {
    super(ownerDocument, 1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
  }
  setAttribute(name: string, value: unknown) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  defaultView: FakeWindow | null = null;
  constructor() {
    super(null, 9, "#document");
    this.documentElement = this.appendChild(new FakeElement(this, "html"));
    this.body = this.documentElement.appendChild(new FakeElement(this, "body"));
  }
  createElement(tag: string) {
    return new FakeElement(this, tag);
  }
  /** React creates SVG elements, such as lucide-react's icons, in the SVG namespace. */
  createElementNS(namespace: string, tag: string) {
    return new FakeElement(this, tag, namespace);
  }
  createTextNode(text: string) {
    return new FakeText(this, text);
  }
}

export type FakeWindow = ReturnType<typeof fakeWindow>;
function fakeWindow(document: FakeDocument, origin: string) {
  const events = new FakeNode(document, 1, "WINDOW");
  const stored = new Map<string, string>();
  return {
    document,
    location: { origin },
    localStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        stored.set(key, String(value));
      },
      removeItem: (key: string) => {
        stored.delete(key);
      }
    },
    // React DOM looks for focus inside iframes when it commits.
    HTMLIFrameElement: class {},
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events)
  };
}

/** Never reports an element as visible, so next/link's prefetch observer stays idle. */
class IdleIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

/**
 * Installs the DOM as the global window and document for React's act environment. Import react-dom and the components
 * after this runs, because both read the globals when they load. Call vi.unstubAllGlobals() to remove it.
 */
export function installFakeDom(origin = "https://labx.test") {
  const document = new FakeDocument();
  const window = fakeWindow(document, origin);
  document.defaultView = window;
  // Vitest compiles TSX with the classic JSX runtime, which looks React up globally.
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IntersectionObserver", IdleIntersectionObserver);
  const container = document.body.appendChild(new FakeElement(document, "div"));
  return { window, document, container };
}

function elements(root: FakeNode): FakeElement[] {
  return root.childNodes.flatMap(child => (child instanceof FakeElement ? [child, ...elements(child)] : []));
}

/** The elements under `root` with this tag whose text is exactly `text`. */
export function byText(root: FakeNode, tag: string, text: string) {
  return elements(root).filter(element => element.localName === tag && element.textContent === text);
}

/** Clicks the one button under `root` whose text is exactly `name`, the way a pointer click reaches React. */
export function click(root: FakeNode, name: string) {
  const [button, ...others] = byText(root, "button", name);
  if (!button || others.length) throw new Error(`Expected one "${name}" button, found ${others.length + (button ? 1 : 0)}.`);
  button.dispatchEvent({
    type: "click",
    target: null,
    currentTarget: null,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    timeStamp: Date.now(),
    button: 0,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {}
  });
}
