export const isFirefox = import.meta.env.VITE_OPENBOT_BROWSER === "firefox";

function sidePanelApi(): typeof chrome.sidePanel | undefined {
  if (typeof chrome === "undefined") return undefined;
  const api: { readonly sidePanel?: typeof chrome.sidePanel } = chrome;
  return api.sidePanel;
}

function sidebarActionApi(): typeof browser.sidebarAction | undefined {
  if (typeof browser === "undefined") return undefined;
  const api: { readonly sidebarAction?: typeof browser.sidebarAction } = browser;
  return api.sidebarAction;
}

export function offscreenApi(): typeof chrome.offscreen | undefined {
  if (typeof chrome === "undefined") return undefined;
  const api: { readonly offscreen?: typeof chrome.offscreen } = chrome;
  return api.offscreen;
}

export function tabGroupsApi(): typeof chrome.tabGroups | undefined {
  if (typeof chrome === "undefined") return undefined;
  const api: { readonly tabGroups?: typeof chrome.tabGroups } = chrome;
  return api.tabGroups;
}

export function debuggerApi(): typeof chrome.debugger | undefined {
  if (typeof chrome === "undefined") return undefined;
  const api: { readonly debugger?: typeof chrome.debugger } = chrome;
  return api.debugger;
}

export function hasSidePanel(): boolean {
  return sidePanelApi() !== undefined;
}

export function setSidePanelBehavior(behavior: { openPanelOnActionClick: boolean }): Promise<void> {
  const api = sidePanelApi();
  return api ? api.setPanelBehavior(behavior) : Promise.resolve();
}

export function setSidePanelOptions(options: { tabId?: number; enabled?: boolean; path?: string }): Promise<void> {
  const api = sidePanelApi();
  return api ? api.setOptions(options) : Promise.resolve();
}

export function getSidePanelOptions(options: { tabId?: number }): Promise<{ enabled?: boolean; path?: string }> {
  const api = sidePanelApi();
  return api ? api.getOptions(options) : Promise.resolve({ enabled: true });
}

export function openSidePanel(target: { tabId: number } | { windowId: number }): Promise<void> {
  const api = sidePanelApi();
  if (api) return api.open(target);
  const sidebar = sidebarActionApi();
  if (sidebar) return sidebar.open();
  return Promise.reject(new Error("Side panel API is unavailable."));
}

export const FIREFOX_WEB_ORIGINS = ["<all_urls>"];

export function hasFirefoxWebHostAccess(): Promise<boolean> {
  return chrome.permissions.contains({ origins: FIREFOX_WEB_ORIGINS }).catch(() => false);
}

export function requestFirefoxWebHostAccess(): Promise<boolean> {
  return chrome.permissions.request({ origins: FIREFOX_WEB_ORIGINS }).catch(() => false);
}
