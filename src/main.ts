/*
    Copyright (c) 2021-2026, Adrian Dusa
    All rights reserved.

    License: Academic Non-Commercial License (see LICENSE file for details).
    SPDX-License-Identifier: LicenseRef-ANCL-AdrianDusa
*/

// ./node_modules/.bin/electron-builder install-app-deps --arch arm64
// ./node_modules/.bin/electron-builder install-app-deps --arch x64

import { app, BrowserWindow, ipcMain, dialog, shell, Menu } from "electron";
import * as path from "path";

import { formats, outputExtensions, Format, ConversionOptions, SourceRevision } from "./library/formats";
import { previewSource, convertFile, SourceChangedError } from "./modules/conversion";
import { initEmbeddedR, shutdownEmbeddedR } from "./modules/backend/embeddedR";

// Environment detection: prefer app.isPackaged at runtime; fall back to NODE_ENV for dev tooling
const production = app.isPackaged || process.env.NODE_ENV === 'production';
const development = !production;
const OS_Windows = process.platform == 'win32';
let mainWindow: BrowserWindow;
let autoUpdaterInstance: import("electron-updater").AppUpdater | null = null;
let backendShutdownStarted = false;

// Unpackaged runs would otherwise take the lowercase package name, which shows
// up in the menu roles as "Quit statconverter".
app.setName("StatConverter");

type AppUpdateMode = "available" | "downloading" | "downloaded" | "hidden";

interface AppUpdateState {
    mode: AppUpdateMode;
    percent: number;
    version: string;
}

const APP_UPDATE_STATE_CHANNEL = "app-update-state";
const APP_UPDATE_ACTION_CHANNEL = "app-update-action";
const UPDATE_FEED_URL = "https://github.com/RODA/StatConverter/releases/download/latest";
const UPDATE_CHANNEL = process.arch === "arm64" ? "latest-arm64" : "latest-x64";

function shutdownBackend() {
    if (backendShutdownStarted) {
        return;
    }

    backendShutdownStarted = true;
    try { shutdownEmbeddedR(); } catch {}
}

function normalizeSemverLike(version: string): string {
    const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(.*)$/.exec(version);

    if (!match) {
        return version;
    }

    const [, major, minor, patch, suffix] = match;
    return `${Number(major)}.${Number(minor)}.${Number(patch)}${suffix}`;
}

