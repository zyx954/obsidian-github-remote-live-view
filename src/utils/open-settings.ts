import { App, Notice } from "obsidian";

/**
 * Opens this plugin's settings tab.
 * `app.setting` is not part of the public API, so fall back to a hint if it is unavailable.
 */
export function openPluginSettings(app: App, pluginId: string, pluginName: string): void {
  try {
    const setting = (app as any).setting;
    if (setting && typeof setting.open === "function" && typeof setting.openTabById === "function") {
      setting.open();
      setting.openTabById(pluginId);
      return;
    }
  } catch (err) {
    console.error("Failed to open plugin settings:", err);
  }
  new Notice(`Open Settings → Community plugins → ${pluginName} to configure repositories.`);
}
