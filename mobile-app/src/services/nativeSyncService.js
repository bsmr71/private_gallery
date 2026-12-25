import { Platform, NativeModules, NativeEventEmitter, PermissionsAndroid } from 'react-native';

const { LuminaSyncModule } = NativeModules;
const nativeSyncEmitter = (Platform.OS === 'android' && LuminaSyncModule)
    ? new NativeEventEmitter(LuminaSyncModule)
    : null;
let didPromptBatteryThisSession = false;

let notifee = null;
let AndroidImportance = null;

try {
    const NotifeeModule = require('@notifee/react-native');
    notifee = NotifeeModule.default || NotifeeModule;
    AndroidImportance = NotifeeModule.AndroidImportance;
} catch (e) {
    console.log('[NativeSyncService] Notifee native module optional fallback:', e?.message);
}

const SYNC_CHANNEL_ID = 'lumina_vault_sync_channel';
const SYNC_NOTIFICATION_ID = 'lumina_vault_sync_notification';
let isChannelCreated = false;
let lastNotificationUpdate = 0;
let lastNotificationPercent = -1;

async function ensureSyncChannel() {
    if (!notifee || Platform.OS !== 'android' || isChannelCreated) return;
    try {
        await notifee.createChannel({
            id: SYNC_CHANNEL_ID,
            name: 'Lumina Background Sync',
            description: 'Notifikasi status enkripsi lokal & backup latar belakang Google Drive',
            importance: AndroidImportance ? AndroidImportance.LOW : 2,
            vibration: false,
            lights: false,
        });
        isChannelCreated = true;
    } catch (err) {
        console.warn('[NativeSyncService] createChannel error:', err);
    }
}