async function initializeAutoUpdater() {
    const rawVersion = app.getVersion();
    const normalizedVersion = normalizeSemverLike(rawVersion);

    if (normalizedVersion !== rawVersion) {
        (app as Electron.App & { getVersion(): string }).getVersion = () => normalizedVersion;
    }

    const { autoUpdater } = await import("electron-updater");
    autoUpdaterInstance = autoUpdater;
    autoUpdaterInstance.autoDownload = false;
    autoUpdaterInstance.autoInstallOnAppQuit = false;
    autoUpdaterInstance.channel = UPDATE_CHANNEL;
    autoUpdaterInstance.allowDowngrade = false;
    autoUpdaterInstance.setFeedURL({ provider: "generic", url: UPDATE_FEED_URL });

    let availableInfo: import("electron-updater").UpdateInfo | null = null;
    let available = false;
    let downloading = false;
    let downloaded = false;
    let installRequested = false;

    const sendUpdateState = (state: AppUpdateState) => {
        if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
            return;
        }
        mainWindow.webContents.send(APP_UPDATE_STATE_CHANNEL, state);
    };

    const formatVersion = (info: import("electron-updater").UpdateInfo | null): string => {
        return String(info?.version || "").trim();
    };

    const clearProgress = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setProgressBar(-1);
        }
    };

    const hideUpdate = () => {
        available = false;
        downloading = false;
        clearProgress();
        sendUpdateState({ mode: "hidden", percent: 0, version: "" });
    };

    const isMissingUpdateMetadataError = (error: unknown): boolean => {
        const message = String(
            error instanceof Error ? `${error.name} ${error.message}` : error || ""
        ).toLowerCase();
        const referencesMetadata = message.includes("latest.yml")
            || message.includes("-mac.yml")
            || message.includes("latest-linux.yml")
            || message.includes("app-update.yml")
            || message.includes("channel file");
        const isMissing = message.includes("status 404")
            || message.includes(" 404")
            || message.includes("not found")
            || message.includes("enoent")
            || message.includes("cannot find channel");
        return referencesMetadata && isMissing;
    };

    autoUpdaterInstance.on("update-available", (info) => {
        availableInfo = info;
        available = true;
        downloading = false;
        downloaded = false;
        sendUpdateState({ mode: "available", percent: 0, version: formatVersion(info) });
    });

    autoUpdaterInstance.on("update-not-available", hideUpdate);

    autoUpdaterInstance.on("download-progress", (progress) => {
        const percent = Math.max(0, Math.min(100, progress.percent || 0));
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setProgressBar(percent / 100);
        }
        sendUpdateState({
            mode: "downloading",
            percent,
            version: formatVersion(availableInfo)
        });
    });

    autoUpdaterInstance.on("update-downloaded", (info) => {
        availableInfo = info;
        available = false;
        downloading = false;
        downloaded = true;
        clearProgress();
        sendUpdateState({ mode: "downloaded", percent: 100, version: formatVersion(info) });
    });

    autoUpdaterInstance.on("error", (error) => {
        const userWasWaiting = downloading || installRequested;
        installRequested = false;

        if (isMissingUpdateMetadataError(error)) {
            hideUpdate();
            return;
        }

        if (downloading && availableInfo) {
            available = true;
            downloading = false;
            clearProgress();
            sendUpdateState({
                mode: "available",
                percent: 0,
                version: formatVersion(availableInfo)
            });
        } else if (downloaded) {
            sendUpdateState({
                mode: "downloaded",
                percent: 100,
                version: formatVersion(availableInfo)
            });
        } else {
            hideUpdate();
        }

        if (userWasWaiting) {
            dialog.showMessageBox(mainWindow, {
                type: "error",
                title: "Update Failed",
                message: error instanceof Error ? error.message : String(error)
            });
        }
    });

    ipcMain.on(APP_UPDATE_ACTION_CHANNEL, () => {
        if (!autoUpdaterInstance) {
            return;
        }

        if (downloaded) {
            if (installRequested) {
                return;
            }
            installRequested = true;
            autoUpdaterInstance.quitAndInstall(false, true);
            return;
        }

        if (!available || downloading || !availableInfo) {
            return;
        }

        available = false;
        downloading = true;
        sendUpdateState({
            mode: "downloading",
            percent: 0,
            version: formatVersion(availableInfo)
        });
        void autoUpdaterInstance.downloadUpdate().catch(() => {
            // electron-updater emits the corresponding error event, which restores the offer.
        });
    });

    void autoUpdaterInstance.checkForUpdates().catch((error) => {
        if (!isMissingUpdateMetadataError(error)) {
            console.error("Failed to check for updates:", error);
        }
    });
}

function createWindow() {
    // Create the browser window.
    mainWindow = new BrowserWindow({
        title: 'StatConverter',
        webPreferences: {
            contextIsolation: true,
            sandbox: false,
            preload: path.join(__dirname, "preload.js"),
        },
        autoHideMenuBar: true,
        width: 800,
        height: 550 + (OS_Windows ? 10 : 0),
        maxWidth: 800,
        maxHeight: 550,
        minWidth: 800,
        minHeight: 550,
        backgroundColor: "#fff",
        center: true
    });

    mainWindow.loadFile(path.join(__dirname, "../src/index.html"));

    // Open the DevTools.
    if (development) {
        mainWindow.webContents.openDevTools();
    }

}

function buildApplicationMenu() {
    // Windows and Linux have no menu bar at all.
    if (process.platform !== "darwin") {
        Menu.setApplicationMenu(null);
        return;
    }

    // macOS always shows a menu bar, so the default one is replaced with the
    // smallest menu that still behaves like a Mac application: the application
    // menu with Quit, and About.
    //
    // The clipboard and undo shortcuts are routed through the menu by macOS, so
    // the roles have to exist for Cmd+C, Cmd+V and friends to keep working in
    // the text fields. They are hidden; the accelerators still fire, because
    // acceleratorWorksWhenHidden defaults to true on macOS.
    const hiddenEditRoles: Electron.MenuItemConstructorOptions[] = ([
        "undo", "redo", "cut", "copy", "paste", "selectAll"
    ] as const).map((role) => ({ role, visible: false }));

    // In development the reload and DevTools shortcuts stay available the same
    // way: registered, never shown.
    const hiddenDevRoles: Electron.MenuItemConstructorOptions[] = development
        ? ([ "reload", "forceReload", "toggleDevTools" ] as const)
            .map((role) => ({ role, visible: false }))
        : [];

    Menu.setApplicationMenu(Menu.buildFromTemplate([
        {
            label: app.name,
            submenu: [
                { role: "quit" },
                ...hiddenEditRoles,
                ...hiddenDevRoles
            ]
        },
        {
            label: "About",
            submenu: [
                { role: "about", label: "Application" }
            ]
        }
    ]));
}

