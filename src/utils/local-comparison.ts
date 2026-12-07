import { App, TFile } from "obsidian";

export type LocalComparisonStatus =
  | "checking"
  | "same"
  | "different"
  | "local-missing"
  | "unmapped"
  | "unsupported"
  | "error";

export async function compareLocalAndRemote(
  app: App,
  localPath: string,
  remoteContent: string
): Promise<LocalComparisonStatus> {
  try {
    const file = app.vault.getAbstractFileByPath(localPath);
    if (!file) {
      return "local-missing";
    }

    if (!('extension' in file)) {
      return "unsupported"; // e.g. folder
    }

    const tFile = file as TFile;
    const ext = tFile.extension.toLowerCase();
    const binaryExts = ["png", "jpg", "jpeg", "gif", "pdf", "zip", "tar", "gz", "exe", "dmg", "mp4", "mp3", "wav", "woff", "woff2", "ttf", "eot"];
    if (binaryExts.includes(ext)) {
      return "unsupported";
    }

    const localContent = await app.vault.cachedRead(tFile);

    const normalize = (text: string) => {
      return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    };

    const normalizedLocal = normalize(localContent);
    const normalizedRemote = normalize(remoteContent);

    if (normalizedLocal === normalizedRemote) {
      return "same";
    } else {
      return "different";
    }
  } catch (error) {
    console.error(`Error comparing local file ${localPath}:`, error);
    return "error";
  }
}
