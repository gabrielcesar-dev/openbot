import { isBoolean, isDynamicRecord, isNumber, isString } from "@openbot/contracts/runtime-values";
import {
  CLIENT_BROWSER_LIMITS,
  type ClientBrowserCommand,
  type ClientBrowserFailureCode,
  type ClientBrowserResult,
  type ClientBrowserTarget,
} from "@openbot/contracts/team-protocol/client-browser-v1";
import type { CommandContext } from "./client-browser-executor";
import { pageFocusedField, pageHasText, pageLocate, pageSnapshot, pageViewport } from "./page-scripts";

const LOAD_WAIT_MS = 15_000;
const ACTIVATE_SETTLE_MS = 120;
const SCROLL_SETTLE_MS = 50;
const RESTRICTED_HOSTS = new Set([
  "addons.mozilla.org",
  "discovery.addons.mozilla.org",
  "accounts.firefox.com",
  "accounts-static.cdn.mozilla.net",
  "accounts-oauth.cdn.mozilla.net",
  "content.cdn.mozilla.net",
  "oauth.accounts.firefox.com",
  "profile.accounts.firefox.com",
  "install.mozilla.org",
  "support.mozilla.org",
  "sync.services.mozilla.com",
  "testpilot.firefox.com",
]);
const PERMISSION_REFUSAL = /missing host permission|host permission|cannot access|not allowed|restricted|permission/iu;
const TAB_CLOSED = /no tab with id|tab.*closed|invalid tab/iu;

interface KeySpec {
  code: string;
  keyCode: number;
  text?: string;
}

export interface FirefoxExecutorDeps {
  interactive: string;
  snapshotTextLimit: number;
  snapshotElementsLimit: number;
  maxFrames: number;
  textPollMs: number;
  namedKeys: Record<string, KeySpec>;
  modifiers: Record<string, number>;
  isWebUrl: (url: string | undefined) => url is string;
  looksLikeGrant: (url: string | undefined) => boolean;
  targetWords: (target: ClientBrowserTarget) => string;
  typesText: (key: string) => boolean;
  result: (text: string, tab: chrome.tabs.Tab | null, image?: string | null) => ClientBrowserResult;
  sleep: (ms: number) => Promise<unknown>;
  nextRevision: (tabId: number) => number;
  error: (code: ClientBrowserFailureCode, message: string) => Error;
  isError: (error: unknown) => error is Error;
}

interface FrameRef {
  frameId: number;
  localRef: string;
  url: string;
}

interface SnapshotPayload {
  title: string;
  url: string;
  elements: string;
  count: number;
  text: string;
  scrollY: number;
  height: number;
  viewport: number;
}