app.whenReady().then(() => {
    buildApplicationMenu();
    createWindow();
    initEmbeddedR().catch((error: Error) => {
        dialog.showMessageBox(mainWindow, {
            type: "error",
            title: "Error",
            message: error.message || "Failed to initialize the embedded R runtime."
        });
    });

    if (production) {
        mainWindow.webContents.once("did-finish-load", () => {
            void initializeAutoUpdater().catch(error => console.error("Could not initialize updates", error));
        });
    }
});


ipcMain.on("gotoRODA", () => { void shell.openExternal("https://www.roda.ro"); });

ipcMain.handle("chooseSource", async (_event, type: Format) => {
    const format = formats[type];
    const result = await dialog.showOpenDialog(mainWindow, {
        title: "Select source file", properties: ["openFile"],
        filters: [{ name: format.label, extensions: format.extensions }]
    });
    return result.canceled ? "" : result.filePaths[0];
});

ipcMain.handle("chooseDestination", async (_event, type: Format, suggested: string) => {
    const extensions = outputExtensions(type);
    const result = await dialog.showSaveDialog(mainWindow, {
        title: "Select destination file", defaultPath: suggested,
        filters: [{ name: formats[type].label, extensions }]
    });
    if (result.canceled || !result.filePath) return "";
    const chosen = path.parse(result.filePath);
    if (!chosen.ext) return result.filePath + "." + extensions[0];
    if (!extensions.includes(chosen.ext.toLowerCase().slice(1))) {
        throw new Error("Choose a destination ending in " + extensions.map(ext => "." + ext).join(" or ") + ".");
    }
    return result.filePath;
});

ipcMain.handle("previewFile", (_event, source: string, options: ConversionOptions) =>
    previewSource(source, options));

ipcMain.handle("convertFile", async (_event, source: string, destination: string, options: ConversionOptions, revision: SourceRevision) => {
    if (!revision) throw new SourceChangedError();
    try {
        return await convertFile(source, destination, options, async (paths, csv) => {
            if (csv) {
                const choice = await dialog.showMessageBox(mainWindow, {
                    type: "warning", title: "Replace DDI codebook?",
                    message: "The new codebook embeds its data. The previous CSV may contain rows or columns excluded from this export.",
                    detail: paths.join("\n") + "\n\nPrevious CSV: " + csv,
                    buttons: ["Cancel", "Replace and Keep CSV", "Replace and Remove CSV"], defaultId: 0, cancelId: 0
                });
                return choice.response === 2 ? "remove-csv" : choice.response === 1;
            }
            const choice = await dialog.showMessageBox(mainWindow, {
                type: "warning", title: "Replace existing files?",
                message: paths.length === 1 ? "Replace this existing file?" : "Replace these existing files?",
                detail: paths.join("\n"), buttons: ["Cancel", "Replace"], defaultId: 0, cancelId: 0
            });
            return choice.response === 1;
        }, revision);
    } catch (error) {
        if (error instanceof SourceChangedError) return { sourceChanged: error.message };
        throw error;
    }
});

ipcMain.handle("showError", (_event, message: string) =>
    dialog.showMessageBox(mainWindow, { type: "error", title: "Conversion error", message }));

app.on("window-all-closed", () => {
    app.quit();
});

app.on("before-quit", shutdownBackend);
app.on("will-quit", shutdownBackend);
app.on("quit", shutdownBackend);
process.once("exit", shutdownBackend);
process.once("SIGINT", () => {
    shutdownBackend();
    setTimeout(() => process.exit(130), 1600);
});
process.once("SIGTERM", () => {
    shutdownBackend();
    setTimeout(() => process.exit(143), 1600);
});