export const NativeSyncService = {
    isNativeSyncAvailable() {
        return Boolean(Platform.OS === 'android' && LuminaSyncModule && typeof LuminaSyncModule.startForegroundSync === 'function');
    },

    /**
     * Start real Android ForegroundService (FOREGROUND_SERVICE_TYPE_DATA_SYNC + PARTIAL_WAKE_LOCK)
     * so encryption & Google Drive backup keep running smoothly even when screen turns off or app is minimized.
     */
    async startForegroundSync(title = 'Lumina: Enkripsi & Backup', message = 'Menyiapkan berkas...', total = 100) {
        if (Platform.OS !== 'android') return;

        try {
            if (notifee) {
                try { await notifee.requestPermission(); } catch (pErr) { }
            }

            lastNotificationUpdate = Date.now();
            lastNotificationPercent = 0;

            if (this.isNativeSyncAvailable()) {
                await LuminaSyncModule.startForegroundSync(
                    String(title),
                    String(message),
                    Math.max(0, Number(total) || 0)
                );
                return;
            }

            if (!notifee) return;
            await ensureSyncChannel();
            await notifee.displayNotification({
                id: SYNC_NOTIFICATION_ID,
                title,
                body: message,
                android: {
                    channelId: SYNC_CHANNEL_ID,
                    ongoing: true,
                    onlyAlertOnce: true,
                    autoCancel: false,
                    color: '#0A84FF',
                    progress: {
                        max: Math.max(1, total),
                        current: 0,
                        indeterminate: total <= 0,
                    },
                    pressAction: { id: 'default' },
                },
            });
        } catch (e) {
            console.warn('[NativeSyncService] startForegroundSync error:', e?.message || e);
        }
    },

    /**
     * Update active ForegroundService progress notification (throttled to avoid OS spam).
     */
    async updateProgress(current, total, message = 'Menyinkronkan...') {
        if (Platform.OS !== 'android') return;

        try {
            const cur = Number(current) || 0;
            const max = Math.max(1, Number(total) || 1);
            const percent = Math.min(100, Math.round((cur / max) * 100));
            const now = Date.now();

            const isCompleted = cur >= max || percent >= 100;
            if (!isCompleted && percent === lastNotificationPercent && (now - lastNotificationUpdate < 350)) {
                return;
            }

            lastNotificationUpdate = now;
            lastNotificationPercent = percent;

            if (this.isNativeSyncAvailable()) {
                await LuminaSyncModule.updateSyncProgress(cur, max, `${message} • ${percent}%`);
                return;
            }

            if (!notifee) return;
            await ensureSyncChannel();
            await notifee.displayNotification({
                id: SYNC_NOTIFICATION_ID,
                title: 'Lumina: Enkripsi & Backup',
                body: `${message} • ${percent}%`,
                android: {
                    channelId: SYNC_CHANNEL_ID,
                    ongoing: true,
                    onlyAlertOnce: true,
                    autoCancel: false,
                    color: '#0A84FF',
                    progress: { max, current: Math.min(cur, max), indeterminate: false },
                    pressAction: { id: 'default' },
                },
            });
        } catch (e) {
            console.warn('[NativeSyncService] updateProgress error:', e?.message || e);
        }
    },

    /**
     * Stop ForegroundService & release WakeLock cleanly, posting optional summary notification.
     */
    async stopForegroundSync(summary = null) {
        if (Platform.OS !== 'android') return;

        try {
            if (this.isNativeSyncAvailable()) {
                await LuminaSyncModule.stopForegroundSync();
            }

            if (notifee) {
                await notifee.cancelNotification(SYNC_NOTIFICATION_ID).catch(() => { });
                if (summary && (summary.successCount > 0 || summary.failCount > 0)) {
                    await ensureSyncChannel();
                    const isAllSuccess = (summary.failCount || 0) === 0;
                    await notifee.displayNotification({
                        id: 'lumina_vault_sync_completed',
                        title: isAllSuccess ? 'Lumina: Sinkronisasi Selesai' : 'Lumina: Selesai Sebagian',
                        body: isAllSuccess
                            ? `${summary.successCount} berkas diamankan & tersinkronisasi.`
                            : `${summary.successCount || 0} berhasil, ${summary.failCount} dijadwalkan ulang otomatis.`,
                        android: {
                            channelId: SYNC_CHANNEL_ID,
                            ongoing: false,
                            autoCancel: true,
                            color: isAllSuccess ? '#30D158' : '#FF9F0A',
                            pressAction: { id: 'default' },
                        },
                    });
                }
            }
        } catch (e) {
            console.warn('[NativeSyncService] stopForegroundSync error:', e?.message || e);
        }
    },

    /**
     * Schedule native AndroidX WorkManager (15m periodic + reactive MediaStore ContentUri trigger).
     * Runs even when app is completely swiped closed or device reboots!
     */
    async scheduleNativeBackgroundSync(wifiOnly = false) {
        if (Platform.OS !== 'android' || !LuminaSyncModule?.scheduleNativeBackgroundSync) return false;
        try {
            return Boolean(await LuminaSyncModule.scheduleNativeBackgroundSync(Boolean(wifiOnly)));
        } catch (e) {
            console.warn('[NativeSyncService] scheduleNativeBackgroundSync warning:', e?.message || e);
            return false;
        }
    },

    /**
     * Hand off immediate background folder encryption + Google Drive backup to native WorkManager.
     */
    async triggerImmediateBackgroundSync(wifiOnly = false) {
        if (Platform.OS !== 'android' || !LuminaSyncModule?.triggerImmediateBackgroundSync) return false;
        try {
            return Boolean(await LuminaSyncModule.triggerImmediateBackgroundSync(Boolean(wifiOnly)));
        } catch (e) {
            console.warn('[NativeSyncService] triggerImmediateBackgroundSync warning:', e?.message || e);
            return false;
        }
    },

    async updateForegroundSync(title, message, current, total) {
        return await this.updateProgress(current, total, message || title || 'Menyinkronkan...');
    },

    isNativeIngestAvailable() {
        return Boolean(Platform.OS === 'android' && LuminaSyncModule && typeof LuminaSyncModule.scanAndIngestFolder === 'function');
    },

    async scanSafFolderFast(folderUri) {
        if (!folderUri || Platform.OS !== 'android' || !LuminaSyncModule?.scanSafFolderFast) return null;
        try {
            return await LuminaSyncModule.scanSafFolderFast(String(folderUri));
        } catch (e) {
            console.warn('[NativeSyncService] scanSafFolderFast warning:', e?.message || e);
            return null;
        }
    },

    async scanAndIngestFolder(folderUri, autoDelete = true, allowedUris = null) {
        if (!folderUri || !this.isNativeIngestAvailable()) return null;
        try {
            const uriList = Array.isArray(allowedUris) && allowedUris.length > 0 ? allowedUris : null;
            return await LuminaSyncModule.scanAndIngestFolder(String(folderUri), Boolean(autoDelete), uriList);
        } catch (e) {
            console.warn('[NativeSyncService] scanAndIngestFolder warning:', e?.message || e);
            return null;
        }
    },

    async getNativeEngineStatus() {
        if (Platform.OS !== 'android' || !LuminaSyncModule?.getNativeEngineStatus) {
            return { isIngestRunning: false, isBackupRunning: false };
        }
        try {
            return await LuminaSyncModule.getNativeEngineStatus();
        } catch (e) {
            return { isIngestRunning: false, isBackupRunning: false };
        }
    },

    subscribeNativeIngestEvents({ onProgress, onItemIngested } = {}) {
        if (!nativeSyncEmitter) return () => { };
        const subs = [];
        if (onProgress) {
            subs.push(nativeSyncEmitter.addListener('LuminaVaultIngestProgress', onProgress));
        }
        if (onItemIngested) {
            subs.push(nativeSyncEmitter.addListener('LuminaVaultItemIngested', onItemIngested));
        }
        return () => {
            subs.forEach((s) => {
                try { s.remove(); } catch (e) { }
            });
        };
    },

    /**
     * Request Android 13+ POST_NOTIFICATIONS & one-time Battery Optimization Exemption
     * so long multi-GB background downloads survive app exit, lock screen & OEM battery savers!
     */
    async ensureBackgroundPermissions(promptBattery = true) {
        if (Platform.OS !== 'android') return;
        const suppressLock = () => {
            try {
                const { SecurityService } = require('./securityService');
                SecurityService.suppressNextAutoLock?.(20000);
            } catch (e) {}
        };
        try {
            if (Platform.Version >= 33 && PermissionsAndroid?.PERMISSIONS?.POST_NOTIFICATIONS) {
                const hasNotif = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
                if (!hasNotif) {
                    suppressLock();
                    await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
                }
            }
        } catch (e) {}

        if (promptBattery && !didPromptBatteryThisSession && LuminaSyncModule?.isIgnoringBatteryOptimizations) {
            try {
                const ignoring = await LuminaSyncModule.isIgnoringBatteryOptimizations();
                if (!ignoring && LuminaSyncModule?.requestBatteryOptimizationExemption) {
                    didPromptBatteryThisSession = true;
                    suppressLock();
                    await LuminaSyncModule.requestBatteryOptimizationExemption();
                }
            } catch (e) {}
        }
    },

    isNativeDriveDownloadAvailable() {
        return Boolean(Platform.OS === 'android' && LuminaSyncModule && typeof LuminaSyncModule.startNativeDriveDownload === 'function');
    },

    async startNativeDriveDownload({ albumName = null, specificIds = null } = {}) {
        if (!this.isNativeDriveDownloadAvailable()) return false;
        await this.ensureBackgroundPermissions(true);
        const cleanAlbum = albumName ? String(albumName) : null;
        const cleanIds = Array.isArray(specificIds) && specificIds.length > 0 ? specificIds.map(String) : null;
        return Boolean(await LuminaSyncModule.startNativeDriveDownload(cleanAlbum, cleanIds));
    },

    async cancelNativeDriveDownload() {
        if (!LuminaSyncModule?.cancelNativeDriveDownload) return false;
        try {
            return Boolean(await LuminaSyncModule.cancelNativeDriveDownload());
        } catch (e) {
            return false;
        }
    },

    async getNativeDriveDownloadState() {
        if (!LuminaSyncModule?.getNativeDriveDownloadState) return null;
        try {
            return await LuminaSyncModule.getNativeDriveDownloadState();
        } catch (e) {
            return null;
        }
    },

    subscribeNativeDriveDownload({ onProgress, onComplete } = {}) {
        if (!nativeSyncEmitter) return () => {};
        const subs = [];
        if (onProgress) {
            subs.push(nativeSyncEmitter.addListener('LuminaDriveDownloadProgress', onProgress));
        }
        if (onComplete) {
            subs.push(nativeSyncEmitter.addListener('LuminaDriveDownloadComplete', onComplete));
        }
        return () => {
            subs.forEach((s) => {
                try { s.remove(); } catch (e) {}
            });
        };
    },

    async cancelNativeBackgroundSync() {
        if (Platform.OS !== 'android' || !LuminaSyncModule?.cancelNativeBackgroundSync) return false;
        try {
            return Boolean(await LuminaSyncModule.cancelNativeBackgroundSync());
        } catch (e) {
            return false;
        }
    },

    async repairMediaTypes() {
        if (Platform.OS !== 'android' || !LuminaSyncModule?.repairMediaTypes) return 0;
        try {
            return Number(await LuminaSyncModule.repairMediaTypes()) || 0;
        } catch (e) {
            return 0;
        }
    },

    isNativeGalleryExportAvailable() {
        return Boolean(Platform.OS === 'android' && LuminaSyncModule && typeof LuminaSyncModule.saveFileToDeviceGallery === 'function');
    },

    async saveFileToDeviceGallery(sourcePath, displayName = null, mimeType = null) {
        if (!this.isNativeGalleryExportAvailable()) {
            throw new Error('Native gallery export unavailable');
        }
        return await LuminaSyncModule.saveFileToDeviceGallery(
            String(sourcePath),
            displayName ? String(displayName) : null,
            mimeType ? String(mimeType) : null
        );
    },
};
