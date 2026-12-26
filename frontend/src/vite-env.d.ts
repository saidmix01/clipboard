/// <reference types="vite/client" />

interface BackendAPI {
    request: (config: Record<string, unknown>) => Promise<{ success: boolean; data: unknown; status: number; error?: string }>;
    getValidToken: () => Promise<string | null>;
    refreshToken: () => Promise<string | null>;
}

interface ElectronAPI {
    backend: BackendAPI;
    getPreferences: () => Promise<Record<string, unknown>>;
    getConfig: (key: string) => Promise<string | null>;
    setConfig: (key: string, value: string) => Promise<void>;
    removeConfig: (key: string) => Promise<void>;
    setActiveDevice: (id: string) => Promise<boolean>;
    // Allow typed access to additional IPC methods
    [key: string]: ((...args: never[]) => unknown) | BackendAPI | unknown;
}

interface Window {
    electronAPI?: ElectronAPI;
    copyfy: {
        getSystemLocale: () => Promise<string>;
    };
}
