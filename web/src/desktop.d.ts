/** Desktop bridge exposed by the Electron preload (see desktop/preload.cjs). */
export {};

declare global {
  interface Window {
    desktopBridge?: {
      getPreference: (key: string) => string | null;
      setPreference: (key: string, value: string | null) => void;
      setNowPlaying: (title: string, playing: boolean) => void;
      setGamingMode?: (enabled: boolean) => void;
      clearRendererCache?: () => void;
      getGamingInfo?: () => Promise<{ active: boolean; ultraLowRamBoot: boolean } | null>;
      relaunchApp?: () => void;
      getDataDir: () => Promise<string>;
      /** Launch-at-login (Windows startup) state. */
      getStartup: () => Promise<boolean>;
      setStartup: (enabled: boolean) => Promise<boolean>;
      /** Native folder picker (settings scan). Resolves null on cancel. */
      pickFolder?: () => Promise<string | null>;
      /** Reveal a file in Windows Explorer. */
      revealPath?: (path: string) => Promise<void>;
      /** Absolute path of an HTML5-dropped File (Electron only). */
      getPathForFile?: (file: File) => string;
    };
  }
}
