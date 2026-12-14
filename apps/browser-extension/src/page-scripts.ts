import type { ClientBrowserTarget } from "@openbot/contracts/team-protocol/client-browser-v1";

export interface PageSnapshotPayload {
  title: string;
  url: string;
  elements: string;
  count: number;
  text: string;
  scrollY: number;
  height: number;
  viewport: number;
}

export interface PageLocatePayload {
  found: boolean;
  reason?: string;
  x?: number;
  y?: number;
  label?: string;
  href?: string;
  download?: boolean;
  password?: boolean;
  payment?: boolean;
}

export function pageSnapshot(input: {
  text: number;
  elements: number;
  interactive: string;
  start: number;
}): PageSnapshotPayload {
  const shadowOf = (node: Element): ShadowRoot | null => {
    const extended: Element & { readonly openOrClosedShadowRoot?: ShadowRoot | null } = node;
    try {
      const host: {
        readonly chrome?: {
          readonly dom?: { readonly openOrClosedShadowRoot?: (element: Element) => ShadowRoot | null };
        };
      } = globalThis;
      const opened = host.chrome?.dom?.openOrClosedShadowRoot?.(node);
      if (opened && typeof opened.querySelectorAll === "function") return opened;
    } catch {
      return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
    }
    return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
  };
  const candidates: Element[] = [];
  let visited = 0;
  const collect = (root: ParentNode): void => {
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (++visited > 15000) return;
      if (node.matches(input.interactive)) candidates.push(node);
      const shadow = shadowOf(node);
      if (shadow) collect(shadow);
    }
  };
  collect(document);
  const clean = (value: string, max: number) => {
    const text = value.replace(/\s+/g, " ").trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const refs = new Map<string, WeakRef<Element>>();
  globalThis.openbotRefs = refs;
  const lines: string[] = [];
  let count = 0;
  for (const element of candidates) {
    if (count >= input.elements) break;
    if (!(element instanceof HTMLElement)) continue;
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (box.width < 1 || box.height < 1 || style.visibility === "hidden" || style.display === "none") continue;
    count += 1;
    const ref = `e${input.start + count}`;
    refs.set(ref, new WeakRef(element));
    const field = element instanceof HTMLInputElement ? element : null;
    const tag = element.tagName.toLowerCase();
    const role = element.getAttribute("role") ?? (tag === "a" ? "link" : field ? `input ${field.type}` : tag);
    const tokens = (element.getAttribute("autocomplete") ?? "").split(/\s+/);
    const password = field?.type === "password";
    const payment = tokens.some((token) => token.startsWith("cc-"));
    const name = clean(
      element.getAttribute("aria-label") ||
        (field?.labels?.[0]?.innerText ?? "") ||
        element.innerText ||
        element.getAttribute("placeholder") ||
        element.getAttribute("title") ||
        (field && (field.type === "submit" || field.type === "button") ? field.value : ""),
      120,
    );
    let value = "";
    if (field && !password && !payment && field.type !== "submit" && field.type !== "button") {
      value = field.type === "checkbox" || field.type === "radio" ? "" : clean(field.value, 80);
    } else if (element instanceof HTMLTextAreaElement && !payment) value = clean(element.value, 80);
    else if (element instanceof HTMLSelectElement) value = clean(element.selectedOptions[0]?.text ?? "", 80);
    const flags = [
      password ? "password field" : "",
      payment ? "payment field" : "",
      field?.checked ? "checked" : "",
      element.matches(":disabled") ? "disabled" : "",
    ].filter(Boolean);
    const href = element instanceof HTMLAnchorElement ? ` -> ${element.href.slice(0, 200)}` : "";
    lines.push(
      `[${ref}] ${role} "${name}"${value ? ` value="${value}"` : ""}${flags.length ? ` (${flags.join(", ")})` : ""}${href}`,
    );
  }
  const text = (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim();
  return {
    title: document.title,
    url: location.href,
    elements: lines.join("\n"),
    count,
    text: text.length > input.text ? `${text.slice(0, input.text)}…` : text,
    scrollY: Math.round(window.scrollY),
    height: document.documentElement.scrollHeight,
    viewport: window.innerHeight,
  };
}

export function pageViewport(_input?: unknown) {
  return {
    x: window.scrollX,
    y: window.scrollY,
    width: window.innerWidth,
    height: window.innerHeight,
    page: document.documentElement.scrollHeight,
  };
}

export function pageHasText(text: string) {
  return { found: (document.body?.innerText ?? "").toLowerCase().includes(text.toLowerCase()) };
}

export function pageFocusedField(_input?: unknown) {
  const shadowOf = (node: Element): ShadowRoot | null => {
    const extended: Element & { readonly openOrClosedShadowRoot?: ShadowRoot | null } = node;
    try {
      const host: {
        readonly chrome?: {
          readonly dom?: { readonly openOrClosedShadowRoot?: (element: Element) => ShadowRoot | null };
        };
      } = globalThis;
      const opened = host.chrome?.dom?.openOrClosedShadowRoot?.(node);
      if (opened && typeof opened.querySelectorAll === "function") return opened;
    } catch {
      return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
    }
    return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
  };
  let field: Element | null = document.activeElement;
  while (field) {
    const next = shadowOf(field)?.activeElement;
    if (!next) break;
    field = next;
  }
  const tokens = (field?.getAttribute("autocomplete") ?? "").split(/\s+/);
  const frame = field instanceof HTMLIFrameElement || field instanceof HTMLFrameElement;
  return {
    password: field instanceof HTMLInputElement && field.type === "password",
    payment: frame || field instanceof HTMLObjectElement || tokens.some((token) => token.startsWith("cc-")),
    frame,
  };
}

export function pageLocate(input: {
  target: ClientBrowserTarget;
  focus?: boolean;
  interactive: string;
}): PageLocatePayload {
  const { target } = input;
  const shadowOf = (node: Element): ShadowRoot | null => {
    const extended: Element & { readonly openOrClosedShadowRoot?: ShadowRoot | null } = node;
    try {
      const host: {
        readonly chrome?: {
          readonly dom?: { readonly openOrClosedShadowRoot?: (element: Element) => ShadowRoot | null };
        };
      } = globalThis;
      const opened = host.chrome?.dom?.openOrClosedShadowRoot?.(node);
      if (opened && typeof opened.querySelectorAll === "function") return opened;
    } catch {
      return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
    }
    return node.shadowRoot ?? extended.openOrClosedShadowRoot ?? null;
  };
  const visible = (element: Element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width >= 1 && box.height >= 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  const nameOf = (element: Element) =>
    (
      element.getAttribute("aria-label") ||
      (element instanceof HTMLElement ? element.innerText : "") ||
      (element instanceof HTMLInputElement
        ? element.type === "submit" || element.type === "button"
          ? element.value || element.placeholder
          : element.placeholder
        : "") ||
      element.getAttribute("title") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
  let visited = 0;
  const collect = (root: ParentNode, out: Element[]): void => {
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (++visited > 15000) return;
      if (node.matches(input.interactive)) out.push(node);
      const shadow = shadowOf(node);
      if (shadow) collect(shadow, out);
    }
  };
  let cssVisited = 0;
  const findCss = (root: ParentNode, css: string): Element | null => {
    const hit = root.querySelector(css);
    if (hit) return hit;
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (++cssVisited > 15000) return null;
      const shadow = shadowOf(node);
      if (!shadow) continue;
      const inner = findCss(shadow, css);
      if (inner) return inner;
    }
    return null;
  };
  let element: Element | null = null;
  if ("ref" in target) {
    const found = globalThis.openbotRefs?.get(target.ref)?.deref();
    element = found?.isConnected ? found : null;
  } else if ("css" in target) {
    try {
      element = findCss(document, target.css);
    } catch {
      return { found: false, reason: "The CSS selector is not valid." };
    }
  } else if ("text" in target) {
    const wanted = target.text.replace(/\s+/g, " ").trim().toLowerCase();
    let loose: Element | null = null;
    const candidates: Element[] = [];
    collect(document, candidates);
    for (const candidate of candidates) {
      if (!visible(candidate)) continue;
      const name = nameOf(candidate).toLowerCase();
      if (name === wanted) {
        element = candidate;
        break;
      }
      if (!loose && name.includes(wanted)) loose = candidate;
    }
    element ??= loose;
    if (!element && document.body) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (parent && visible(parent) && (node.textContent ?? "").toLowerCase().includes(wanted)) {
          element = parent.closest(input.interactive) ?? parent;
          break;
        }
      }
    }
  } else {
    element =
      document.elementsFromPoint(target.x, target.y).find((found) => found.localName !== "openbot-agent-overlay") ??
      null;
    while (element) {
      const inner = shadowOf(element)?.elementFromPoint(target.x, target.y);
      if (!inner || inner === element) break;
      element = inner;
    }
  }
  if (!element) return { found: false };
  const fields = "input, textarea, select, [contenteditable=''], [contenteditable=true]";
  let field = element.matches(fields) ? element : (element.querySelector(fields) ?? element.closest(fields) ?? element);
  while (!field.matches(fields)) {
    const inner = shadowOf(field)?.querySelector(fields);
    if (!inner) break;
    field = inner;
  }
  const opaque = (node: Element) =>
    node instanceof HTMLIFrameElement ||
    node instanceof HTMLFrameElement ||
    node instanceof HTMLObjectElement ||
    (!field.matches(fields) && node.tagName.includes("-") && !shadowOf(node));
  const tokens = (field.getAttribute("autocomplete") ?? "").split(/\s+/);
  const link = element.closest("a[href]");
  let x = 0;
  let y = 0;
  if ("x" in target) {
    x = target.x;
    y = target.y;
  } else {
    element.scrollIntoView({ block: "center", inline: "center" });
    const box = element.getBoundingClientRect();
    x = box.left + box.width / 2;
    y = box.top + box.height / 2;
  }
  if (input.focus && field instanceof HTMLElement) {
    field.focus();
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.select();
    else if (field.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(field);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  const role = element.getAttribute("role") ?? element.tagName.toLowerCase();
  const name = nameOf(element).slice(0, 80);
  return {
    found: true,
    x: Math.round(x),
    y: Math.round(y),
    label: name ? `${role} "${name}"` : role,
    href: link instanceof HTMLAnchorElement ? link.href : "",
    download: link instanceof HTMLAnchorElement && link.hasAttribute("download"),
    password: field instanceof HTMLInputElement && field.type === "password",
    payment: [element, field].some(opaque) || tokens.some((token) => token.startsWith("cc-")),
  };
}