interface LocatePayload {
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

interface ActionPayload {
  ok: boolean;
  reason?: string;
  submitted?: boolean;
}

const tabFrameRefs = new Map<number, Map<string, FrameRef>>();

export function forgetFirefoxTab(tabId: number): void {
  tabFrameRefs.delete(tabId);
}

function originPattern(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

function isRestrictedHost(url: string): boolean {
  if (!URL.canParse(url)) return true;
  const host = new URL(url).hostname.toLowerCase();
  for (const restricted of RESTRICTED_HOSTS) {
    if (host === restricted || host.endsWith(`.${restricted}`)) return true;
  }
  return false;
}

function assertScriptableUrl(url: string, deps: FirefoxExecutorDeps): void {
  if (!deps.isWebUrl(url)) {
    throw deps.error("failed", "Agents can use only web pages (http and https).");
  }
  if (isRestrictedHost(url)) {
    throw deps.error("failed", `Firefox/Zen blocks extensions from automating ${new URL(url).hostname}.`);
  }
}

async function ensureHostPermission(url: string, deps: FirefoxExecutorDeps): Promise<void> {
  assertScriptableUrl(url, deps);
  const pattern = originPattern(url);
  const allowed = await chrome.permissions.contains({ origins: [pattern] }).catch(() => false);
  if (!allowed) {
    throw deps.error(
      "denied",
      `OpenBot does not have host permission for ${new URL(url).origin} in Firefox/Zen. Grant site access in OpenBot Settings (Share browser tabs) or about:addons -> OpenBot -> Permissions.`,
    );
  }
}

function wrapScriptError(error: unknown, url: string, deps: FirefoxExecutorDeps): Error {
  if (deps.isError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (TAB_CLOSED.test(message)) return deps.error("not-found", "The tab closed.");
  if (PERMISSION_REFUSAL.test(message)) {
    const origin = URL.canParse(url) ? new URL(url).origin : url;
    return deps.error(
      "denied",
      `Firefox/Zen blocked script access to ${origin}: ${message}. Check host permissions in OpenBot Settings or about:addons.`,
    );
  }
  return deps.error("failed", `Page automation failed: ${message}`);
}

async function exec<Args extends unknown[], Result>(
  tabId: number,
  url: string,
  target: { frameIds?: number[]; allFrames?: boolean },
  func: (...args: Args) => Result,
  args: Args,
  deps: FirefoxExecutorDeps,
): Promise<chrome.scripting.InjectionResult<Result>[]> {
  try {
    return await chrome.scripting.executeScript({
      target: { tabId, ...target },
      func,
      args,
    });
  } catch (error) {
    throw wrapScriptError(error, url, deps);
  }
}

async function execInFrame<Args extends unknown[], Result>(
  tabId: number,
  url: string,
  frameId: number,
  func: (...args: Args) => Result,
  args: Args,
  deps: FirefoxExecutorDeps,
): Promise<Result> {
  const results = await exec(tabId, url, { frameIds: [frameId] }, func, args, deps);
  const first = results[0];
  if (!first || first.result === undefined) {
    throw deps.error("failed", "The page did not answer.");
  }
  return first.result;
}

async function allowFrameOrigin(
  topUrl: string,
  frameUrl: string,
  detail: string,
  context: CommandContext,
  deps: FirefoxExecutorDeps,
): Promise<void> {
  if (!deps.isWebUrl(frameUrl)) return;
  if (new URL(frameUrl).origin !== new URL(topUrl).origin) {
    await context.allow("site", frameUrl, detail);
  }
  if (deps.looksLikeGrant(frameUrl)) {
    await context.allow("sign-in", frameUrl, detail);
  }
}

async function waitForLoad(tabId: number, deps: FirefoxExecutorDeps): Promise<chrome.tabs.Tab> {
  const deadline = Date.now() + LOAD_WAIT_MS;
  await deps.sleep(150);
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw deps.error("not-found", "The tab closed.");
    if (tab.status !== "loading" || Date.now() > deadline) return tab;
    await deps.sleep(150);
  }
}

function isSnapshotPayload(value: unknown): value is SnapshotPayload {
  return (
    isDynamicRecord(value) &&
    isString(value.title) &&
    isString(value.url) &&
    isString(value.elements) &&
    isNumber(value.count) &&
    isString(value.text) &&
    isNumber(value.scrollY) &&
    isNumber(value.height) &&
    isNumber(value.viewport)
  );
}

function remapElementLines(elements: string, startGlobal: number, maxCount: number): { lines: string; taken: number } {
  if (!elements || maxCount <= 0) return { lines: "", taken: 0 };
  const raw = elements.split("\n");
  const out: string[] = [];
  for (const line of raw) {
    if (out.length >= maxCount) break;
    const match = /^\[e(\d+)\]/u.exec(line);
    if (!match) continue;
    const next = startGlobal + out.length + 1;
    out.push(`[e${next}]${line.slice(match[0].length)}`);
  }
  return { lines: out.join("\n"), taken: out.length };
}

export async function firefoxSnapshot(
  id: number,
  url: string,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  const input = {
    text: deps.snapshotTextLimit,
    elements: deps.snapshotElementsLimit,
    interactive: deps.interactive,
    start: 0,
  };
  let entries: chrome.scripting.InjectionResult<SnapshotPayload>[];
  try {
    entries = await exec(id, url, { allFrames: true }, pageSnapshot, [input], deps);
  } catch (error) {
    if (deps.isError(error) && "code" in error && error.code === "not-found") throw error;
    entries = await exec(id, url, { frameIds: [0] }, pageSnapshot, [input], deps);
  }
  const sorted = [...entries].sort((a, b) => a.frameId - b.frameId);
  const topEntry = sorted.find((entry) => entry.frameId === 0);
  if (!topEntry || !isSnapshotPayload(topEntry.result)) {
    throw deps.error("failed", "The page gave no snapshot.");
  }
  const top = topEntry.result;
  const refs = new Map<string, FrameRef>();
  for (let i = 1; i <= top.count; i += 1) {
    refs.set(`e${i}`, { frameId: 0, localRef: `e${i}`, url: top.url });
  }
  let nextRef = top.count;
  let remainingElements = Math.max(0, deps.snapshotElementsLimit - top.count);
  let remainingText = Math.max(0, deps.snapshotTextLimit - top.text.length);
  const frameLines: string[] = [];
  const children = sorted.filter((entry) => entry.frameId !== 0 && isSnapshotPayload(entry.result));
  let read = 0;
  let left = 0;
  for (const [index, entry] of children.entries()) {
    const frame = entry.result;
    if (!frame || (!frame.elements && !frame.text)) continue;
    if (read >= deps.maxFrames) {
      left = children.length - index;
      break;
    }
    if (remainingElements <= 0 && remainingText <= 0) {
      left = children.length - index;
      break;
    }
    read += 1;
    const remapped = remapElementLines(frame.elements, nextRef, remainingElements);
    for (let i = 1; i <= remapped.taken; i += 1) {
      refs.set(`e${nextRef + i}`, { frameId: entry.frameId, localRef: `e${i}`, url: frame.url });
    }
    nextRef += remapped.taken;
    remainingElements = Math.max(0, remainingElements - remapped.taken);
    const clippedText = frame.text.length > remainingText ? `${frame.text.slice(0, remainingText)}…` : frame.text;
    remainingText = Math.max(0, remainingText - frame.text.length);
    const name = deps.isWebUrl(frame.url) ? new URL(frame.url).origin : "an embedded document";
    frameLines.push("", `Frame from ${name}:`, "Interactive elements:", remapped.lines || "(none)");
    frameLines.push("", "Page text:", clippedText || "(none)");
  }
  if (left > 0) frameLines.push("", `${left} more frames were not read.`);
  tabFrameRefs.set(id, refs);
  const revision = deps.nextRevision(id);
  const text = [
    `Title: ${top.title}`,
    `URL: ${top.url}`,
    `Snapshot revision: ${revision}. A ref target: {"kind":"ref","ref":"e1","revision":${revision}}.`,
    `Scroll: ${top.scrollY} of ${Math.max(0, top.height - top.viewport)} px.`,
    "",
    "Interactive elements:",
    top.elements || "(none)",
    "",
    "Page text:",
    top.text,
    ...frameLines,
  ].join("\n");
  return deps.result(text, await chrome.tabs.get(id));
}

function stripDataUrl(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

function base64ToBlob(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function downscaleJpegBase64(base64: string, scale: number, quality: number): Promise<string> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return "";
  const bitmap = await createImageBitmap(base64ToBlob(base64, "image/jpeg"));
  try {
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";
    ctx.drawImage(bitmap, 0, 0, width, height);
    return stripDataUrl(canvas.toDataURL("image/jpeg", quality / 100));
  } finally {
    bitmap.close();
  }
}

export async function firefoxScreenshot(
  id: number,
  tab: chrome.tabs.Tab,
  url: string,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  if (typeof chrome.tabs?.captureVisibleTab !== "function") {
    throw deps.error(
      "denied",
      "Firefox/Zen requires all-sites host permission (<all_urls>) or activeTab to take screenshots. Grant site access in OpenBot Settings (Share browser tabs) or about:addons -> OpenBot -> Permissions.",
    );
  }
  if (!tab.active) {
    await chrome.tabs.update(id, { active: true });
    await deps.sleep(ACTIVATE_SETTLE_MS);
  }
  const size = await execInFrame(id, url, 0, pageViewport, [], deps).catch(() => null);
  const expectedOrigin = new URL(url).origin;
  let lastBase64 = "";
  for (const quality of [70, 50]) {
    const fresh = await chrome.tabs.get(id).catch((error: unknown) => {
      throw wrapScriptError(error, url, deps);
    });
    const freshOrigin = fresh.url && URL.canParse(fresh.url) ? new URL(fresh.url).origin : "";
    if (!fresh.active || freshOrigin !== expectedOrigin) {
      throw deps.error("failed", "The tab changed before the screenshot could be captured.");
    }
    const dataUrl = await chrome.tabs
      .captureVisibleTab(fresh.windowId, { format: "jpeg", quality })
      .catch((error: unknown) => {
        throw wrapScriptError(error, url, deps);
      });
    const base64 = stripDataUrl(dataUrl);
    lastBase64 = base64;
    if (base64 && base64.length <= CLIENT_BROWSER_LIMITS.image) {
      const dims = size ? `, ${size.width}×${size.height} CSS px` : "";
      return deps.result(`Screenshot of the visible page${dims}.`, await chrome.tabs.get(id), base64);
    }
  }
  if (lastBase64) {
    for (const step of [
      { scale: 0.6, quality: 50 },
      { scale: 0.4, quality: 40 },
    ]) {
      const scaled = await downscaleJpegBase64(lastBase64, step.scale, step.quality).catch(() => "");
      if (scaled && scaled.length <= CLIENT_BROWSER_LIMITS.image) {
        const dims = size ? `, ${size.width}×${size.height} CSS px` : "";
        return deps.result(
          `Screenshot of the visible page${dims}, scaled to ${Math.round(step.scale * 100)} %.`,
          await chrome.tabs.get(id),
          scaled,
        );
      }
    }
  }
  throw deps.error("failed", "The screenshot is too large.");
}

function resolveTarget(
  tabId: number,
  target: ClientBrowserTarget,
  deps: FirefoxExecutorDeps,
): { frameId: number; pageTarget: ClientBrowserTarget; frameUrl: string } {
  if ("ref" in target) {
    const entry = tabFrameRefs.get(tabId)?.get(target.ref);
    if (!entry) {
      throw deps.error("failed", `No element matches ${deps.targetWords(target)}. Take a new snapshot.`);
    }
    return { frameId: entry.frameId, pageTarget: { ref: entry.localRef }, frameUrl: entry.url };
  }
  return { frameId: 0, pageTarget: target, frameUrl: "" };
}

interface Located {
  x: number;
  y: number;
  label: string;
  href: string;
  download: boolean;
  password: boolean;
  payment: boolean;
}

async function locate(
  tabId: number,
  url: string,
  target: ClientBrowserTarget,
  resolved: { frameId: number; pageTarget: ClientBrowserTarget },
  deps: FirefoxExecutorDeps,
): Promise<Located> {
  const gone = `No element matches ${deps.targetWords(target)}. Take a new snapshot.`;
  const value: LocatePayload = await execInFrame(
    tabId,
    url,
    resolved.frameId,
    pageLocate,
    [{ target: resolved.pageTarget, interactive: deps.interactive }],
    deps,
  ).catch((error: unknown) => {
    if (resolved.frameId === 0) throw error;
    return { found: false, reason: gone };
  });
  if (value.found !== true) throw deps.error("failed", isString(value.reason) ? value.reason : gone);
  if (
    !isNumber(value.x) ||
    !isNumber(value.y) ||
    !isString(value.label) ||
    !isString(value.href) ||
    !isBoolean(value.download) ||
    !isBoolean(value.password) ||
    !isBoolean(value.payment)
  ) {
    throw deps.error("failed", "The page did not answer.");
  }
  return {
    x: value.x,
    y: value.y,
    label: value.label,
    href: value.href,
    download: value.download,
    password: value.password,
    payment: value.payment,
  };
}

export async function firefoxClick(
  id: number,
  url: string,
  target: ClientBrowserTarget,
  context: CommandContext,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  const words = deps.targetWords(target);
  await context.allow("site", url, words);
  const resolved = resolveTarget(id, target, deps);
  if (resolved.frameUrl) await allowFrameOrigin(url, resolved.frameUrl, words, context, deps);
  const found = await locate(id, url, target, resolved, deps);
  if (deps.looksLikeGrant(url) || deps.looksLikeGrant(found.href)) await context.allow("sign-in", url, found.label);
  if (found.download) await context.allow("download", url, found.href || found.label);
  const {
    value: { tab },
    downloads,
  } = await context.watchDownloads(url, found.download, async () => {
    const action = await execInFrame(
      id,
      url,
      resolved.frameId,
      ffPageClick,
      [{ target: resolved.pageTarget, interactive: deps.interactive }],
      deps,
    );
    if (!action.ok) {
      throw deps.error("failed", action.reason ?? `No element matches ${words}. Take a new snapshot.`);
    }
    return { tab: await waitForLoad(id, deps) };
  });
  const moved = tab.url && tab.url !== url ? ` The tab is now at ${tab.url}.` : "";
  const files = downloads.length ? ` ${downloads.join(" ")}` : "";
  return deps.result(`Clicked ${found.label}.${moved}${files}`, tab);
}

export async function firefoxType(
  id: number,
  url: string,
  command: Extract<ClientBrowserCommand, { kind: "type" }>,
  context: CommandContext,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  const words = deps.targetWords(command.target);
  await context.allow("site", url, words);
  const resolved = resolveTarget(id, command.target, deps);
  if (resolved.frameUrl) await allowFrameOrigin(url, resolved.frameUrl, words, context, deps);
  const found = await locate(id, url, command.target, resolved, deps);
  const site = resolved.frameUrl && deps.isWebUrl(resolved.frameUrl) ? resolved.frameUrl : url;
  if (found.password) await context.allow("password", site, found.label);
  else if (found.payment) await context.allow("payment", site, found.label);
  if (deps.looksLikeGrant(url)) await context.allow("sign-in", url, found.label);
  const action = await execInFrame(
    id,
    url,
    resolved.frameId,
    ffPageType,
    [
      {
        target: resolved.pageTarget,
        interactive: deps.interactive,
        text: command.text,
        submit: command.submit,
        allowPassword: found.password,
        allowPayment: found.payment,
      },
    ],
    deps,
  );
  if (!action.ok) {
    throw deps.error("failed", action.reason ?? `Could not type into ${found.label}.`);
  }
  const tab = command.submit ? await waitForLoad(id, deps) : await chrome.tabs.get(id);
  return deps.result(
    `Typed ${command.text.length} characters into ${found.label}${command.submit ? " and pressed Enter" : ""}.`,
    tab,
  );
}

function parseKey(key: string, deps: FirefoxExecutorDeps) {
  const parts = key.split("+");
  const main = parts.pop() || "+";
  let altKey = false;
  let ctrlKey = false;
  let metaKey = false;
  let shiftKey = false;
  for (const part of parts) {
    const bit = deps.modifiers[part];
    if (bit === undefined) throw deps.error("failed", `Unknown modifier: ${part}.`);
    if (bit === 1) altKey = true;
    else if (bit === 2) ctrlKey = true;
    else if (bit === 4) metaKey = true;
    else if (bit === 8) shiftKey = true;
  }
  const named = deps.namedKeys[main === " " ? "Space" : main];
  if (named) {
    return {
      key: main === "Space" ? " " : main,
      code: named.code,
      keyCode: named.keyCode,
      text: named.text,
      altKey,
      ctrlKey,
      metaKey,
      shiftKey,
    };
  }
  if ([...main].length === 1) {
    const upper = main.toUpperCase();
    const letter = /^[A-Z]$/u.test(upper);
    const digit = /^\d$/u.test(main);
    const code = letter ? `Key${upper}` : digit ? `Digit${main}` : "";
    return {
      key: main,
      code,
      keyCode: letter || digit ? upper.charCodeAt(0) : 0,
      text: main,
      altKey,
      ctrlKey,
      metaKey,
      shiftKey,
    };
  }
  throw deps.error("failed", `Unknown key: ${main}.`);
}

export async function firefoxPress(
  id: number,
  url: string,
  key: string,
  context: CommandContext,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  await context.allow("site", url, key);
  if (deps.looksLikeGrant(url)) await context.allow("sign-in", url, key);
  const spec = parseKey(key, deps);
  if (deps.typesText(key)) {
    const field = await execInFrame(id, url, 0, pageFocusedField, [], deps);
    if (field.password) await context.allow("password", url, key);
    else if (field.payment) await context.allow("payment", url, key);
  }
  const action = await execInFrame(id, url, 0, ffPagePress, [spec], deps);
  if (!action.ok) throw deps.error("failed", action.reason ?? `Could not press ${key}.`);
  const tab = await waitForLoad(id, deps);
  return deps.result(`Pressed ${key}.`, tab);
}

export async function firefoxScroll(
  id: number,
  url: string,
  deltaX: number,
  deltaY: number,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  await execInFrame(id, url, 0, ffPageScroll, [{ deltaX, deltaY }], deps);
  await deps.sleep(SCROLL_SETTLE_MS);
  const after = await execInFrame(id, url, 0, pageViewport, [], deps);
  return deps.result(
    `Scrolled to ${Math.round(after.y)} of ${Math.max(0, Math.round(after.page - after.height))} px.`,
    await chrome.tabs.get(id),
  );
}

export async function firefoxWaitForText(
  id: number,
  url: string,
  text: string,
  deps: FirefoxExecutorDeps,
): Promise<ClientBrowserResult> {
  await ensureHostPermission(url, deps);
  const deadline = Date.now() + CLIENT_BROWSER_LIMITS.waitMs;
  for (;;) {
    let found = false;
    try {
      const results = await exec(id, url, { allFrames: true }, pageHasText, [text], deps);
      found = results.some((entry) => entry.result?.found === true);
    } catch (error) {
      if (deps.isError(error) && "code" in error && error.code === "not-found") throw error;
      const top = await execInFrame(id, url, 0, pageHasText, [text], deps);
      found = top.found === true;
    }
    if (found) return deps.result(`The page shows "${text}".`, await chrome.tabs.get(id));
    if (Date.now() > deadline) throw deps.error("failed", `The page did not show "${text}" in 30 s.`);
    await deps.sleep(deps.textPollMs);
  }
}

function ffPageScroll(input: { deltaX: number; deltaY: number }): { ok: boolean } {
  window.scrollBy({ left: input.deltaX, top: input.deltaY, behavior: "instant" });
  return { ok: true };
}

function ffPageClick(input: { target: ClientBrowserTarget; interactive: string }): ActionPayload {
  const { target, interactive } = input;
  const visible = (node: Element) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return box.width >= 1 && box.height >= 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  const nameOf = (node: Element) =>
    (
      node.getAttribute("aria-label") ||
      (node instanceof HTMLElement ? node.innerText : "") ||
      (node instanceof HTMLInputElement
        ? node.type === "submit" || node.type === "button"
          ? node.value || node.placeholder
          : node.placeholder
        : "") ||
      node.getAttribute("title") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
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
  let visited = 0;
  const collect = (root: ParentNode, out: Element[]): void => {
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (++visited > 15000) return;
      if (node.matches(interactive)) out.push(node);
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
      return { ok: false, reason: "The CSS selector is not valid." };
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
          element = parent.closest(interactive) ?? parent;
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
  if (!element?.isConnected) return { ok: false };
  if (element.matches(":disabled")) return { ok: true };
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
  const init: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    button: 0,
    buttons: 1,
    clientX: x,
    clientY: y,
  };
  if (typeof PointerEvent !== "undefined") {
    element.dispatchEvent(new PointerEvent("pointerover", init));
    element.dispatchEvent(new PointerEvent("pointerdown", init));
  }
  element.dispatchEvent(new MouseEvent("mouseover", init));
  element.dispatchEvent(new MouseEvent("mousedown", init));
  if (element instanceof HTMLElement) element.focus({ preventScroll: true });
  const upInit: MouseEventInit = { ...init, buttons: 0 };
  if (typeof PointerEvent !== "undefined") {
    element.dispatchEvent(new PointerEvent("pointerup", upInit));
  }
  element.dispatchEvent(new MouseEvent("mouseup", upInit));
  if (element instanceof HTMLElement) element.click();
  else element.dispatchEvent(new MouseEvent("click", upInit));
  return { ok: true };
}

function ffPageType(input: {
  target: ClientBrowserTarget;
  interactive: string;
  text: string;
  submit: boolean;
  allowPassword: boolean;
  allowPayment: boolean;
}): ActionPayload {
  const { target, interactive, text, submit, allowPassword, allowPayment } = input;
  const visible = (node: Element) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return box.width >= 1 && box.height >= 1 && style.visibility !== "hidden" && style.display !== "none";
  };
  const nameOf = (node: Element) =>
    (
      node.getAttribute("aria-label") ||
      (node instanceof HTMLElement ? node.innerText : "") ||
      (node instanceof HTMLInputElement
        ? node.type === "submit" || node.type === "button"
          ? node.value || node.placeholder
          : node.placeholder
        : "") ||
      node.getAttribute("title") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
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
  let visited = 0;
  const collect = (root: ParentNode, out: Element[]): void => {
    for (const node of Array.from(root.querySelectorAll("*"))) {
      if (++visited > 15000) return;
      if (node.matches(interactive)) out.push(node);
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
      return { ok: false, reason: "The CSS selector is not valid." };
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
          element = parent.closest(interactive) ?? parent;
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
  if (!element?.isConnected) return { ok: false, reason: "No matching element was found. Take a new snapshot." };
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
  const isPassword = field instanceof HTMLInputElement && field.type === "password";
  const isPayment = [element, field].some(opaque) || tokens.some((token) => token.startsWith("cc-"));
  if (isPassword && !allowPassword) {
    return { ok: false, reason: "Target changed to a password field before typing." };
  }
  if (!isPassword && isPayment && !allowPayment) {
    return { ok: false, reason: "Target changed to a payment field before typing." };
  }
  field.scrollIntoView({ block: "center", inline: "center" });
  const dispatchInput = (node: Element, value: string) => {
    try {
      node.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType: value ? "insertText" : "deleteContentBackward",
          data: value || null,
        }),
      );
    } catch {
      node.dispatchEvent(new Event("input", { bubbles: true, cancelable: true, composed: true }));
    }
  };
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    field.focus();
    field.select();
    const downKey = text ? text[0] : "Backspace";
    const upKey = text ? text[text.length - 1] : "Backspace";
    field.dispatchEvent(
      new KeyboardEvent("keydown", { key: downKey, bubbles: true, cancelable: true, composed: true }),
    );
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(field, text);
    else field.value = text;
    dispatchInput(field, text);
    field.dispatchEvent(new Event("change", { bubbles: true, cancelable: true, composed: true }));
    field.dispatchEvent(new KeyboardEvent("keyup", { key: upKey, bubbles: true, cancelable: true, composed: true }));
  } else if (field instanceof HTMLElement && field.isContentEditable) {
    field.focus();
    const range = document.createRange();
    range.selectNodeContents(field);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const executed = document.execCommand(text ? "insertText" : "delete", false, text);
    if (!executed) {
      field.textContent = text;
      dispatchInput(field, text);
    }
    field.dispatchEvent(new Event("change", { bubbles: true, cancelable: true, composed: true }));
  } else {
    return { ok: false, reason: "The target element is not editable." };
  }
  let submitted = false;
  if (submit) {
    const enterInit: KeyboardEventInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    const proceed = field.dispatchEvent(new KeyboardEvent("keydown", enterInit));
    field.dispatchEvent(new KeyboardEvent("keypress", enterInit));
    field.dispatchEvent(new KeyboardEvent("keyup", enterInit));
    if (proceed && (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) && field.form) {
      if (typeof field.form.requestSubmit === "function") field.form.requestSubmit();
      else field.form.submit();
      submitted = true;
    }
  }
  return { ok: true, submitted };
}

function ffPagePress(spec: {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): ActionPayload {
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
  let target: Element = document.activeElement ?? document.body ?? document.documentElement;
  while (true) {
    const next = shadowOf(target)?.activeElement;
    if (!next) break;
    target = next;
  }
  const init: KeyboardEventInit = {
    key: spec.key,
    code: spec.code,
    keyCode: spec.keyCode,
    which: spec.keyCode,
    altKey: spec.altKey,
    ctrlKey: spec.ctrlKey,
    metaKey: spec.metaKey,
    shiftKey: spec.shiftKey,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const proceed = target.dispatchEvent(new KeyboardEvent("keydown", init));
  const hasShortcut = spec.altKey || spec.ctrlKey || spec.metaKey;
  if (proceed && !hasShortcut) {
    if (spec.text && spec.key !== "Enter") {
      target.dispatchEvent(new KeyboardEvent("keypress", init));
    }
    if (spec.key === "Enter") {
      target.dispatchEvent(new KeyboardEvent("keypress", init));
      if (
        target instanceof HTMLInputElement &&
        (target.type === "submit" || target.type === "button" || target.type === "checkbox" || target.type === "radio")
      ) {
        target.click();
      } else if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement) {
        target.click();
      } else if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.form) {
        if (typeof target.form.requestSubmit === "function") target.form.requestSubmit();
        else target.form.submit();
      }
    } else if (
      spec.key === " " &&
      target instanceof HTMLElement &&
      (target instanceof HTMLButtonElement ||
        (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) ||
        ["button", "checkbox", "radio", "switch"].includes(target.getAttribute("role") ?? ""))
    ) {
      target.click();
    } else if (
      (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
      (spec.key === "Backspace" || (spec.text && [...spec.key].length === 1))
    ) {
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const start = target.selectionStart ?? target.value.length;
      const end = target.selectionEnd ?? target.value.length;
      let nextValue = target.value;
      let caret = start;
      if (spec.key === "Backspace") {
        if (start !== end) {
          nextValue = `${target.value.slice(0, start)}${target.value.slice(end)}`;
          caret = start;
        } else if (start > 0) {
          nextValue = `${target.value.slice(0, start - 1)}${target.value.slice(end)}`;
          caret = start - 1;
        }
      } else if (spec.text) {
        nextValue = `${target.value.slice(0, start)}${spec.text}${target.value.slice(end)}`;
        caret = start + spec.text.length;
      }
      if (setter) setter.call(target, nextValue);
      else target.value = nextValue;
      try {
        target.setSelectionRange(caret, caret);
      } catch {}
      try {
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: spec.key === "Backspace" ? "deleteContentBackward" : "insertText",
            data: spec.key === "Backspace" ? null : (spec.text ?? null),
          }),
        );
      } catch {
        target.dispatchEvent(new Event("input", { bubbles: true, cancelable: true, composed: true }));
      }
    }
  }
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  return { ok: true };
}
