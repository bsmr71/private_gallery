import * as BackgroundFetch from 'expo-background-fetch';
import * as TaskManager from 'expo-task-manager';
import { isRunningInExpoGo } from 'expo';
import { StorageService } from './storage';
import { SyncService } from './syncService';
import { NativeSyncService } from './nativeSyncService';
import { CryptoService } from './cryptoService';

export const BACKGROUND_VAULT_SYNC_TASK = 'BACKGROUND_VAULT_SYNC_TASK';

// Secondary JS background fetch task (works alongside primary Native Kotlin AndroidX WorkManager!)
TaskManager.defineTask(BACKGROUND_VAULT_SYNC_TASK, async () => {
    const now = new Date().toISOString();
    console.log(`[BackgroundSyncService] Background fetch task executed at ${now}`);

    try {
        const autoSyncEnabled = await StorageService.getAutoSyncEnabled();
        const backgroundSyncEnabled = await StorageService.getBackgroundSyncEnabled();

        if (!autoSyncEnabled || !backgroundSyncEnabled) {
            return BackgroundFetch.BackgroundFetchResult.NoData;
        }

        const folderUri = await StorageService.getVaultDirectoryUri();
        const { LocalVaultService } = require('./localVaultService');
        const pendingBackups = await LocalVaultService.getPendingBackupEntries({ includeBackoff: true });

        if (!folderUri && (!pendingBackups || pendingBackups.length === 0)) {
            return BackgroundFetch.BackgroundFetchResult.NoData;
        }

        const result = await SyncService.triggerAutoSyncIfPending();

        if (result && ((result.successCount || 0) > 0 || (result.backedUpCount || 0) > 0 || (result.pulledCount || 0) > 0)) {
            console.log(`[BackgroundSyncService] Background sync finished: local=${result.successCount || 0}, backedUp=${result.backedUpCount || 0}, pulled=${result.pulledCount || 0}`);
            return BackgroundFetch.BackgroundFetchResult.NewData;
        }

        return BackgroundFetch.BackgroundFetchResult.NoData;
    } catch (err) {
        console.warn('[BackgroundSyncService] Background task error:', err);
        return BackgroundFetch.BackgroundFetchResult.Failed;
    }
});

export const BackgroundSyncService = {
    /**
     * Mirror current SAF folder, auto-delete, Wi-Fi-only, and vault key into hardware Keystore
     * so native Kotlin WorkManager always has fresh config even when app is closed.
     */
    async syncNativeConfig() {
        try {
            const folderUri = await StorageService.getVaultDirectoryUri();
            const autoDelete = await StorageService.getAutoDeleteLocal();
            const wifiOnly = await StorageService.getWifiOnlyBackup();
            const bgEnabled = await StorageService.getBackgroundSyncEnabled();

            if (folderUri) await CryptoService.secureSet('vault_folder_uri', folderUri);
            await CryptoService.secureSet('auto_delete_local', autoDelete ? 'true' : 'false');
            await CryptoService.secureSet('wifi_only_backup', wifiOnly ? 'true' : 'false');
            await CryptoService.secureSet('background_sync_enabled', bgEnabled ? 'true' : 'false');
            await CryptoService.getVaultKey();
            return { wifiOnly, bgEnabled };
        } catch (e) {
            return { wifiOnly: false, bgEnabled: true };
        }
    },

    /**
     * Register BOTH primary Native Kotlin WorkManager (reactive MediaStore + periodic + boot-safe)
     * and secondary Expo BackgroundFetch fallback.
     */
    async register() {
        try {
            const { wifiOnly } = await this.syncNativeConfig();

            // 1. Primary Engine: Native AndroidX WorkManager + MediaStore ContentUri Trigger
            await NativeSyncService.scheduleNativeBackgroundSync(wifiOnly);

            // 2. Secondary Fallback: Expo BackgroundFetch
            if (typeof isRunningInExpoGo === 'function' && isRunningInExpoGo()) {
                return true;
            }

            const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_VAULT_SYNC_TASK);
            if (!isRegistered) {
                await BackgroundFetch.registerTaskAsync(BACKGROUND_VAULT_SYNC_TASK, {
                    minimumInterval: 15 * 60,
                    stopOnTerminate: false,
                    startOnBoot: true,
                });
            }
            return true;
        } catch (e) {
            console.warn('[BackgroundSyncService] Failed to register background task:', e);
            return false;
        }
    },

    /**
     * Trigger immediate native WorkManager background sync (safe to call when app enters background!).
     */
    async triggerImmediate() {
        try {
            const { wifiOnly, bgEnabled } = await this.syncNativeConfig();
            if (!bgEnabled) return false;
            return await NativeSyncService.triggerImmediateBackgroundSync(wifiOnly);
        } catch (e) {
            return false;
        }
    },

    async unregister() {
        try {
            await NativeSyncService.cancelNativeBackgroundSync();
            if (typeof isRunningInExpoGo === 'function' && isRunningInExpoGo()) {
                return true;
            }
            const isRegistered = await TaskManager.isTaskRegisteredAsync(BACKGROUND_VAULT_SYNC_TASK);
            if (isRegistered) {
                await BackgroundFetch.unregisterTaskAsync(BACKGROUND_VAULT_SYNC_TASK);
            }
            return true;
        } catch (e) {
            console.warn('[BackgroundSyncService] Failed to unregister background task:', e);
            return false;
        }
    },

    async isRegistered() {
        try {
            return await TaskManager.isTaskRegisteredAsync(BACKGROUND_VAULT_SYNC_TASK);
        } catch (e) {
            return false;
        }
    },

    async init() {
        const bgEnabled = await StorageService.getBackgroundSyncEnabled();
        if (bgEnabled) {
            await this.register();
        } else {
            await this.unregister();
        }
    },
};
