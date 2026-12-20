import { Directory, File } from 'expo-file-system';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { Platform } from 'react-native';
import { ApiService } from './api';
import { StorageService } from './storage';
import { NativeSyncService } from './nativeSyncService';
import { LocalVaultService } from './localVaultService';
import { ChunkUploadService } from './chunkUploadService';
import { GoogleDriveDirectService } from './googleDriveDirectService';
import { CryptoService } from './cryptoService';

const StorageAccessFramework =
    FileSystemLegacy?.StorageAccessFramework ||
    FileSystemLegacy?.default?.StorageAccessFramework;

function safeDecodeURI(str) {
    if (!str) return '';
    try {
        return decodeURIComponent(str);
    } catch (e) {
        try {
            return decodeURI(str);
        } catch (e2) {
            return str;
        }
    }
}

export const SyncService = {
    /**
     * Request user to pick a designated sync folder on device.
     * Uses Android Storage Access Framework (SAF) for persistent folder permissions,
     * with Directory.pickDirectoryAsync fallback for newer Expo or iOS.
     */
    async selectVaultFolder() {
        console.log('[SyncService] selectVaultFolder called on Platform:', Platform.OS);

        // 1. Primary Strategy for Android: StorageAccessFramework (grants persistent tree access)
        if (Platform.OS === 'android' && StorageAccessFramework?.requestDirectoryPermissionsAsync) {
            try {
                console.log('[SyncService] Requesting Android SAF directory permissions...');
                const permissions = await StorageAccessFramework.requestDirectoryPermissionsAsync();
                console.log('[SyncService] SAF result:', permissions);

                if (permissions && permissions.granted && permissions.directoryUri) {
                    let friendlyName = 'Vault';
                    try {
                        const decoded = safeDecodeURI(permissions.directoryUri);
                        const parts = decoded.split(':');
                        if (parts.length > 1) {
                            friendlyName = parts[parts.length - 1].replace(/\/$/, '') || 'Vault';
                        }
                    } catch (e) {
                        console.warn('[SyncService] Friendly name parse error:', e);
                    }

                    await StorageService.setVaultFolderName(friendlyName);
                    await StorageService.setVaultDirectoryUri(permissions.directoryUri);

                    return {
                        uri: permissions.directoryUri,
                        name: friendlyName,
                    };
                }

                console.log('[SyncService] User cancelled SAF picker or permission denied');
                return { cancelled: true };
            } catch (safErr) {
                console.warn('[SyncService] SAF request error:', safErr);
            }
        }

        // 2. Secondary Strategy / iOS: Directory.pickDirectoryAsync
        if (Directory?.pickDirectoryAsync) {
            try {
                console.log('[SyncService] Calling Directory.pickDirectoryAsync()...');
                const dir = await Directory.pickDirectoryAsync();
                if (dir && dir.uri) {
                    const friendlyName = dir.name || 'Vault';
                    await StorageService.setVaultFolderName(friendlyName);
                    await StorageService.setVaultDirectoryUri(dir.uri);

                    return {
                        uri: dir.uri,
                        name: friendlyName,
                    };
                }
                return { cancelled: true };
            } catch (dirErr) {
                const errMsg = (dirErr?.message || '').toLowerCase();
                if (errMsg.includes('cancel') || dirErr?.code === 'ERR_PICKER_CANCELLED') {
                    console.log('[SyncService] User cancelled Directory picker');
                    return { cancelled: true };
                }
                console.error('[SyncService] Directory.pickDirectoryAsync error:', dirErr);
                throw dirErr;
            }
        }

        throw new Error('Fitur pemilihan folder belum didukung pada perangkat ini.');
    },

    /**
     * Automatically scan designated folder and return pending unencrypted local files.
     * Supports deep subfolders (up to depth 8, including folder names with dots) and preserves subfolder name as albumName.
     */
    async scanVaultFolder(options = {}) {
        const folderUri = await StorageService.getVaultDirectoryUri();
        if (!folderUri) {
            return [];
        }

        console.log('[SyncService] Scanning vault folder (recursive):', folderUri);
        const validExtensions = [
            '.jpg', '.jpeg', '.png', '.webp', '.mp4', '.mov', '.heic', '.heif',
            '.m4v', '.3gp', '.mkv', '.webm', '.avi', '.gif', '.bmp', '.dng', '.raw'
        ];
        const videoExtensions = ['mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm', 'avi'];
        const photoExtensions = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif', 'bmp', 'dng', 'raw'];

        const isForceAll = options.forceAll === true;
        const syncedIds = isForceAll ? [] : await StorageService.getSyncedAssetIds();
        const syncedSet = new Set(syncedIds);
        const pending = [];
        const seenUris = new Set();

        // Fast Native Path (Android): Single DocumentsContract cursor query (< 15ms for hundreds of files!)
        if (folderUri.startsWith('content://') && NativeSyncService.scanSafFolderFast) {
            try {
                const fastItems = await NativeSyncService.scanSafFolderFast(folderUri);
                if (Array.isArray(fastItems)) {
                    const filtered = isForceAll ? fastItems : fastItems.filter((it) => !syncedSet.has(it.uri));
                    return filtered;
                }
            } catch (fastErr) {
                console.warn('[SyncService] Native fast scan fallback to JS SAF:', fastErr?.message || fastErr);
            }
        }

        // Method A: StorageAccessFramework for Android content:// URIs
        if (folderUri.startsWith('content://') && StorageAccessFramework?.readDirectoryAsync) {
            try {
                const visitedDirs = new Set();
                const maxDirs = 100;

                const scanSafDirectory = async (dirUri, depth = 0, currentAlbumName = null) => {
                    if (depth > 8 || visitedDirs.size >= maxDirs || visitedDirs.has(dirUri)) return;
                    visitedDirs.add(dirUri);

                    let fileUris = [];
                    try {
                        fileUris = await StorageAccessFramework.readDirectoryAsync(dirUri);
                    } catch (e) {
                        return;
                    }

                    console.log(`[SyncService] SAF readDirectoryAsync depth ${depth} (${currentAlbumName || 'root'}) found ${fileUris.length} items`);

                    for (let i = 0; i < fileUris.length; i++) {
                        const uri = fileUris[i];
                        if (seenUris.has(uri) || visitedDirs.has(uri)) continue;

                        const decodedUri = safeDecodeURI(uri);
                        const rawEnd = (decodedUri.split('/').pop() || '').split('?')[0];
                        const extCandidate = rawEnd.includes('.') ? rawEnd.split('.').pop().toLowerCase() : '';
                        const isVideoByExt = videoExtensions.includes(extCandidate);
                        const isPhotoByExt = photoExtensions.includes(extCandidate);

                        // Detect by MediaDocumentsProvider URI pattern (e.g. document/image:123 or document/video:456)
                        const isDocVideo = decodedUri.includes('/video:') || decodedUri.includes('video%3A') || isVideoByExt;
                        const isDocPhoto = decodedUri.includes('/image:') || decodedUri.includes('image%3A') || isPhotoByExt;

                        if (isDocVideo || isDocPhoto) {
                            seenUris.add(uri);
                            if (!syncedSet.has(uri)) {
                                let filename = rawEnd;
                                if (!filename.includes('.')) {
                                    filename = isDocVideo
                                        ? `${rawEnd || `video_${Date.now()}_${i}`}.mp4`
                                        : `${rawEnd || `photo_${Date.now()}_${i}`}.jpg`;
                                }
                                pending.push({
                                    id: uri,
                                    uri: uri,
                                    filename: filename,
                                    albumName: currentAlbumName,
                                    mediaType: isDocVideo ? 'video' : 'photo',
                                    isSafFile: true,
                                });
                            }
                        } else if (depth < 8 && rawEnd && !rawEnd.startsWith('.')) {
                            // Test whether this non-media URI is a subfolder (even if folder name contains dots)
                            await scanSafDirectory(uri, depth + 1, rawEnd);
                        }
                    }
                };

                await scanSafDirectory(folderUri, 0, null);
                return pending;
            } catch (safScanErr) {
                console.warn('[SyncService] SAF scan error:', safScanErr);
            }
        }

        // Method B: Directory list from expo-file-system
        if (Directory) {
            try {
                const visitedDirs = new Set();
                const scanFsDirectory = (dirUri, depth = 0, currentAlbumName = null) => {
                    if (depth > 8 || visitedDirs.size >= 100 || visitedDirs.has(dirUri)) return;
                    visitedDirs.add(dirUri);
                    try {
                        const dir = new Directory(dirUri);
                        const items = dir.list();
                        console.log(`[SyncService] Directory.list depth ${depth} found ${items.length} items`);

                        for (let i = 0; i < items.length; i++) {
                            const item = items[i];
                            const isDir = item instanceof Directory || item.isDirectory;
                            if (isDir && depth < 8) {
                                const subName = item.name || safeDecodeURI(item.uri).split('/').pop() || null;
                                scanFsDirectory(item.uri, depth + 1, subName);
                            } else if (!isDir) {
                                const filename = item.name || item.uri.split('/').pop() || `file_${i}.jpg`;
                                const ext = filename.split('.').pop().toLowerCase();
                                if (validExtensions.includes(`.${ext}`)) {
                                    const isVideo = videoExtensions.includes(ext);
                                    if (!syncedSet.has(item.uri)) {
                                        pending.push({
                                            id: item.uri,
                                            uri: item.uri,
                                            filename: filename,
                                            albumName: currentAlbumName,
                                            mediaType: isVideo ? 'video' : 'photo',
                                            isSafFile: true,
                                        });
                                    }
                                }
                            }
                        }
                    } catch (dErr) {
                        console.warn('[SyncService] Scan fs error at depth', depth, dErr);
                    }
                };

                scanFsDirectory(folderUri, 0, null);
                return pending;
            } catch (dirScanErr) {
                console.warn('[SyncService] Directory.list scan error:', dirScanErr);
            }
        }

        return pending;
    },

    /**
     * Manual photo selection from gallery (any folder).
     */
    async pickMediaFromDevice(options = {}) {
        try {
            const res = await ImagePicker.launchImageLibraryAsync({
                mediaTypes: ['images', 'videos'],
                allowsMultipleSelection: true,
                selectionLimit: options.limit || 50,
                quality: 1,
            });

            if (res.canceled || !res.assets) {
                return [];
            }

            return res.assets.map((a, idx) => {
                const ext = a.fileName ? a.fileName.split('.').pop().toLowerCase() : (a.type === 'video' ? 'mp4' : 'jpg');
                return {
                    id: a.assetId || `vault_${Date.now()}_${idx}`,
                    uri: a.uri,
                    filename: a.fileName || `vault_${Date.now()}_${idx}.${ext}`,
                    mediaType: a.type === 'video' ? 'video' : 'photo',
                    width: a.width,
                    height: a.height,
                    fileSize: a.fileSize,
                    isSafFile: false,
                };
            });
        } catch (e) {
            console.warn('[SyncService] Error picking media:', e);
            return [];
        }
    },

    /**
     * Subscribe to real-time global sync state updates (Dual-Engine telemetry).
     */
    subscribe(listener) {
        syncListeners.add(listener);
        listener(currentSyncState);
        return () => syncListeners.delete(listener);
    },

    isSyncActive() {
        return isLocalEncryptRunning || isCloudBackupRunning;
    },

    isLocalEncryptActive() {
        return isLocalEncryptRunning;
    },

    isCloudBackupActive() {
        return isCloudBackupRunning;
    },

    getCurrentProgress() {
        return currentSyncState;
    },

    cancelSync() {
        if (isLocalEncryptRunning || isCloudBackupRunning) {
            console.log('[SyncService] cancelSync requested by user');
            isLocalEncryptAborted = true;
            isCloudBackupAborted = true;
            notifySync({
                isSyncing: false,
                isCancelled: true,
                phase: 'idle',
                currentFilename: 'Dibatalkan oleh pengguna',
            });
        }
    },

    /**
     * =========================================================================
     * ENGINE 1: LOCAL-FIRST ENCRYPTOR (INSTANT, OFFLINE & ONLINE, NON-BLOCKING)
     * =========================================================================
     * Uses its OWN lock (isLocalEncryptRunning) completely decoupled from Google Drive uploads.
     * Even if a huge video is uploading slowly to Google Drive or the phone is in Airplane Mode,
     * new files in the target folder are encrypted immediately into vault_storage/ (.nomedia),
     * verified on disk (exists && size >= 512), and cleaned from the public folder with zero trace.
     */
    async ingestLocalFolderToVault(assets = null, options = {}) {
        if (isLocalEncryptRunning) {
            console.log('[SyncService] Engine 1 skipped: local encryption already active.');
            return {
                alreadyRunning: true,
                successCount: 0,
                failCount: 0,
                deletedCount: 0,
                lastError: null,
                isCancelled: false,
            };
        }

        const {
            onProgress = null,
            triggerBackupAfter = true,
            cloudAlbumId = null,
        } = options || {};

        // =========================================================================
        // FAST UNIFIED NATIVE PATH (Android SAF -> Kotlin VaultIngestEngine.kt)
        // Zero-copy single-pass AES-256-GCM + SHA-256 + 720px thumb + Cross-Layer Lock!
        // Used for BOTH automatic watcher (assets === null) AND manual VaultSyncModal (SAF pendingAssets)!
        // =========================================================================
        if (Array.isArray(assets) && assets.length === 0) {
            return {
                alreadyRunning: false,
                successCount: 0,
                failCount: 0,
                deletedCount: 0,
                lastError: null,
                isCancelled: false,
            };
        }

        const folderUriForNative = await StorageService.getVaultDirectoryUri();
        const safAssetsFilter = Array.isArray(assets)
            ? assets.filter((a) => a && a.isSafFile && typeof a.uri === 'string' && a.uri.startsWith('content://'))
            : null;
        const remainingNonSafAssets = Array.isArray(assets)
            ? assets.filter((a) => !(a && a.isSafFile && typeof a.uri === 'string' && a.uri.startsWith('content://')))
            : [];

        const canUseNativeDirect = Boolean(
            folderUriForNative &&
            folderUriForNative.startsWith('content://') &&
            NativeSyncService.isNativeIngestAvailable() &&
            (!Array.isArray(assets) || (safAssetsFilter && safAssetsFilter.length > 0))
        );

        let nativeAccSuccess = 0;
        let nativeAccFail = 0;
        let nativeAccDeleted = 0;

        if (canUseNativeDirect) {
            const autoDelete = await StorageService.getAutoDeleteLocal();
            const allowedUris = Array.isArray(safAssetsFilter) ? safAssetsFilter.map((a) => a.uri) : null;
            isLocalEncryptRunning = true;
            isLocalEncryptAborted = false;
            let unsubEvents = null;

            try {
                unsubEvents = NativeSyncService.subscribeNativeIngestEvents({
                    onProgress: ({ current, total, filename }) => {
                        const pct = Math.round(((current || 0) / Math.max(total || 1, 1)) * 100);
                        updateLocalEngineState({
                            active: true,
                            current: current || 0,
                            total: total || 0,
                            percentage: pct,
                            filename: `Mengenkripsi instan: ${filename || ''}`,
                        });
                    },
                    onItemIngested: ({ entryJson, current, total }) => {
                        try {
                            const parsedEntry = JSON.parse(entryJson);
                            LocalVaultService.ingestNativeEntry(parsedEntry);
                            if (onProgress) {
                                onProgress({
                                    phase: 'local_encrypt',
                                    current,
                                    total,
                                    percentage: Math.round((current / Math.max(total || 1, 1)) * 100),
                                    asset: { filename: parsedEntry.filename },
                                    success: true,
                                });
                            }
                        } catch (e) { }
                    },
                });

                const res = await NativeSyncService.scanAndIngestFolder(folderUriForNative, autoDelete, allowedUris);
                if (res) {
                    if (res.encryptedCount > 0) {
                        await LocalVaultService.reloadFromDisk();
                    }
                    nativeAccSuccess = res.encryptedCount || 0;
                    nativeAccFail = res.failCount || 0;
                    nativeAccDeleted = res.deletedCount || 0;

                    if (remainingNonSafAssets.length === 0) {
                        isLocalEncryptRunning = false;
                        updateLocalEngineState({
                            active: false,
                            percentage: 100,
                            filename: nativeAccSuccess > 0 ? `${nativeAccSuccess} berkas terenkripsi instan di HP` : 'Brankas lokal siap',
                            successCount: nativeAccSuccess,
                            failCount: nativeAccFail,
                            deletedCount: nativeAccDeleted,
                        });

                        if (triggerBackupAfter && nativeAccSuccess > 0 && !isCloudBackupRunning) {
                            this.runCloudBackupWorker({
                                cloudAlbumId,
                                forceRetryAll: false,
                                includePull: false,
                                silent: false,
                            }).catch(() => { });
                        }

                        return {
                            alreadyRunning: Boolean(res.alreadyRunning),
                            successCount: nativeAccSuccess,
                            failCount: nativeAccFail,
                            deletedCount: nativeAccDeleted,
                            autoDeleteRequested: autoDelete,
                            lastError: null,
                            isCancelled: false,
                        };
                    }
                }
            } catch (nativeErr) {
                console.warn('[SyncService] Native ingest fallback to JS:', nativeErr?.message || nativeErr);
            } finally {
                if (unsubEvents) unsubEvents();
                isLocalEncryptRunning = false;
            }
        }

        let targetAssets = Array.isArray(assets)
            ? (nativeAccSuccess > 0 ? remainingNonSafAssets : assets)
            : null;
        if (!targetAssets) {
            targetAssets = await this.scanVaultFolder();
        }
        const total = targetAssets.length;
        if (total === 0) {
            return {
                alreadyRunning: false,
                successCount: 0,
                failCount: 0,
                deletedCount: 0,
                lastError: null,
                isCancelled: false,
            };
        }

        const autoDelete = await StorageService.getAutoDeleteLocal();
        isLocalEncryptRunning = true;
        isLocalEncryptAborted = false;

        let successCount = 0;
        let failCount = 0;
        let deletedCount = 0;
        let lastError = null;

        updateLocalEngineState({
            active: true,
            current: 0,
            total,
            percentage: 0,
            filename: targetAssets[0]?.filename || 'Menyiapkan enkripsi lokal...',
            successCount: 0,
            failCount: 0,
            deletedCount: 0,
        });

        try {
            if (!isCloudBackupRunning) {
                await NativeSyncService.startForegroundSync(
                    'Lumina: Enkripsi Brankas Lokal',
                    `Mengenkripsi ${total} berkas ke brankas privat HP...`,
                    Math.max(total, 1)
                );
            }
        } catch (notifErr) { }

        try {
            for (let i = 0; i < total; i++) {
                if (isLocalEncryptAborted) {
                    console.log('[SyncService] Engine 1 interrupted: user cancelled.');
                    break;
                }

                const asset = targetAssets[i];
                let extractedThumbUri = null;
                let tempLocalStagingUri = null;

                try {
                    const ext = asset.filename ? asset.filename.split('.').pop().toLowerCase() : 'jpg';
                    const isVideo = asset.mediaType === 'video' || ['mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm', 'avi'].includes(ext);
                    const mimeType = isVideo
                        ? `video/${ext === 'mov' ? 'quicktime' : 'mp4'}`
                        : `image/${ext === 'png' ? 'png' : (ext === 'webp' ? 'webp' : (ext === 'gif' ? 'gif' : 'jpeg'))}`;

                    const prePct = Math.round((i / Math.max(total, 1)) * 100);
                    updateLocalEngineState({
                        active: true,
                        current: i + 1,
                        total,
                        percentage: prePct,
                        filename: `Mengenkripsi lokal: ${asset.filename || `Berkas ${i + 1}`}`,
                        successCount,
                        failCount,
                        deletedCount,
                    });

                    // Stage SAF content:// URI into app cache for fast native encryption & HD thumbnail extraction
                    let workingUri = asset.uri;
                    if (asset.uri && asset.uri.startsWith('content://')) {
                        const safeName = (asset.filename || `vault_${Date.now()}`).replace(/[^a-zA-Z0-9_\-\.]/g, '_');
                        tempLocalStagingUri = `${FileSystemLegacy.cacheDirectory}sync_stg_${Date.now()}_${safeName}`;
                        try {
                            await FileSystemLegacy.copyAsync({
                                from: asset.uri,
                                to: tempLocalStagingUri,
                            });
                            workingUri = tempLocalStagingUri;
                        } catch (copyErr) {
                            console.warn('[SyncService] Gagal menyalin SAF content URI ke cache:', copyErr);
                            workingUri = asset.uri;
                        }
                    }

                    // Extract crisp native video thumbnail locally for instant offline grid display
                    if (isVideo && VideoThumbnails?.getThumbnailAsync) {
                        try {
                            const thumbResult = await VideoThumbnails.getThumbnailAsync(workingUri, {
                                time: 500,
                                quality: 0.88,
                            });
                            if (thumbResult && thumbResult.uri) {
                                extractedThumbUri = thumbResult.uri;
                            }
                        } catch (vtErr) {
                            console.warn('[SyncService] Device video thumbnail extraction warning:', vtErr);
                        }
                    }

                    // Encrypt 100% lossless original & store inside Lumina's private sandbox (vault_storage/ + .nomedia)
                    const localMediaId = `local_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
                    const savedVaultUri = await LocalVaultService.saveSyncedAsset(
                        localMediaId,
                        workingUri,
                        asset.filename || `vault_${Date.now()}.${ext}`,
                        mimeType,
                        {
                            pendingBackup: true,
                            albumName: asset.albumName || null,
                            localThumbUri: extractedThumbUri,
                        }
                    );

                    if (!savedVaultUri) {
                        throw new Error('Gagal mengenkripsi berkas ke brankas lokal');
                    }

                    // DATA SAFETY INVARIANT: Verify encrypted file exists on disk with size >= 512 BEFORE touching public folder!
                    const verifiedSaved = await FileSystemLegacy.getInfoAsync(savedVaultUri);
                    if (!verifiedSaved.exists || (verifiedSaved.size !== undefined && verifiedSaved.size < 512)) {
                        throw new Error('Verifikasi ukuran file terenkripsi gagal — file asli di folder publik dipertahankan.');
                    }

                    successCount++;
                    await StorageService.addSyncedAssetIds([asset.id]);

                    // Clean up raw file from public folder ONLY after verified encrypted copy exists in vault_storage/
                    if (autoDelete && asset.isSafFile) {
                        let deleted = false;
                        if (asset.uri.startsWith('content://') && StorageAccessFramework?.deleteAsync) {
                            try {
                                await StorageAccessFramework.deleteAsync(asset.uri);
                                deleted = true;
                            } catch (delErr) {
                                console.warn('[SyncService] SAF delete error:', delErr);
                            }
                        }
                        if (!deleted && File) {
                            try {
                                const f = new File(asset.uri);
                                f.delete();
                                deleted = true;
                            } catch (fErr) {
                                console.warn('[SyncService] File.delete error:', fErr);
                            }
                        }
                        if (deleted) {
                            deletedCount++;
                        }
                    }

                    const postPct = Math.round(((i + 1) / Math.max(total, 1)) * 100);
                    updateLocalEngineState({
                        active: true,
                        current: i + 1,
                        total,
                        percentage: postPct,
                        successCount,
                        failCount,
                        deletedCount,
                    });

                    if (onProgress) {
                        onProgress({
                            phase: 'local_encrypt',
                            current: i + 1,
                            total,
                            percentage: postPct,
                            asset,
                            success: true,
                        });
                    }
                } catch (err) {
                    lastError = err?.message || String(err);
                    console.warn(`[SyncService] Engine 1 encrypt failed for ${asset.filename}:`, err);
                    failCount++;
                    updateLocalEngineState({ failCount });
                    if (onProgress) {
                        onProgress({
                            phase: 'local_encrypt',
                            current: i + 1,
                            total,
                            percentage: Math.round(((i + 1) / Math.max(total, 1)) * 100),
                            asset,
                            success: false,
                            error: err.message,
                        });
                    }
                } finally {
                    if (extractedThumbUri) {
                        try { await FileSystemLegacy.deleteAsync(extractedThumbUri, { idempotent: true }); } catch (e) { }
                    }
                    if (tempLocalStagingUri) {
                        try { await FileSystemLegacy.deleteAsync(tempLocalStagingUri, { idempotent: true }); } catch (e) { }
                    }
                }
            }
        } finally {
            isLocalEncryptRunning = false;
            updateLocalEngineState({
                active: false,
                percentage: 100,
                filename: isLocalEncryptAborted
                    ? 'Enkripsi Lokal Dibatalkan'
                    : (successCount > 0 ? `${successCount} berkas terenkripsi di HP` : 'Brankas lokal siap'),
                successCount,
                failCount,
                deletedCount,
            });

            if (!isCloudBackupRunning) {
                try {
                    await NativeSyncService.stopForegroundSync({
                        successCount,
                        failCount,
                        total,
                    });
                } catch (notifErr) { }
            }
        }

        // Fire non-blocking Engine 2 cloud backup in background if enabled & not aborted
        if (triggerBackupAfter && successCount > 0 && !isLocalEncryptAborted && !isCloudBackupRunning) {
            this.runCloudBackupWorker({
                cloudAlbumId,
                forceRetryAll: false,
                includePull: false,
                silent: false,
            }).catch(() => { });
        }

        return {
            alreadyRunning: false,
            successCount,
            failCount,
            deletedCount,
            autoDeleteRequested: autoDelete,
            lastError,
            isCancelled: isLocalEncryptAborted,
        };
    },

    /**
     * =========================================================================
     * ENGINE 2: RESILIENT GOOGLE DRIVE BACKUP WORKER (ONLINE, RESUMABLE, NON-DESTRUCTIVE)
     * =========================================================================
     * Uses its OWN lock (isCloudBackupRunning) — NEVER blocks Engine 1 local encryption!
     * - Auto-refreshes OAuth 2.0 access token before starting
     * - Supports true byte-offset resumable uploads for large videos (> 5 MB)
     * - Per-item exponential backoff retry without stopping remaining queue items
     * - NEVER deletes local encrypted vault files after backup
     */
    async runCloudBackupWorker(options = {}) {
        if (isCloudBackupRunning) {
            console.log('[SyncService] Engine 2 skipped: cloud backup worker already running.');
            return { alreadyRunning: true, backedUpCount: 0, pulledCount: 0, failCount: 0, offline: false };
        }

        // Cross-layer guard: if Native Kotlin VaultBackgroundWorker is currently backing up, skip cleanly!
        try {
            const nativeStatus = await NativeSyncService.getNativeEngineStatus();
            if (nativeStatus?.isBackupRunning) {
                console.log('[SyncService] Engine 2 skipped: native Kotlin backup worker already active.');
                return { alreadyRunning: true, backedUpCount: 0, pulledCount: 0, failCount: 0, offline: false };
            }
        } catch (e) { }

        const {
            cloudAlbumId = null,
            forceRetryAll = false,
            includePull = false,
            silent = false,
            onProgress = null,
        } = options || {};

        isCloudBackupRunning = true;
        isCloudBackupAborted = false;

        let backedUpCount = 0;
        let pulledCount = 0;
        let failCount = 0;
        let offline = false;

        try {
            const pendingEntries = await LocalVaultService.getPendingBackupEntries({ includeBackoff: forceRetryAll });

            let directGdriveToken = null;
            try {
                directGdriveToken = await GoogleDriveDirectService.getValidAccessToken();
                if (!directGdriveToken) {
                    directGdriveToken = await GoogleDriveDirectService.refreshAccessTokenDirectly();
                }
            } catch (gErr) { }

            if (!directGdriveToken) {
                offline = true;
                updateCloudEngineState({
                    active: false,
                    mode: 'idle',
                    pendingCount: LocalVaultService.getPendingBackupCount(),
                });
                return { alreadyRunning: false, backedUpCount: 0, pulledCount: 0, failCount: 0, offline: true };
            }

            if (pendingEntries && pendingEntries.length > 0) {
                const total = pendingEntries.length;
                let consecutiveNetworkErrors = 0;

                updateCloudEngineState({
                    active: true,
                    mode: 'uploading',
                    current: 0,
                    total,
                    percentage: 0,
                    filename: `Menyiapkan backup ${total} berkas ke Google Drive...`,
                    backedUpCount: 0,
                    failCount: 0,
                    pendingCount: total,
                });

                try {
                    await NativeSyncService.startForegroundSync(
                        'Lumina: Backup Google Drive',
                        `Mencadangkan ${total} berkas terenkripsi ke Google Drive...`,
                        Math.max(total, 1)
                    );
                } catch (notifErr) { }

                console.log(`[SyncService] Engine 2: Backing up ${total} encrypted local vault item(s) to Google Drive...`);

                for (let i = 0; i < total; i++) {
                    if (isCloudBackupAborted) break;

                    const entry = pendingEntries[i];
                    const isVideo = Boolean(
                        (entry.mimeType && entry.mimeType.includes('video')) ||
                        (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i))
                    );

                    // Verify encrypted local file exists before attempting upload
                    const localInfo = await FileSystemLegacy.getInfoAsync(entry.localUri);
                    if (!localInfo.exists || (localInfo.size !== undefined && localInfo.size < 512)) {
                        console.warn(`[SyncService] Engine 2 skipping missing local file: ${entry.filename}`);
                        await LocalVaultService.updateBackupState(entry.mediaId, {
                            backupStatus: 'backup_retry',
                            backupLastError: 'File lokal tidak ditemukan saat backup',
                            backupNextRetryAt: Date.now() + 5 * 60 * 1000,
                        });
                        failCount++;
                        continue;
                    }

                    const basePct = Math.round((i / total) * 100);
                    updateCloudEngineState({
                        active: true,
                        mode: 'uploading',
                        current: i + 1,
                        total,
                        percentage: basePct,
                        filename: `Backup ke Drive: ${entry.filename}`,
                        backedUpCount,
                        failCount,
                        pendingCount: Math.max(0, total - backedUpCount),
                    });

                    try {
                        await NativeSyncService.updateProgress(
                            i + 1,
                            total,
                            `Backup Google Drive (${i + 1}/${total}): ${entry.filename}`
                        );
                    } catch (e) { }

                    await LocalVaultService.updateBackupState(entry.mediaId, {
                        backupStatus: 'backing_up',
                        backupLastError: null,
                    });

                    // Reuse persisted resumable upload URL & base name if session is < 6 days old
                    const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;
                    const hasValidResumeSession = Boolean(
                        entry.resumableUploadUri &&
                        entry.resumableUploadCreatedAt &&
                        (Date.now() - entry.resumableUploadCreatedAt) < SIX_DAYS_MS
                    );
                    const stableRemoteBaseName = (hasValidResumeSession && entry.resumableUploadName)
                        ? entry.resumableUploadName
                        : (entry.sha256 && String(entry.sha256).length >= 24
                            ? `media_${String(entry.sha256).slice(0, 24)}`
                            : `media_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`);

                    const attemptUpload = async (useExistingUrl) => {
                        return await GoogleDriveDirectService.directUploadMediaItem(
                            {
                                uri: entry.localUri,
                                alreadyEncryptedUri: entry.isEncrypted ? entry.localUri : null,
                                fileName: entry.filename,
                                mimeType: entry.mimeType,
                                type: isVideo ? 'video' : 'image',
                                fileSize: localInfo.size || entry.size || 0,
                                sha256: entry.sha256 || null,
                                thumbnailUri: entry.localThumbUri || null,
                            },
                            {
                                albumName: entry.albumName || null,
                                skipLocalSave: true, // Already stored & encrypted in LocalVaultService!
                                remoteBaseName: stableRemoteBaseName,
                                existingUploadUrl: useExistingUrl ? entry.resumableUploadUri : null,
                                isAbortedCheck: () => isCloudBackupAborted,
                                onSessionCreated: async (sessionUrl) => {
                                    await LocalVaultService.updateBackupState(entry.mediaId, {
                                        backupStatus: 'backing_up',
                                        resumableUploadUri: sessionUrl,
                                        resumableUploadName: stableRemoteBaseName,
                                        resumableUploadCreatedAt: Date.now(),
                                    });
                                },
                                onProgress: (percent) => {
                                    const mapped = Math.min(99, Math.round(((i + (percent / 100)) / total) * 100));
                                    updateCloudEngineState({ percentage: mapped });
                                    if (onProgress) {
                                        onProgress({
                                            phase: 'cloud_backup',
                                            current: i + 1,
                                            total,
                                            percentage: mapped,
                                            asset: entry,
                                            success: true,
                                        });
                                    }
                                },
                            }
                        );
                    };

                    try {
                        let directRes;
                        try {
                            directRes = await attemptUpload(hasValidResumeSession);
                        } catch (firstErr) {
                            if (firstErr?.code === 'SESSION_EXPIRED' && hasValidResumeSession) {
                                // Clear expired Google Drive upload session and retry once cleanly
                                await LocalVaultService.updateBackupState(entry.mediaId, {
                                    resumableUploadUri: null,
                                    resumableUploadCreatedAt: 0,
                                });
                                directRes = await attemptUpload(false);
                            } else {
                                throw firstErr;
                            }
                        }

                        await LocalVaultService.markBackedUp(
                            entry.mediaId,
                            directRes.driveFileId,
                            directRes.thumbDriveId || null,
                            directRes.metaDriveId || null
                        );
                        backedUpCount++;
                        consecutiveNetworkErrors = 0;

                        updateCloudEngineState({
                            backedUpCount,
                            pendingCount: LocalVaultService.getPendingBackupCount(),
                        });
                    } catch (backupErr) {
                        const errMsg = backupErr?.message || String(backupErr);
                        if (errMsg === 'UPLOAD_ABORTED' || isCloudBackupAborted) {
                            await LocalVaultService.updateBackupState(entry.mediaId, {
                                backupStatus: 'pending_backup',
                            });
                            break;
                        }

                        console.warn(`[SyncService] Engine 2 backup retry scheduled for ${entry.filename}:`, errMsg);
                        failCount++;

                        const nextRetryCount = (entry.backupRetryCount || 0) + 1;
                        // Exponential backoff: 15s, 30s, 60s, 2m, 4m, capped at 5m
                        const backoffMs = Math.min(5 * 60 * 1000, 15000 * Math.pow(2, Math.min(nextRetryCount - 1, 5)));
                        await LocalVaultService.updateBackupState(entry.mediaId, {
                            backupStatus: 'backup_retry',
                            backupRetryCount: nextRetryCount,
                            backupNextRetryAt: Date.now() + backoffMs,
                            backupLastError: errMsg.slice(0, 160),
                        });

                        const isLikelyNetworkErr = /network|fetch|timeout|offline|failed to connect|unable to resolve|socket|401|403/i.test(errMsg);
                        if (isLikelyNetworkErr) {
                            consecutiveNetworkErrors++;
                        }

                        if (consecutiveNetworkErrors >= 3) {
                            console.warn('[SyncService] Engine 2 paused: network unavailable (local encrypted vault remains 100% safe).');
                            notifySync({
                                isPaused: true,
                                pauseReason: 'Koneksi terganggu — backup otomatis dilanjut saat online',
                            });
                            break;
                        }
                    }
                }
            }

            // Optional Phase 3: Pull missing files from Google Drive -> Android Local Vault
            if (includePull && !isCloudBackupAborted) {
                const pullResult = await this.pullMissingFromDrive({ silent, _insideCloudWorker: true });
                pulledCount = pullResult.pulledCount || 0;
            }
        } finally {
            isCloudBackupRunning = false;
            const remainingPending = LocalVaultService.getPendingBackupCount();
            updateCloudEngineState({
                active: false,
                mode: 'idle',
                percentage: 100,
                filename: isCloudBackupAborted
                    ? 'Backup Dibatalkan'
                    : (backedUpCount > 0 || pulledCount > 0)
                        ? `Backup selesai (Drive: +${backedUpCount}${pulledCount > 0 ? `, Unduh: ${pulledCount}` : ''})`
                        : (remainingPending > 0 ? `${remainingPending} berkas menunggu backup Drive` : 'Brankas & Google Drive sinkron'),
                backedUpCount,
                pulledCount,
                failCount,
                pendingCount: remainingPending,
            });

            if (!isLocalEncryptRunning) {
                try {
                    await NativeSyncService.stopForegroundSync({
                        successCount: backedUpCount + pulledCount,
                        failCount,
                        total: Math.max(backedUpCount + pulledCount + failCount, 1),
                    });
                } catch (notifErr) { }
            }
        }

        return {
            alreadyRunning: false,
            backedUpCount,
            pulledCount,
            failCount,
            offline,
        };
    },

    /**
     * Backwards-compatible alias for Engine 2 Backup Worker.
     */
    async backupPendingLocalVault(options = {}) {
        return await this.runCloudBackupWorker({
            cloudAlbumId: options?.cloudAlbumId || null,
            forceRetryAll: Boolean(options?.forceRetryAll),
            includePull: false,
            silent: Boolean(options?.silent),
            onProgress: options?.onProgress || null,
        });
    },

    /**
     * Full Manual Sync (invoked from VaultSyncModal):
     * 1. Immediately encrypts any staged/folder assets locally via Engine 1 (works even offline!).
     * 2. Immediately runs Engine 2 to backup all pending encrypted local files (bypassing backoff)
     *    and pulls any missing files from Google Drive (2-way sync).
     */
    async syncAssets(assets, options = {}) {
        const { onProgress = null, cloudAlbumId = null } = options || {};
        const autoDelete = await StorageService.getAutoDeleteLocal();
        isLocalEncryptAborted = false;
        isCloudBackupAborted = false;

        // 1. Engine 1: Local-First Encryption (never blocked by Drive)
        const localRes = await this.ingestLocalFolderToVault(Array.isArray(assets) ? assets : [], {
            onProgress,
            triggerBackupAfter: false, // We await Engine 2 directly below for full summary reporting
            cloudAlbumId,
        });

        // 2. Engine 2: Resilient Google Drive Backup + 2-Way Pull
        let cloudRes = { backedUpCount: 0, pulledCount: 0, failCount: 0, offline: false };
        if (!isLocalEncryptAborted && !isCloudBackupAborted) {
            cloudRes = await this.runCloudBackupWorker({
                cloudAlbumId,
                forceRetryAll: true,
                includePull: true,
                silent: false,
                onProgress,
            });
        }

        return {
            alreadyRunning: Boolean(localRes.alreadyRunning && cloudRes.alreadyRunning),
            successCount: localRes.successCount || 0,
            failCount: (localRes.failCount || 0) + (cloudRes.failCount || 0),
            deletedCount: localRes.deletedCount || 0,
            backedUpCount: cloudRes.backedUpCount || 0,
            pulledCount: cloudRes.pulledCount || 0,
            offline: Boolean(cloudRes.offline),
            autoDeleteRequested: autoDelete,
            lastError: localRes.lastError || null,
            isCancelled: isLocalEncryptAborted || isCloudBackupAborted,
        };
    },

    /**
     * Phase 3: 2-Way Sync (Google Drive -> Android Local Vault).
     * Automatically downloads any files in Google Drive that are not yet present locally on Android,
     * so everything in Google Drive is also available offline on the phone.
     */
    async pullMissingFromDrive(options = {}) {
        const { silent = false, _insideCloudWorker = false } = options || {};
        if (!_insideCloudWorker && isCloudBackupRunning) {
            return { pulledCount: 0 };
        }

        let token = null;
        try {
            token = await GoogleDriveDirectService.getValidAccessToken();
        } catch (e) { }

        if (!token) {
            return { pulledCount: 0 };
        }

        const acquiredOwnLock = !_insideCloudWorker;
        if (acquiredOwnLock) {
            isCloudBackupRunning = true;
            isCloudBackupAborted = false;
        }

        let pulledCount = 0;
        let didNotifySyncing = false;

        try {
            if (!silent) {
                didNotifySyncing = true;
                updateCloudEngineState({
                    active: true,
                    mode: 'pulling',
                    percentage: 15,
                    filename: 'Memeriksa file baru di Google Drive...',
                });
            }

            const driveFiles = await GoogleDriveDirectService.listVaultFilesRecursive();
            if (!driveFiles || driveFiles.length === 0) {
                return { pulledCount: 0 };
            }

            // Immediately populate offline gallery catalog from the Drive listing so UI never stays empty!
            try {
                const catalog = GoogleDriveDirectService.buildMediaCatalogFromFiles(driveFiles);
                if (catalog && catalog.length > 0) {
                    await LocalVaultService.saveOfflineCatalog(catalog);
                }
            } catch (catSyncErr) { }

            const metaFiles = [];
            const encByBase = new Map();
            const thumbByBase = new Map();
            const handledDriveIds = new Set();

            for (const f of driveFiles) {
                const name = f.name || '';
                if (name.endsWith('.meta')) {
                    metaFiles.push(f);
                } else if (name.endsWith('.enc')) {
                    encByBase.set(name.slice(0, -4), f);
                } else if (name.startsWith('thumb_')) {
                    const base = name.replace(/^thumb_/, '').replace(/\.[^.]+$/, '');
                    thumbByBase.set(base, f);
                }
            }

            const toDownload = [];

            // 1. Parse .meta manifests to find missing vault files (skip already-local .enc files without downloading .meta!)
            for (const mf of metaFiles) {
                if (isCloudBackupAborted) break;
                const base = mf.name.slice(0, -5);
                const pairedEnc = encByBase.get(base);
                if (pairedEnc && (await LocalVaultService.hasDriveFile(pairedEnc.id))) {
                    handledDriveIds.add(String(pairedEnc.id));
                    continue;
                }

                try {
                    const rawMeta = await GoogleDriveDirectService.downloadTextDirectly(mf.id);
                    if (!rawMeta) continue;

                    let meta = null;
                    try {
                        meta = JSON.parse(rawMeta);
                    } catch (e) {
                        if (CryptoService.isNativeCryptoAvailable()) {
                            try {
                                meta = await CryptoService.decryptMetadata(rawMeta.trim());
                            } catch (decErr) { }
                        }
                    }

                    if (!meta || typeof meta !== 'object') continue;

                    const mediaDriveId = meta.media_file_id || (pairedEnc && pairedEnc.id);
                    if (!mediaDriveId) continue;

                    handledDriveIds.add(String(mediaDriveId));
                    if (meta.thumb_drive_id) handledDriveIds.add(String(meta.thumb_drive_id));

                    const alreadyLocal = await LocalVaultService.hasDriveFile(mediaDriveId);
                    if (!alreadyLocal) {
                        toDownload.push({
                            driveFileId: String(mediaDriveId),
                            thumbDriveId: meta.thumb_drive_id || (thumbByBase.get(base) && thumbByBase.get(base).id) || null,
                            thumbIsEncrypted: Boolean(meta.thumb_is_encrypted || (thumbByBase.get(base) && String(thumbByBase.get(base).name || '').endsWith('.enc'))),
                            metaDriveId: String(mf.id),
                            originalFilename: meta.original_filename || `${base}.${meta.type === 'video' ? 'mp4' : 'jpg'}`,
                            mimeType: meta.mime_type || (meta.type === 'video' ? 'video/mp4' : 'image/jpeg'),
                            albumName: meta.album_name || mf.folderName || null,
                            isEncrypted: Boolean(meta.is_encrypted || pairedEnc),
                            manifest: { ...meta, meta_drive_id: String(mf.id) },
                        });
                    }
                } catch (mErr) {
                    console.warn('[SyncService] Pull manifest parse warning:', mf.name, mErr?.message);
                }
            }

            // 2. Also detect direct/raw photo & video files placed manually in Drive folders/subfolders
            const mediaExts = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm'];
            const videoExts = ['mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm'];

            for (const f of driveFiles) {
                const name = f.name || '';
                if (!f.id || handledDriveIds.has(String(f.id))) continue;
                if (name === '.nomedia' || name.endsWith('.meta') || name.startsWith('thumb_')) continue;

                const isEnc = name.endsWith('.enc');
                const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
                const isMedia = isEnc || mediaExts.includes(ext) ||
                    (f.mimeType && (f.mimeType.startsWith('image/') || f.mimeType.startsWith('video/')));
                if (!isMedia) continue;

                const alreadyLocal = await LocalVaultService.hasDriveFile(f.id);
                if (!alreadyLocal) {
                    const isVideo = videoExts.includes(ext) || (f.mimeType && f.mimeType.startsWith('video/'));
                    toDownload.push({
                        driveFileId: String(f.id),
                        thumbDriveId: null,
                        originalFilename: name,
                        mimeType: f.mimeType && f.mimeType !== 'application/octet-stream'
                            ? f.mimeType
                            : (isVideo ? 'video/mp4' : 'image/jpeg'),
                        albumName: f.folderName || null,
                        isEncrypted: isEnc,
                        manifest: {
                            title: name.replace(/\.[^.]+$/, ''),
                            album_name: f.folderName || null,
                            type: isVideo ? 'video' : 'image',
                            created_at: f.createdTime,
                        },
                    });
                }
            }

            if (toDownload.length === 0) {
                return { pulledCount: 0 };
            }

            console.log(`[SyncService] Engine 2 Pull: Downloading ${toDownload.length} missing file(s) from Google Drive to Android local vault...`);

            for (let i = 0; i < toDownload.length; i++) {
                if (isCloudBackupAborted) break;
                const item = toDownload[i];
                const tempDownloadUri = `${FileSystemLegacy.cacheDirectory}pull_${item.driveFileId}_${Date.now()}`;
                let tempThumbUri = null;

                try {
                    didNotifySyncing = true;
                    updateCloudEngineState({
                        active: true,
                        mode: 'pulling',
                        current: i + 1,
                        total: toDownload.length,
                        percentage: Math.round(((i + 1) / toDownload.length) * 100),
                        filename: `Mengunduh dari Drive (${i + 1}/${toDownload.length}): ${item.originalFilename}`,
                        pulledCount,
                    });

                    await GoogleDriveDirectService.downloadFileDirectly(item.driveFileId, tempDownloadUri);

                    if (item.thumbDriveId) {
                        try {
                            const rawThumbTmp = `${FileSystemLegacy.cacheDirectory}pull_thumb_raw_${item.driveFileId}`;
                            await GoogleDriveDirectService.downloadFileDirectly(item.thumbDriveId, rawThumbTmp);
                            if (item.thumbIsEncrypted && CryptoService.isNativeCryptoAvailable()) {
                                const decThumbTmp = `${FileSystemLegacy.cacheDirectory}pull_thumb_${item.driveFileId}.jpg`;
                                try {
                                    await CryptoService.decryptFile(rawThumbTmp, decThumbTmp);
                                    tempThumbUri = decThumbTmp;
                                    FileSystemLegacy.deleteAsync(rawThumbTmp, { idempotent: true }).catch(() => { });
                                } catch (decErr) {
                                    tempThumbUri = rawThumbTmp;
                                }
                            } else {
                                tempThumbUri = rawThumbTmp;
                            }
                        } catch (tErr) {
                            tempThumbUri = null;
                        }
                    }

                    await LocalVaultService.saveSyncedAsset(
                        item.driveFileId,
                        tempDownloadUri,
                        item.originalFilename,
                        item.mimeType,
                        {
                            driveFileId: item.driveFileId,
                            thumbDriveId: item.thumbDriveId || null,
                            metaDriveId: item.metaDriveId || null,
                            alreadyEncrypted: item.isEncrypted,
                            albumName: item.albumName,
                            localThumbUri: tempThumbUri,
                            pendingBackup: false,
                            itemData: item.manifest,
                        }
                    );

                    pulledCount++;
                } catch (dlErr) {
                    console.warn(`[SyncService] Failed pulling ${item.originalFilename} from Drive:`, dlErr?.message || dlErr);
                } finally {
                    try { await FileSystemLegacy.deleteAsync(tempDownloadUri, { idempotent: true }); } catch (e) { }
                    if (tempThumbUri) {
                        try { await FileSystemLegacy.deleteAsync(tempThumbUri, { idempotent: true }); } catch (e) { }
                    }
                }
            }
        } catch (err) {
            console.warn('[SyncService] Phase 3 pullMissingFromDrive warning:', err?.message || err);
        } finally {
            if (acquiredOwnLock) {
                isCloudBackupRunning = false;
                if (didNotifySyncing) {
                    updateCloudEngineState({
                        active: false,
                        mode: 'idle',
                        percentage: 100,
                        filename: pulledCount > 0 ? `Selesai mengunduh ${pulledCount} berkas dari Drive` : '',
                        pulledCount,
                    });
                }
            }
        }

        return { pulledCount };
    },

    isAutoSyncActive() {
        return isLocalEncryptRunning || isCloudBackupRunning;
    },

    /**
     * Ultra-fast foreground folder watcher (Engine 1 ONLY, completely independent of Google Drive lock!).
     * Runs in < 15ms when folder is empty and encrypts immediately (< 0.2s/photo) when files arrive.
     */
    async scanAndEncryptFolderFast() {
        if (isLocalEncryptRunning) return null;
        try {
            const autoSyncEnabled = await StorageService.getAutoSyncEnabled();
            if (!autoSyncEnabled) return null;
            const folderUri = await StorageService.getVaultDirectoryUri();
            if (!folderUri) return null;
            return await this.ingestLocalFolderToVault(null, { triggerBackupAfter: true });
        } catch (e) {
            return null;
        }
    },

    /**
     * Decoupled Auto-Sync Scheduler:
     * 1. Engine 1 ALWAYS scans & encrypts newly placed folder files IMMEDIATELY (NEVER blocked by Engine 2 or Drive pull!).
     * 2. Engine 2 independently processes pending_backup queue in background without holding Engine 1's lock.
     */
    async triggerAutoSyncIfPending(callbacks = {}) {
        const { onStart, onProgress, onComplete, onError } = callbacks || {};

        const autoSyncEnabled = await StorageService.getAutoSyncEnabled();
        if (!autoSyncEnabled) {
            return null;
        }

        try {
            let localResult = null;

            // STEP 1 (Engine 1 — Independent, Non-Blocking, Instant Native Ingest):
            if (!isLocalEncryptRunning) {
                const folderUri = await StorageService.getVaultDirectoryUri();
                if (folderUri) {
                    localResult = await this.ingestLocalFolderToVault(null, {
                        onProgress,
                        triggerBackupAfter: false,
                    });
                }
            }

            // STEP 2 (Engine 2 — Independent Non-Blocking Cloud Backup Worker):
            if (!isAutoSyncScanning && !isCloudBackupRunning) {
                isAutoSyncScanning = true;
                (async () => {
                    try {
                        const pendingBackups = await LocalVaultService.getPendingBackupEntries({ includeBackoff: false });
                        if (pendingBackups.length > 0) {
                            await this.runCloudBackupWorker({
                                includePull: false,
                                silent: false,
                                onProgress,
                            });
                        } else {
                            const now = Date.now();
                            if (now - lastSilentPullAt >= 120000) {
                                lastSilentPullAt = now;
                                await this.pullMissingFromDrive({ silent: true });
                            }
                        }
                    } catch (e) {
                    } finally {
                        isAutoSyncScanning = false;
                    }
                })();
            }

            if (localResult && localResult.successCount > 0) {
                const combined = {
                    successCount: localResult.successCount || 0,
                    failCount: localResult.failCount || 0,
                    deletedCount: localResult.deletedCount || 0,
                    backedUpCount: 0,
                    pulledCount: 0,
                };
                onComplete && onComplete(combined);
                return combined;
            }
            return null;
        } catch (err) {
            console.error('[SyncService] AutoSync error:', err);
            onError && onError(err);
            return null;
        }
    },
};

// Independent Dual-Engine locks & state
let isLocalEncryptRunning = false;
let isCloudBackupRunning = false;
let isAutoSyncScanning = false;
let isLocalEncryptAborted = false;
let isCloudBackupAborted = false;
let lastSilentPullAt = 0;

let currentSyncState = {
    isSyncing: false,
    isCancelled: false,
    isPaused: false,
    pauseReason: '',
    phase: 'idle', // 'idle' | 'local_encrypt' | 'cloud_backup' | 'cloud_pull'
    current: 0,
    total: 0,
    percentage: 0,
    currentFilename: '',
    successCount: 0,
    failCount: 0,
    localEncrypt: {
        active: false,
        current: 0,
        total: 0,
        percentage: 0,
        filename: '',
        successCount: 0,
        failCount: 0,
        deletedCount: 0,
    },
    cloudBackup: {
        active: false,
        mode: 'idle',
        current: 0,
        total: 0,
        percentage: 0,
        filename: '',
        backedUpCount: 0,
        pulledCount: 0,
        failCount: 0,
        pendingCount: 0,
    },
};
const syncListeners = new Set();

function notifySync(state) {
    currentSyncState = { ...currentSyncState, ...state };
    syncListeners.forEach((fn) => {
        try {
            fn(currentSyncState);
        } catch (e) { }
    });
}

function updateLocalEngineState(patch) {
    const nextLocal = { ...currentSyncState.localEncrypt, ...patch };
    const nextCloud = {
        ...currentSyncState.cloudBackup,
        pendingCount: LocalVaultService.getPendingBackupCount(),
    };
    const anyActive = Boolean(nextLocal.active || nextCloud.active);
    const phase = nextLocal.active
        ? 'local_encrypt'
        : (nextCloud.active ? (nextCloud.mode === 'pulling' ? 'cloud_pull' : 'cloud_backup') : 'idle');

    const primary = nextLocal.active ? nextLocal : (nextCloud.active ? nextCloud : nextLocal);
    notifySync({
        isSyncing: anyActive,
        isCancelled: isLocalEncryptAborted && isCloudBackupAborted,
        isPaused: anyActive ? false : currentSyncState.isPaused,
        phase,
        current: primary.current || 0,
        total: primary.total || 0,
        percentage: primary.percentage || 0,
        currentFilename: primary.filename || '',
        successCount: (nextLocal.successCount || 0) + (nextCloud.backedUpCount || 0) + (nextCloud.pulledCount || 0),
        failCount: (nextLocal.failCount || 0) + (nextCloud.failCount || 0),
        localEncrypt: nextLocal,
        cloudBackup: nextCloud,
    });
}

function updateCloudEngineState(patch) {
    const nextCloud = {
        ...currentSyncState.cloudBackup,
        ...patch,
    };
    const nextLocal = currentSyncState.localEncrypt;
    const anyActive = Boolean(nextLocal.active || nextCloud.active);
    const phase = nextLocal.active
        ? 'local_encrypt'
        : (nextCloud.active ? (nextCloud.mode === 'pulling' ? 'cloud_pull' : 'cloud_backup') : 'idle');

    const primary = nextLocal.active ? nextLocal : nextCloud;
    notifySync({
        isSyncing: anyActive,
        isCancelled: isLocalEncryptAborted && isCloudBackupAborted,
        isPaused: nextCloud.active ? false : currentSyncState.isPaused,
        phase,
        current: primary.current || 0,
        total: primary.total || 0,
        percentage: primary.percentage || 0,
        currentFilename: primary.filename || '',
        successCount: (nextLocal.successCount || 0) + (nextCloud.backedUpCount || 0) + (nextCloud.pulledCount || 0),
        failCount: (nextLocal.failCount || 0) + (nextCloud.failCount || 0),
        localEncrypt: nextLocal,
        cloudBackup: nextCloud,
    });
}
