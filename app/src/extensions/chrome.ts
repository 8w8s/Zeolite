const CALLBACK_METHODS = new Set([
  "runtime.sendMessage",
  "runtime.getPlatformInfo",
  "runtime.getBrowserInfo",
  "runtime.getContexts",
  "runtime.requestUpdateCheck",
  "runtime.setUninstallURL",
  "extension.isAllowedFileSchemeAccess",
  "extension.isAllowedIncognitoAccess",
  "commands.getAll",
  "tabs.get", "tabs.getCurrent", "tabs.query", "tabs.create", "tabs.update", "tabs.remove", "tabs.sendMessage", "tabs.duplicate", "tabs.highlight",
  "windows.get", "windows.getCurrent", "windows.getLastFocused", "windows.getAll",
  "scripting.executeScript", "scripting.insertCSS", "scripting.removeCSS",
  "scripting.getRegisteredContentScripts", "scripting.registerContentScripts", "scripting.updateContentScripts", "scripting.unregisterContentScripts",
  "webNavigation.getFrame", "webNavigation.getAllFrames",

  "tabs.executeScript", "tabs.insertCSS", "tabs.removeCSS",
  "contextMenus.remove", "contextMenus.removeAll", "menus.remove", "menus.removeAll",
  "action.isEnabled", "action.enable", "action.disable", "action.getTitle", "action.setTitle", "action.getBadgeText", "action.setBadgeText", "action.getBadgeBackgroundColor", "action.setBadgeBackgroundColor", "action.getBadgeTextColor", "action.setBadgeTextColor", "action.getPopup", "action.setPopup", "action.setIcon", "action.getUserSettings",
  "browserAction.isEnabled", "browserAction.enable", "browserAction.disable", "browserAction.getTitle", "browserAction.setTitle", "browserAction.getBadgeText", "browserAction.setBadgeText", "browserAction.getBadgeBackgroundColor", "browserAction.setBadgeBackgroundColor", "browserAction.getBadgeTextColor", "browserAction.setBadgeTextColor", "browserAction.getPopup", "browserAction.setPopup", "browserAction.setIcon", "browserAction.getUserSettings",
  "pageAction.isShown", "pageAction.show", "pageAction.hide", "pageAction.getTitle", "pageAction.setTitle", "pageAction.getPopup", "pageAction.setPopup", "pageAction.setIcon",
  "idle.queryState",
  "browsingData.settings", "browsingData.remove", "browsingData.removeCache", "browsingData.removeCookies", "browsingData.removeDownloads", "browsingData.removeFormData", "browsingData.removeHistory", "browsingData.removeIndexedDB", "browsingData.removeLocalStorage", "browsingData.removePasswords", "browsingData.removePluginData", "browsingData.removeServiceWorkers",
  "contextualIdentities.query", "contextualIdentities.get",
  "bookmarks.get", "bookmarks.getTree", "bookmarks.getChildren", "bookmarks.getSubTree", "bookmarks.search", "bookmarks.getRecent",
  "history.search", "history.getVisits", "history.addUrl", "history.deleteUrl", "history.deleteAll",
  "sessions.getRecentlyClosed", "sessions.restore", "sessions.getTabValue", "sessions.setTabValue", "sessions.removeTabValue",
  "search.get", "search.query", "search.search",
  "identity.getAuthToken", "identity.removeCachedAuthToken", "identity.launchWebAuthFlow",
  "sidebarAction.setPanel", "sidebarAction.getPanel", "sidebarAction.setTitle", "sidebarAction.getTitle", "sidebarAction.setIcon", "sidebarAction.open", "sidebarAction.close", "sidebarAction.toggle", "sidebarAction.isOpen",
  "runtime.openOptionsPage",
  "downloads.download", "downloads.search", "downloads.erase",
  "i18n.getAcceptLanguages",
  "permissions.contains", "permissions.getAll", "permissions.request", "permissions.remove",
  "notifications.create", "notifications.update", "notifications.clear", "notifications.getAll", "notifications.getPermissionLevel",
  "cookies.get", "cookies.getAll", "cookies.set", "cookies.remove", "cookies.getAllCookieStores",
  "alarms.get", "alarms.getAll", "alarms.clear", "alarms.clearAll",
  "declarativeNetRequest.updateDynamicRules", "declarativeNetRequest.getDynamicRules",
  "declarativeNetRequest.updateSessionRules", "declarativeNetRequest.getSessionRules",
  "declarativeNetRequest.updateEnabledRulesets", "declarativeNetRequest.getEnabledRulesets",
  "declarativeNetRequest.getAvailableStaticRuleCount",
  "declarativeNetRequest.isRegexSupported", "declarativeNetRequest.updateStaticRules",
  "declarativeNetRequest.getDisabledRuleIds", "declarativeNetRequest.testMatchOutcome", "declarativeNetRequest.getMatchedRules",
  "management.getSelf", "management.get", "management.getAll", "management.setEnabled", "management.uninstall", "management.uninstallSelf",
  ...["local", "sync", "session"].flatMap((area) =>
    ["get", "set", "remove", "clear", "getBytesInUse", "getKeys"].map((method) => "storage." + area + "." + method)),
  "storage.managed.get",
]);

export function chromeApi(browser: Record<string, unknown>): Record<string, unknown> {
  let lastError: { message: string } | undefined;
  const copies = new WeakMap<object, Record<string, unknown>>();
  const copy = (source: Record<string, unknown>, path = ""): Record<string, unknown> => {
    const previous = copies.get(source);
    if (previous) return previous;
    const out: Record<string, unknown> = {};
    copies.set(source, out);
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(source))) {
      const methodPath = path ? path + "." + key : key;
      if (typeof descriptor.value === "function" && CALLBACK_METHODS.has(methodPath)) {
        const method = descriptor.value as (...args: unknown[]) => unknown;
        descriptor.value = (...args: unknown[]) => {
          const callback = args[args.length - 1];
          if (typeof callback !== "function") return method.apply(source, args);
          args.pop();
          const respond = (value: unknown, failed = false, error?: unknown): void => {
            queueMicrotask(() => {
              const saved = lastError;
              lastError = !failed ? undefined : { message: error instanceof Error ? error.message : String(error) };
              try {
                if (value === undefined) callback();
                else callback(value);
              } finally {
                lastError = saved;
              }
            });
          };
          try {
            Promise.resolve(method.apply(source, args)).then(
              (value) => respond(value),
              (error: unknown) => respond(undefined, true, error),
            );
          } catch (error) {
            respond(undefined, true, error);
          }
          return undefined;
        };
      } else if (descriptor.value && typeof descriptor.value === "object" &&
        Object.getPrototypeOf(descriptor.value) === Object.prototype) {
        descriptor.value = copy(descriptor.value as Record<string, unknown>, methodPath);
      }
      Object.defineProperty(out, key, descriptor);
    }
    return out;
  };
  const chrome = copy(browser);
  Object.defineProperty(chrome.runtime, "lastError", { enumerable: true, get: () => lastError });
  return chrome;
}
