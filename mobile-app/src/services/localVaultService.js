import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SecurityService } from './securityService';
import { MediaUrlHelper } from './mediaUrl';
import { CryptoService } from './cryptoService';

const VAULT_DIR = `${FileSystemLegacy.documentDirectory}vault_storage/`;
const INDEX_KEY = '@vault_local_files_index';
const CATALOG_KEY = '@vault_offline_catalog';
const STATS_KEY = '@vault_offline_stats';

// In-memory index cache for 0ms synchronous lookups: Map<mediaId, { localUri, filename, size, mimeType, cachedAt }>
let localFilesMap = new Map();
let isInitialized = false;
const activeDownloads = new Set();
const activeThumbBuilds = new Map();
const listeners = new Set();

function notifyListeners() {
    listeners.forEach((listener) => {
        try {
            listener(localFilesMap);
        } catch (e) {
            console.warn('[LocalVaultService] Listener error:', e);
        }
    });
}

export const LocalVaultService = {
    /**
     * Initialize local vault directory and load index into memory.
     */
    async init() {
        if (isInitialized) return;

        try {
            // 1. Ensure private sandbox directory exists
            const dirInfo = await FileSystemLegacy.getInfoAsync(VAULT_DIR);
            if (!dirInfo.exists) {
                await FileSystemLegacy.makeDirectoryAsync(VAULT_DIR, { intermediates: true });
            }

            // Ensure .nomedia exists so Android system gallery will never index this private vault
            const nomediaUri = `${VAULT_DIR}.nomedia`;
            const nomediaInfo = await FileSystemLegacy.getInfoAsync(nomediaUri);
            if (!nomediaInfo.exists) {
                await FileSystemLegacy.writeAsStringAsync(nomediaUri, '');
            }

            // 2. Load stored index from AsyncStorage
            const rawIndex = await AsyncStorage.getItem(INDEX_KEY);
            if (rawIndex) {
                const parsed = JSON.parse(rawIndex);
                if (Array.isArray(parsed)) {
                    // Filter out corrupt / 0-byte entries from previous failed downloads
                    const validEntries = parsed.filter((item) => !item.size || item.size >= 512);
                    localFilesMap = new Map(validEntries.map((item) => [String(item.mediaId), item]));
                    if (validEntries.length !== parsed.length) {
                        await this._persistIndex();
                    }
                }
            }

            // 3. Scan VAULT_DIR to auto-recover any orphaned files on disk
            // (e.g. after APK update, AsyncStorage cache reset, or index desync)
            try {
                const diskFiles = await FileSystemLegacy.readDirectoryAsync(VAULT_DIR);
                let recoveredCount = 0;

                for (const filename of diskFiles) {
                    if (!filename || filename === '.nomedia' || filename.startsWith('thumb_')) continue;

                    let mediaId = null;
                    let isVideo = false;

                    const fullMatch = filename.match(/^full_([^_.]+)\.([a-zA-Z0-9]+)$/i);
                    const cloudMatch = filename.match(/^cloud_([^_]+)_([0-9]+)\.([a-zA-Z0-9]+)$/i);
                    const vaultMatch = filename.match(/^vault_([^_]+)_([0-9]+)\.([a-zA-Z0-9]+)$/i);

                    if (fullMatch) {
                        mediaId = fullMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm'].includes(fullMatch[2].toLowerCase());
                    } else if (cloudMatch) {
                        mediaId = cloudMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm'].includes(cloudMatch[3].toLowerCase());
                    } else if (vaultMatch) {
                        mediaId = vaultMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm'].includes(vaultMatch[3].toLowerCase());
                    }

                    if (mediaId && !localFilesMap.has(String(mediaId))) {
                        const fileUri = `${VAULT_DIR}${filename}`;
                        const fileInfo = await FileSystemLegacy.getInfoAsync(fileUri);
                        if (fileInfo.exists && (!fileInfo.size || fileInfo.size >= 512)) {
                            const thumbUri = `${VAULT_DIR}thumb_${mediaId}.jpg`;
                            const thumbInfo = await FileSystemLegacy.getInfoAsync(thumbUri);

                            const entry = {
                                mediaId: String(mediaId),
                                localUri: fileUri,
                                localThumbUri: thumbInfo.exists ? thumbUri : fileUri,
                                filename: filename,
                                size: fileInfo.size || 0,
                                mimeType: isVideo ? 'video/mp4' : 'image/jpeg',
                                cachedAt: fileInfo.modificationTime ? fileInfo.modificationTime * 1000 : Date.now(),
                            };

                            localFilesMap.set(String(mediaId), entry);
                            recoveredCount++;
                        }
                    }
                }

                if (recoveredCount > 0) {
                    console.log(`[LocalVaultService] Auto-recovered ${recoveredCount} orphaned files from disk storage`);
                    await this._persistIndex();
                }
            } catch (scanErr) {
                console.warn('[LocalVaultService] Disk scan warning:', scanErr);
            }

            isInitialized = true;
            console.log(`[LocalVaultService] Initialized with ${localFilesMap.size} local vault items`);
        } catch (err) {
            console.warn('[LocalVaultService] Init error:', err);
            isInitialized = true;
        }
    },

    /**
     * Subscribe to changes in local vault index
     */
    subscribe(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
    },

    /**
    /**
     * Smart internal lookup: finds cached entry by database ID, drive_file_id, or original filename.
     * Automatically establishes self-healing links so future lookups are O(1) 0ms.
     */
    _resolveEntry(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;

        if (typeof mediaIdOrItem === 'string' || typeof mediaIdOrItem === 'number') {
            const idStr = String(mediaIdOrItem);
            const direct = localFilesMap.get(idStr);
            if (direct) return direct;

            // Search by driveFileId or filename
            for (const item of localFilesMap.values()) {
                if (
                    item.driveFileId === idStr ||
                    item.filename === idStr ||
                    item.itemData?.original_filename === idStr
                ) {
                    return item;
                }
            }
            return null;
        }

        const item = mediaIdOrItem;
        const idStr = item.id !== undefined && item.id !== null ? String(item.id) : null;
        if (idStr && localFilesMap.has(idStr)) {
            return localFilesMap.get(idStr);
        }

        const driveId = item.drive_file_id || item.google_drive_file_id || item.file_id;
        if (driveId) {
            const driveIdStr = String(driveId);
            if (localFilesMap.has(driveIdStr)) {
                const entry = localFilesMap.get(driveIdStr);
                if (idStr && !localFilesMap.has(idStr)) {
                    localFilesMap.set(idStr, { ...entry, mediaId: idStr, driveFileId: driveIdStr });
                    this._persistIndex().catch(() => {});
                }
                return entry;
            }
        }

        const filename = item.original_filename || item.filename || item.title;
        if (filename) {
            for (const [key, entry] of localFilesMap.entries()) {
                if (
                    entry.filename === filename ||
                    entry.itemData?.original_filename === filename ||
                    entry.itemData?.title === filename
                ) {
                    if (idStr && !localFilesMap.has(idStr)) {
                        localFilesMap.set(idStr, { ...entry, mediaId: idStr });
                        this._persistIndex().catch(() => {});
                    }
                    return entry;
                }
            }
        }

        return null;
    },

    /**
     * Check synchronously if a media item exists in local vault.
     */
    hasLocalMedia(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return false;
        if (typeof mediaIdOrItem === 'object' && mediaIdOrItem.localUri) return true;
        const entry = this._resolveEntry(mediaIdOrItem);
        return Boolean(entry && (!entry.size || entry.size >= 512));
    },

    /**
     * Get playable local file:// URI for an item.
     * Returns string URI if present (and unencrypted), or null if only on cloud or encrypted.
     */
    getLocalUri(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;
        if (typeof mediaIdOrItem === 'object' && mediaIdOrItem.localUri && !mediaIdOrItem.localUri.endsWith('.enc')) {
            return mediaIdOrItem.localUri;
        }
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry || (entry.size !== undefined && entry.size < 512)) return null;
        // Never return raw encrypted .enc files directly for raw media playback or image components
        if (entry.isEncrypted || (entry.localUri && entry.localUri.endsWith('.enc'))) {
            return null;
        }
        return entry.localUri || null;
    },

    /**
     * Get decrypted on-demand playback URI for viewing video/photo.
     * Decrypted in transient cache and cleaned up automatically.
     */
    async getPlayableLocalUri(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;
        await this.init();
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry || !entry.localUri) {
            if (typeof mediaIdOrItem === 'object' && mediaIdOrItem.localUri && !mediaIdOrItem.localUri.endsWith('.enc')) {
                return mediaIdOrItem.localUri;
            }
            return null;
        }

        const mediaId = entry.mediaId || (typeof mediaIdOrItem === 'object' ? mediaIdOrItem.id : mediaIdOrItem);

        if (entry.isEncrypted || entry.localUri.endsWith('.enc')) {
            const ext = (entry.mimeType && entry.mimeType.includes('video')) ? 'mp4' : 'jpg';
            const cachePlayUri = `${FileSystemLegacy.cacheDirectory}transient_play_${mediaId}.${ext}`;
            try {
                const info = await FileSystemLegacy.getInfoAsync(cachePlayUri);
                if (!info.exists || (info.size !== undefined && info.size < 512)) {
                    await CryptoService.decryptFile(entry.localUri, cachePlayUri);
                }
                const verified = await FileSystemLegacy.getInfoAsync(cachePlayUri);
                if (verified.exists && verified.size >= 512) {
                    return cachePlayUri;
                }
            } catch (e) {
                console.warn('[LocalVaultService] Failed to decrypt local file for playback:', e);
                return null;
            }
            return null;
        }

        // Verify unencrypted file exists on disk and is non-empty
        try {
            const info = await FileSystemLegacy.getInfoAsync(entry.localUri);
            if (!info.exists || (info.size !== undefined && info.size < 512)) {
                return null;
            }
        } catch (e) {
            return null;
        }

        return entry.localUri;
    },

    /**
     * Remove item from local vault (in case of corrupt cache or deletion)
     */
    async removeLocalMedia(mediaId) {
        if (!mediaId) return;
        const idStr = String(mediaId);
        const entry = localFilesMap.get(idStr);
        if (entry) {
            try {
                if (entry.localUri) {
                    await FileSystemLegacy.deleteAsync(entry.localUri, { idempotent: true });
                }
                if (entry.localThumbUri && entry.localThumbUri !== entry.localUri) {
                    await FileSystemLegacy.deleteAsync(entry.localThumbUri, { idempotent: true });
                }
            } catch (e) {}
            localFilesMap.delete(idStr);
            await this._persistIndex();
            notifyListeners();
        }
    },

    /**
     * Get local thumbnail file:// URI for an item (0ms synchronous).
     * NEVER returns encrypted .enc files or video files to Image components.
     */
    getLocalThumbUri(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;
        if (typeof mediaIdOrItem === 'object' && mediaIdOrItem.localThumbUri && !mediaIdOrItem.localThumbUri.endsWith('.enc')) {
            return mediaIdOrItem.localThumbUri;
        }
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry) return null;
        if (entry.localThumbUri && !entry.localThumbUri.endsWith('.enc')) {
            return entry.localThumbUri;
        }
        // Never return video files or encrypted .enc files directly as image thumbnail URIs
        const isVideo = Boolean(
            (entry.mimeType && entry.mimeType.includes('video')) ||
            (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i)) ||
            (entry.localUri && entry.localUri.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i))
        );
        const isEncrypted = Boolean(entry.isEncrypted || (entry.localUri && entry.localUri.endsWith('.enc')));
        if (isVideo || isEncrypted) {
            return null;
        }
        return entry.localUri || null;
    },

    /**
     * Lazily generate & cache a local JPEG thumbnail inside VAULT_DIR (.nomedia) for an encrypted photo.
     * Runs 100% locally on Android with ZERO network requests.
     */
    async getOrCreateLocalThumbUri(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;
        const existingSync = this.getLocalThumbUri(mediaIdOrItem);
        if (existingSync) return existingSync;

        await this.init();
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry || !entry.localUri) return null;

        const isVideo = Boolean(
            (entry.mimeType && entry.mimeType.includes('video')) ||
            (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i))
        );
        if (isVideo) return null;

        const key = String(entry.mediaId || (typeof mediaIdOrItem === 'object' ? mediaIdOrItem.id : mediaIdOrItem));
        if (activeThumbBuilds.has(key)) {
            return await activeThumbBuilds.get(key);
        }

        const buildPromise = (async () => {
            try {
                const thumbDest = `${VAULT_DIR}thumb_${key}.jpg`;
                const existingThumbInfo = await FileSystemLegacy.getInfoAsync(thumbDest);
                if (existingThumbInfo.exists && (!existingThumbInfo.size || existingThumbInfo.size >= 512)) {
                    entry.localThumbUri = thumbDest;
                    await this._persistIndex();
                    return thumbDest;
                }

                // Decrypt encrypted photo locally (0 network calls)
                const playableUri = await this.getPlayableLocalUri(entry.mediaId);
                if (!playableUri) return null;

                let createdThumbUri = null;
                try {
                    const manipulated = await ImageManipulator.manipulateAsync(
                        playableUri,
                        [{ resize: { width: 360 } }],
                        { compress: 0.72, format: ImageManipulator.SaveFormat.JPEG }
                    );
                    if (manipulated && manipulated.uri) {
                        await FileSystemLegacy.copyAsync({ from: manipulated.uri, to: thumbDest });
                        try { await FileSystemLegacy.deleteAsync(manipulated.uri, { idempotent: true }); } catch (e) {}
                        createdThumbUri = thumbDest;
                    }
                } catch (manipErr) {
                    // Fallback: copy decrypted image directly as thumbnail
                    await FileSystemLegacy.copyAsync({ from: playableUri, to: thumbDest });
                    createdThumbUri = thumbDest;
                }

                if (createdThumbUri) {
                    entry.localThumbUri = createdThumbUri;
                    await this._persistIndex();
                    return createdThumbUri;
                }
            } catch (err) {
                console.warn('[LocalVaultService] Local thumb generation warning:', err?.message || err);
            } finally {
                activeThumbBuilds.delete(key);
            }
            return null;
        })();

        activeThumbBuilds.set(key, buildPromise);
        return await buildPromise;
    },

    /**
     * Get number of media stored locally in the vault
     */
    getLocalCount() {
        if (SecurityService.isDecoyMode()) return 0;
        return localFilesMap.size;
    },

    /**
     * Persist current in-memory map to AsyncStorage
     */
    async _persistIndex() {
        try {
            const list = Array.from(localFilesMap.values());
            await AsyncStorage.setItem(INDEX_KEY, JSON.stringify(list));
            notifyListeners();
        } catch (err) {
            console.warn('[LocalVaultService] Persist index error:', err);
        }
    },

    /**
     * Save/update the offline media catalog in AsyncStorage
     */
    async saveOfflineCatalog(items, stats = null) {
        if (!Array.isArray(items) || items.length === 0) return;
        try {
            const existingRaw = await AsyncStorage.getItem(CATALOG_KEY);
            let mergedMap = new Map();
            if (existingRaw) {
                try {
                    const parsed = JSON.parse(existingRaw);
                    if (Array.isArray(parsed)) {
                        parsed.forEach((it) => {
                            if (it && it.id) mergedMap.set(String(it.id), it);
                        });
                    }
                } catch (e) {}
            }

            items.forEach((it) => {
                if (it && it.id) {
                    mergedMap.set(String(it.id), { ...(mergedMap.get(String(it.id)) || {}), ...it });
                }
            });

            const mergedList = Array.from(mergedMap.values());
            await AsyncStorage.setItem(CATALOG_KEY, JSON.stringify(mergedList));

            if (stats) {
                await AsyncStorage.setItem(STATS_KEY, JSON.stringify(stats));
            }
        } catch (err) {
            console.warn('[LocalVaultService] Failed to save offline catalog:', err);
        }
    },

    /**
     * Retrieve offline media catalog from local storage for 0ms instant display without internet.
     */
    async getOfflineMediaCatalog({ albumId = null, filterTab = 'all' } = {}) {
        await this.init();

        const itemsMap = new Map();

        // 1. Load catalog from AsyncStorage if present
        try {
            const rawCatalog = await AsyncStorage.getItem(CATALOG_KEY);
            if (rawCatalog) {
                const parsed = JSON.parse(rawCatalog);
                if (Array.isArray(parsed)) {
                    parsed.forEach((it) => {
                        if (it && it.id) itemsMap.set(String(it.id), it);
                    });
                }
            }
        } catch (e) {
            console.warn('[LocalVaultService] Error reading offline catalog:', e);
        }

        // 2. Merge all cached entries from localFilesMap so NO cached file is ever left out
        localFilesMap.forEach((entry, idStr) => {
            const existing = itemsMap.get(idStr) || {};
            const isVideo = Boolean(
                (entry.mimeType && entry.mimeType.includes('video')) ||
                existing.type === 'video' ||
                (entry.filename && entry.filename.match(/\.(mp4|mov|m4v)$/i))
            );

            itemsMap.set(idStr, {
                id: entry.mediaId || idStr,
                title: entry.filename || existing.title || `Media #${idStr}`,
                type: isVideo ? 'video' : 'image',
                mime_type: entry.mimeType || existing.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg'),
                thumbnail_url: entry.localThumbUri || (!entry.isEncrypted && entry.localUri ? entry.localUri : null) || existing.thumbnail_url,
                stream_url: (!entry.isEncrypted && entry.localUri && !entry.localUri.endsWith('.enc')) ? entry.localUri : existing.stream_url,
                download_url: (!entry.isEncrypted && entry.localUri && !entry.localUri.endsWith('.enc')) ? entry.localUri : existing.download_url,
                is_favorite: entry.itemData?.is_favorite ?? existing.is_favorite ?? false,
                created_at: entry.itemData?.created_at || existing.created_at || new Date(entry.cachedAt || Date.now()).toISOString(),
                formatted_date: entry.itemData?.formatted_date || existing.formatted_date || '',
                album_id: entry.itemData?.album_id ?? existing.album_id ?? null,
                album: entry.itemData?.album || existing.album || null,
                ...existing,
                ...(entry.itemData || {}),
                is_locally_cached: true,
                localUri: entry.localUri,
                localThumbUri: entry.localThumbUri || entry.localUri,
            });
        });

        // 3. Mark each item's local cache status using smart resolution
        let list = Array.from(itemsMap.values()).map((it) => {
            const entry = this._resolveEntry(it);
            if (entry) {
                return {
                    ...it,
                    is_locally_cached: true,
                    localUri: entry.localUri,
                    localThumbUri: entry.localThumbUri || entry.localUri,
                };
            }
            return {
                ...it,
                is_locally_cached: false,
            };
        });

        // 4. Apply album filter if requested
        if (albumId) {
            list = list.filter((it) => String(it.album_id) === String(albumId));
        }

        // 5. Apply tab filter (image, video, favorite)
        if (filterTab === 'image') {
            list = list.filter((it) => it.type === 'image');
        } else if (filterTab === 'video') {
            list = list.filter((it) => it.type === 'video');
        } else if (filterTab === 'favorite') {
            list = list.filter((it) => Boolean(it.is_favorite));
        }

        // 6. Deterministic sort: id descending
        list.sort((a, b) => {
            const idA = Number(a.id) || 0;
            const idB = Number(b.id) || 0;
            return idB - idA;
        });

        return list;
    },

    /**
     * Retrieve offline gallery stats
     */
    async getOfflineStats() {
        try {
            const raw = await AsyncStorage.getItem(STATS_KEY);
            if (raw) return JSON.parse(raw);
        } catch (e) {}

        const localCount = this.getLocalCount();
        return {
            total: localCount,
            images: localCount,
            videos: 0,
            favorites: 0,
            albums: 0,
        };
    },

    /**
     * Save an asset synced from phone (or downloaded from Drive) into the private sandbox vault.
     * Encrypts locally using AES-256-GCM at rest when native crypto is available.
     * Zero trace in public folders; automatically updates offline catalog for instant display.
     */
    async saveSyncedAsset(mediaId, sourceUri, originalFilename, mimeType = null, extraMeta = {}) {
        if (!mediaId || !sourceUri) return null;

        try {
            await this.init();

            const isVideo = Boolean(
                (mimeType && mimeType.includes('video')) ||
                (originalFilename && originalFilename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i))
            );
            const ext = isVideo ? 'mp4' : ((originalFilename && originalFilename.includes('.')) ? originalFilename.split('.').pop().toLowerCase() : 'jpg');
            const safeName = `vault_${mediaId}_${Date.now()}.${ext}`;
            const targetUri = `${VAULT_DIR}${safeName}`;

            // Check if source file exists
            const sourceInfo = await FileSystemLegacy.getInfoAsync(sourceUri);
            if (!sourceInfo.exists) {
                console.warn('[LocalVaultService] Source file does not exist for copying:', sourceUri);
                return null;
            }

            let finalTargetUri = targetUri;
            let isEncrypted = Boolean(extraMeta.alreadyEncrypted);

            if (extraMeta.alreadyEncrypted) {
                // File downloaded from Drive is already AES-256-GCM .enc
                const encTargetUri = `${VAULT_DIR}vault_${mediaId}_${Date.now()}.enc`;
                await FileSystemLegacy.copyAsync({ from: sourceUri, to: encTargetUri });
                finalTargetUri = encTargetUri;
                isEncrypted = true;
            } else if (CryptoService.isNativeCryptoAvailable() && !extraMeta.skipEncryption) {
                // Encrypt at-rest using AES-256-GCM hardware acceleration
                const encTargetUri = `${VAULT_DIR}vault_${mediaId}_${Date.now()}.enc`;
                try {
                    await CryptoService.encryptFile(sourceUri, encTargetUri);
                    finalTargetUri = encTargetUri;
                    isEncrypted = true;
                } catch (encErr) {
                    console.warn('[LocalVaultService] Native encryption failed, fallback to copy:', encErr);
                    await FileSystemLegacy.copyAsync({ from: sourceUri, to: targetUri });
                    finalTargetUri = targetUri;
                }
            } else {
                // Sandbox copy fallback
                await FileSystemLegacy.copyAsync({
                    from: sourceUri,
                    to: targetUri,
                });
            }

            // Copy or generate lightweight local thumbnail into private vault sandbox (.nomedia)
            // so grid scrolling is 0ms instant & 100% offline even when main file is encrypted .enc!
            let savedThumbUri = null;
            if (extraMeta.localThumbUri) {
                try {
                    const thumbInfo = await FileSystemLegacy.getInfoAsync(extraMeta.localThumbUri);
                    if (thumbInfo.exists) {
                        const thumbDest = `${VAULT_DIR}thumb_${mediaId}.jpg`;
                        await FileSystemLegacy.copyAsync({ from: extraMeta.localThumbUri, to: thumbDest });
                        savedThumbUri = thumbDest;
                    }
                } catch (tErr) {
                    console.warn('[LocalVaultService] Thumbnail save warning:', tErr);
                }
            } else if (!isVideo && !extraMeta.alreadyEncrypted) {
                try {
                    const thumbDest = `${VAULT_DIR}thumb_${mediaId}.jpg`;
                    const manipulated = await ImageManipulator.manipulateAsync(
                        sourceUri,
                        [{ resize: { width: 360 } }],
                        { compress: 0.72, format: ImageManipulator.SaveFormat.JPEG }
                    );
                    if (manipulated && manipulated.uri) {
                        await FileSystemLegacy.copyAsync({ from: manipulated.uri, to: thumbDest });
                        try { await FileSystemLegacy.deleteAsync(manipulated.uri, { idempotent: true }); } catch (e) {}
                        savedThumbUri = thumbDest;
                    }
                } catch (photoThumbErr) {
                    // Non-fatal: will be lazily generated on first render if needed
                }
            }

            const driveId = extraMeta.driveFileId || null;
            const pendingBackup = extraMeta.pendingBackup !== undefined ? Boolean(extraMeta.pendingBackup) : !driveId;
            const cleanTitle = (originalFilename || safeName).replace(/\.[^.]+$/, '');
            const resolvedMime = mimeType || (isVideo ? 'video/mp4' : 'image/jpeg');

            const catalogItem = {
                id: String(driveId || mediaId),
                local_media_id: String(mediaId),
                drive_file_id: driveId,
                title: (extraMeta.itemData && extraMeta.itemData.title) || cleanTitle,
                original_filename: originalFilename || safeName,
                type: isVideo ? 'video' : 'image',
                mime_type: resolvedMime,
                size: sourceInfo.size || 0,
                album_name: extraMeta.albumName || (extraMeta.itemData && extraMeta.itemData.album_name) || null,
                created_at: (extraMeta.itemData && extraMeta.itemData.created_at) || new Date().toISOString(),
                is_favorite: Boolean(extraMeta.itemData && extraMeta.itemData.is_favorite),
                pending_backup: pendingBackup,
                is_local_only: !driveId,
                ...(extraMeta.itemData || {}),
            };

            const entry = {
                mediaId: String(mediaId),
                driveFileId: driveId,
                localUri: finalTargetUri,
                localThumbUri: savedThumbUri,
                filename: originalFilename || safeName,
                albumName: catalogItem.album_name,
                size: sourceInfo.size || 0,
                mimeType: resolvedMime,
                cachedAt: Date.now(),
                isEncrypted: isEncrypted,
                pendingBackup: pendingBackup,
                itemData: catalogItem,
            };

            localFilesMap.set(String(mediaId), entry);
            if (driveId) {
                localFilesMap.set(String(driveId), entry);
            }
            if (extraMeta.dbId) {
                localFilesMap.set(String(extraMeta.dbId), entry);
            }

            await this._persistIndex();
            await this.saveOfflineCatalog([catalogItem]);
            notifyListeners();

            console.log(`[LocalVaultService] Saved media ${mediaId} to private local vault: ${finalTargetUri} (encrypted=${isEncrypted}, pendingBackup=${pendingBackup})`);
            return finalTargetUri;
        } catch (err) {
            console.error('[LocalVaultService] Error saving synced asset to local vault:', err);
            return null;
        }
    },

    /**
     * Get all unique local vault entries that are encrypted locally and waiting to be backed up to Google Drive.
     */
    async getPendingBackupEntries() {
        await this.init();
        const seen = new Set();
        const pending = [];
        for (const entry of localFilesMap.values()) {
            if (!entry || !entry.localUri) continue;
            if (entry.pendingBackup && !entry.driveFileId && !seen.has(entry.localUri)) {
                seen.add(entry.localUri);
                pending.push(entry);
            }
        }
        return pending;
    },

    /**
     * Check if a Google Drive file ID is already stored in the local Android vault.
     */
    async hasDriveFile(driveFileId) {
        if (!driveFileId) return false;
        await this.init();
        const key = String(driveFileId);
        if (localFilesMap.has(key)) return true;
        for (const entry of localFilesMap.values()) {
            if (entry && String(entry.driveFileId) === key) {
                return true;
            }
        }
        return false;
    },

    /**
     * Mark a local-first vault entry as successfully backed up to Google Drive.
     * NEVER deletes the local file — keeps it intact for 100% offline access.
     */
    async markBackedUp(localMediaId, driveFileId, thumbDriveId = null) {
        if (!localMediaId || !driveFileId) return;
        await this.init();
        const key = String(localMediaId);
        const entry = localFilesMap.get(key);
        if (!entry) return;

        const updatedItemData = {
            ...(entry.itemData || {}),
            id: String(driveFileId),
            local_media_id: key,
            drive_file_id: String(driveFileId),
            thumb_drive_id: thumbDriveId || (entry.itemData && entry.itemData.thumb_drive_id) || null,
            pending_backup: false,
            is_local_only: false,
        };

        const updatedEntry = {
            ...entry,
            driveFileId: String(driveFileId),
            pendingBackup: false,
            itemData: updatedItemData,
        };

        localFilesMap.set(key, updatedEntry);
        localFilesMap.set(String(driveFileId), updatedEntry);

        await this._persistIndex();
        await this.saveOfflineCatalog([updatedItemData]);
        notifyListeners();
    },

    /**
     * Unified download helper: downloads a single media item directly from Google Drive (Priority 1)
     * or falls back to Laravel server API (Priority 2), saves permanently into private local vault,
     * and generates a real local thumbnail (never caches server icon+filename placeholders!).
     */
    async _downloadItemToLocalVault(mediaItem) {
        if (!mediaItem || !mediaItem.id) return false;
        const idStr = String(mediaItem.id);
        const isVideo = Boolean(
            (mediaItem.mime_type && mediaItem.mime_type.includes('video')) ||
            mediaItem.type === 'video' ||
            (mediaItem.original_filename && mediaItem.original_filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)$/i))
        );
        const ext = isVideo ? 'mp4' : ((mediaItem.original_filename && mediaItem.original_filename.includes('.')) ? mediaItem.original_filename.split('.').pop().toLowerCase() : 'jpg');
        const filename = mediaItem.original_filename || mediaItem.title || `media_${idStr}.${ext}`;
        const mimeType = mediaItem.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg');
        const driveId = mediaItem.drive_file_id || (idStr.length > 15 && !idStr.startsWith('local_') ? idStr : null);

        // Priority 1: Direct download from Google Drive API (bypasses Laravel server 500 & placeholder bugs!)
        if (driveId) {
            try {
                const { GoogleDriveDirectService } = require('./googleDriveDirectService');
                const gToken = await GoogleDriveDirectService.getValidAccessToken();
                if (gToken) {
                    const tempPath = `${FileSystemLegacy.cacheDirectory}dl_gd_${idStr}_${Date.now()}`;
                    let tempThumbPath = null;
                    try {
                        await GoogleDriveDirectService.downloadFileDirectly(driveId, tempPath);
                        const dlInfo = await FileSystemLegacy.getInfoAsync(tempPath);
                        if (dlInfo.exists && (!dlInfo.size || dlInfo.size >= 512)) {
                            const isEncRemote = Boolean(
                                mediaItem.is_encrypted ||
                                (mediaItem.original_filename && mediaItem.original_filename.endsWith('.enc'))
                            );

                            // Extract real video thumbnail locally if video is plaintext, or download thumb_drive_id
                            if (isVideo && mediaItem.thumb_drive_id) {
                                try {
                                    tempThumbPath = `${FileSystemLegacy.cacheDirectory}dl_gd_th_${idStr}.jpg`;
                                    await GoogleDriveDirectService.downloadFileDirectly(mediaItem.thumb_drive_id, tempThumbPath);
                                } catch (thErr) {
                                    tempThumbPath = null;
                                }
                            } else if (isVideo && !isEncRemote) {
                                try {
                                    const VideoThumbnails = require('expo-video-thumbnails');
                                    if (VideoThumbnails?.getThumbnailAsync) {
                                        const th = await VideoThumbnails.getThumbnailAsync(tempPath, { time: 500, quality: 0.75 });
                                        if (th?.uri) tempThumbPath = th.uri;
                                    }
                                } catch (vtErr) {}
                            }

                            const savedUri = await this.saveSyncedAsset(idStr, tempPath, filename, mimeType, {
                                driveFileId: driveId,
                                dbId: mediaItem.id,
                                alreadyEncrypted: isEncRemote,
                                albumName: mediaItem.album_name || (mediaItem.album && mediaItem.album.name) || null,
                                localThumbUri: tempThumbPath,
                                pendingBackup: false,
                                itemData: mediaItem,
                            });

                            if (savedUri) {
                                return true;
                            }
                        }
                    } finally {
                        try { await FileSystemLegacy.deleteAsync(tempPath, { idempotent: true }); } catch (e) {}
                        if (tempThumbPath) {
                            try { await FileSystemLegacy.deleteAsync(tempThumbPath, { idempotent: true }); } catch (e) {}
                        }
                    }
                }
            } catch (gdErr) {
                console.warn(`[LocalVaultService] Direct Drive download fallback for ${idStr}:`, gdErr?.message || gdErr);
            }
        }

        // Priority 2: Fallback to Laravel server stream/download URL
        const rawFullUrl = mediaItem.download_url || mediaItem.stream_url;
        if (!rawFullUrl) return false;

        const fullDownloadUrl = MediaUrlHelper.resolve(rawFullUrl);
        const token = MediaUrlHelper.getToken();
        const tempSrvPath = `${FileSystemLegacy.cacheDirectory}dl_srv_${idStr}_${Date.now()}.${ext}`;
        let tempSrvThumb = null;

        try {
            const res = await FileSystemLegacy.downloadAsync(fullDownloadUrl, tempSrvPath, {
                headers: token ? { Authorization: `Bearer ${token}` } : {},
            });
            if (res.status === 200) {
                const info = await FileSystemLegacy.getInfoAsync(tempSrvPath);
                if (info.exists && (!info.size || info.size >= 512)) {
                    if (isVideo) {
                        try {
                            const VideoThumbnails = require('expo-video-thumbnails');
                            if (VideoThumbnails?.getThumbnailAsync) {
                                const th = await VideoThumbnails.getThumbnailAsync(tempSrvPath, { time: 500, quality: 0.75 });
                                if (th?.uri) tempSrvThumb = th.uri;
                            }
                        } catch (vtErr) {}
                    }
                    const savedUri = await this.saveSyncedAsset(idStr, tempSrvPath, filename, mimeType, {
                        driveFileId: driveId,
                        dbId: mediaItem.id,
                        alreadyEncrypted: false,
                        albumName: mediaItem.album_name || (mediaItem.album && mediaItem.album.name) || null,
                        localThumbUri: tempSrvThumb,
                        pendingBackup: false,
                        itemData: mediaItem,
                    });
                    return Boolean(savedUri);
                }
            }
        } catch (srvErr) {
            console.warn(`[LocalVaultService] Server download failed for ${idStr}:`, srvErr?.message || srvErr);
        } finally {
            try { await FileSystemLegacy.deleteAsync(tempSrvPath, { idempotent: true }); } catch (e) {}
            if (tempSrvThumb) {
                try { await FileSystemLegacy.deleteAsync(tempSrvThumb, { idempotent: true }); } catch (e) {}
            }
        }

        return false;
    },

    /**
     * Background auto-cache: Download media directly from Google Drive / cloud so next view is 0s instant.
     */
    async cacheMediaFromCloud(mediaItem) {
        if (!mediaItem || !mediaItem.id || SecurityService.isDecoyMode()) return;
        const idStr = String(mediaItem.id);

        if (this.hasLocalMedia(mediaItem) || activeDownloads.has(idStr)) {
            return;
        }

        activeDownloads.add(idStr);
        try {
            await this.init();
            await this._downloadItemToLocalVault(mediaItem);
        } catch (err) {
            console.warn(`[LocalVaultService] Background cache failed for media ${idStr}:`, err);
        } finally {
            activeDownloads.delete(idStr);
        }
    },

    /**
     * Delete a specific media file from local vault
     */
    async deleteLocalMedia(mediaId) {
        if (!mediaId) return;
        const idStr = String(mediaId);
        const entry = localFilesMap.get(idStr);

        if (entry) {
            try {
                await FileSystemLegacy.deleteAsync(entry.localUri, { idempotent: true });
            } catch (e) {}
            localFilesMap.delete(idStr);
            await this._persistIndex();
            console.log(`[LocalVaultService] Deleted media ${idStr} from local vault`);
        }
    },

    /**
     * Calculate total storage used by local vault in MB/GB
     */
    async getVaultStorageUsage() {
        await this.init();
        let totalBytes = 0;
        let count = 0;

        localFilesMap.forEach((entry) => {
            totalBytes += entry.size || 0;
            count++;
        });

        const mb = totalBytes / (1024 * 1024);
        let formatted = '';
        if (mb >= 1024) {
            formatted = `${(mb / 1024).toFixed(2)} GB`;
        } else {
            formatted = `${mb.toFixed(1)} MB`;
        }

        return {
            totalBytes,
            count,
            formatted,
        };
    },

    /**
     * Clear all cached files in local vault without affecting Google Drive
     */
    async clearLocalVault() {
        try {
            await this.init();

            // Delete directory content
            const dirInfo = await FileSystemLegacy.getInfoAsync(VAULT_DIR);
            if (dirInfo.exists) {
                await FileSystemLegacy.deleteAsync(VAULT_DIR, { idempotent: true });
                await FileSystemLegacy.makeDirectoryAsync(VAULT_DIR, { intermediates: true });
            }

            localFilesMap.clear();
            await AsyncStorage.removeItem(INDEX_KEY);
            notifyListeners();
            console.log('[LocalVaultService] Local vault cleared successfully');
            return true;
        } catch (err) {
            console.error('[LocalVaultService] Clear vault error:', err);
            return false;
        }
    },

    _downloadCancelled: false,
    _isDownloadingAll: false,
    _downloadProgress: {
        current: 0,
        total: 0,
        percentage: 0,
        activeFilename: '',
    },

    isDownloadAllRunning() {
        return this._isDownloadingAll;
    },

    getDownloadProgress() {
        return {
            ...this._downloadProgress,
            isRunning: this._isDownloadingAll,
        };
    },

    cancelDownloadAll() {
        this._downloadCancelled = true;
    },

    /**
     * Download entire gallery, specific items, or album to private local vault for 100% offline instant access.
     */
    async downloadAllToLocal({ items = null, albumId = null, onProgress, onComplete, onError } = {}) {
        if (this._isDownloadingAll) {
            console.warn('[LocalVaultService] Download all already in progress');
            return;
        }

        this._isDownloadingAll = true;
        this._downloadCancelled = false;

        try {
            await this.init();

            // Step 0: Direct Google Drive Pull FIRST (works 100% independently even if Laravel server returns 500 or omits drive_file_id!)
            let directPulledCount = 0;
            try {
                const { GoogleDriveDirectService } = require('./googleDriveDirectService');
                const gToken = await GoogleDriveDirectService.getValidAccessToken();
                if (gToken && !albumId) {
                    this._downloadProgress = {
                        current: 0,
                        total: 1,
                        percentage: 5,
                        activeFilename: 'Menghubungkan langsung ke Google Drive...',
                    };
                    onProgress && onProgress(this._downloadProgress);

                    const { SyncService } = require('./syncService');
                    if (SyncService?.pullMissingFromDrive) {
                        const pullRes = await SyncService.pullMissingFromDrive({ silent: false });
                        directPulledCount = pullRes?.pulledCount || 0;
                    }
                }
            } catch (directPullErr) {
                console.warn('[LocalVaultService] Direct Drive pull step warning:', directPullErr?.message || directPullErr);
            }

            // Clear stale expo-image placeholder cache so newly downloaded real local thumbnails show immediately
            try {
                const { Image: ExpoImage } = require('expo-image');
                if (ExpoImage?.clearMemoryCache) await ExpoImage.clearMemoryCache();
                if (directPulledCount > 0 && ExpoImage?.clearDiskCache) await ExpoImage.clearDiskCache();
            } catch (cacheErr) {}

            let targetItems = items;
            if (!targetItems || targetItems.length === 0) {
                try {
                    const { ApiService } = require('./api');
                    let currentPage = 1;
                    let allFetched = [];
                    let hasMore = true;

                    while (hasMore && !this._downloadCancelled) {
                        const params = { all: 1, per_page: 2000, page: currentPage };
                        if (albumId) params.album_id = albumId;
                        const res = await ApiService.getMedia(params);
                        if (res && res.success && Array.isArray(res.data)) {
                            allFetched = allFetched.concat(res.data);
                            const pag = res.pagination || res.meta;
                            const hasNextPage = pag
                                ? (Boolean(pag.has_more) || pag.current_page < pag.last_page)
                                : false;
                            if (hasNextPage && res.data.length > 0) {
                                currentPage++;
                            } else {
                                hasMore = false;
                            }
                        } else {
                            hasMore = false;
                        }
                    }
                    targetItems = allFetched;
                    if (targetItems.length > 0) {
                        await this.saveOfflineCatalog(targetItems);
                    }
                } catch (apiErr) {
                    // Server offline — use local catalog
                    targetItems = await this.getOfflineMediaCatalog({ albumId });
                }
            }

            const total = targetItems.length;
            if (total === 0) {
                this._isDownloadingAll = false;
                this._downloadProgress = { current: directPulledCount, total: directPulledCount, percentage: 100, activeFilename: '' };
                onComplete && onComplete({ successCount: directPulledCount, total: directPulledCount, skippedCount: 0, cancelled: false });
                return;
            }

            let completed = 0;
            let skipped = 0;
            let failed = 0;

            const token = MediaUrlHelper.getToken();

            // Filter out items already cached in local vault (smart ID + drive_file_id check)
            const pending = targetItems.filter((it) => {
                if (this.hasLocalMedia(it)) {
                    skipped++;
                    completed++;
                    return false;
                }
                return true;
            });

            this._downloadProgress = {
                current: completed,
                total,
                percentage: Math.round((completed / total) * 100),
                activeFilename: pending.length > 0 ? 'Menyiapkan berkas...' : 'Semua sudah tersimpan',
            };
            onProgress && onProgress(this._downloadProgress);

            if (pending.length === 0) {
                this._isDownloadingAll = false;
                onComplete && onComplete({ successCount: 0, total, skippedCount: skipped, failedCount: 0, cancelled: false });
                return;
            }

            // Concurrency pool helper (concurrency = 3 workers)
            const CONCURRENCY = 3;
            let index = 0;

            const downloadWorker = async () => {
                while (!this._downloadCancelled) {
                    let it = null;
                    if (index < pending.length) {
                        it = pending[index++];
                    } else {
                        break;
                    }
                    if (!it) break;

                    const idStr = String(it.id);
                    const isVideo = Boolean(
                        (it.mime_type && it.mime_type.includes('video')) ||
                        it.type === 'video' ||
                        (it.original_filename && it.original_filename.match(/\.(mp4|mov|m4v)$/i))
                    );
                    const ext = isVideo ? 'mp4' : 'jpg';
                    const filename = it.original_filename || it.title || `media_${idStr}.${ext}`;

                    this._downloadProgress = {
                        current: completed,
                        total,
                        percentage: Math.round((completed / total) * 100),
                        activeFilename: filename,
                    };
                    onProgress && onProgress(this._downloadProgress);

                    try {
                        const ok = await this._downloadItemToLocalVault(it);
                        if (!ok) {
                            failed++;
                        }
                    } catch (itemErr) {
                        console.warn(`[LocalVaultService] Failed downloading ${idStr}:`, itemErr);
                        failed++;
                    } finally {
                        completed++;
                        this._downloadProgress = {
                            current: completed,
                            total,
                            percentage: Math.round((completed / total) * 100),
                            activeFilename: filename,
                        };
                        onProgress && onProgress(this._downloadProgress);
                    }
                }
            };

            const workers = Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => downloadWorker());
            await Promise.all(workers);

            await this._persistIndex();

            this._isDownloadingAll = false;
            const cancelled = this._downloadCancelled;

            onComplete && onComplete({
                successCount: completed - skipped - failed,
                total,
                skippedCount: skipped,
                failedCount: failed,
                cancelled,
            });
        } catch (err) {
            this._isDownloadingAll = false;
            console.error('[LocalVaultService] Download all error:', err);
            onError && onError(err);
        }
    },

    // Background auto-sync queue for 100% offline gallery
    _autoSyncQueue: [],
    _isAutoSyncRunning: false,
    _autoSyncListeners: new Set(),

    subscribeAutoSync(cb) {
        this._autoSyncListeners.add(cb);
        return () => this._autoSyncListeners.delete(cb);
    },

    _notifyAutoSync(status) {
        this._autoSyncListeners.forEach((cb) => {
            try { cb(status); } catch (e) {}
        });
    },

    /**
     * Automatically downloads any media items that are not yet cached in the local vault.
     * Operates non-blockingly in the background so the entire gallery is 100% available offline.
     */
    async autoSyncGalleryToLocal(items) {
        if (!Array.isArray(items) || items.length === 0 || SecurityService.isDecoyMode()) return;
        await this.init();

        const missing = items.filter((it) => !this.hasLocalMedia(it));
        if (missing.length === 0) return;

        const queueIds = new Set(this._autoSyncQueue.map((m) => String(m.id)));
        for (const it of missing) {
            const idStr = String(it.id);
            if (!queueIds.has(idStr)) {
                this._autoSyncQueue.push(it);
                queueIds.add(idStr);
            }
        }

        if (this._isAutoSyncRunning) return;
        this._isAutoSyncRunning = true;

        const totalToSync = this._autoSyncQueue.length;
        let syncedCount = 0;
        this._notifyAutoSync({ isSyncing: true, current: 0, total: totalToSync, percentage: 0 });

        const token = MediaUrlHelper.getToken();

        const worker = async () => {
            while (this._autoSyncQueue.length > 0) {
                const it = this._autoSyncQueue.shift();
                if (!it || !it.id) continue;
                if (this.hasLocalMedia(it)) {
                    syncedCount++;
                    continue;
                }

                const idStr = String(it.id);
                const isVideo = Boolean(
                    it.type === 'video' ||
                    (it.mime_type && it.mime_type.includes('video')) ||
                    (it.filename && it.filename.match(/\.(mp4|mov|m4v|3gp|webm)$/i)) ||
                    (it.title && it.title.match(/\.(mp4|mov|m4v|3gp|webm)$/i))
                );
                const ext = isVideo ? 'mp4' : 'jpg';
                const filename = it.original_filename || it.filename || it.title || `media_${idStr}.${ext}`;
                const targetFullUri = `${VAULT_DIR}full_${idStr}.${ext}`;
                const targetThumbUri = `${VAULT_DIR}thumb_${idStr}.jpg`;

                try {
                    // 1. Download thumbnail
                    const rawThumb = it.thumbnail_url;
                    if (rawThumb) {
                        try {
                            const thumbUrl = MediaUrlHelper.resolve(rawThumb);
                            await FileSystemLegacy.downloadAsync(thumbUrl, targetThumbUri, {
                                headers: token ? { Authorization: `Bearer ${token}` } : {},
                            });
                        } catch (tErr) {}
                    }

                    // 2. Download full media file
                    const rawFull = it.download_url || it.stream_url;
                    if (rawFull) {
                        const fullUrl = MediaUrlHelper.resolve(rawFull);
                        const res = await FileSystemLegacy.downloadAsync(fullUrl, targetFullUri, {
                            headers: token ? { Authorization: `Bearer ${token}` } : {},
                        });

                        if (res.status === 200) {
                            const fullInfo = await FileSystemLegacy.getInfoAsync(targetFullUri);
                            const thumbInfo = await FileSystemLegacy.getInfoAsync(targetThumbUri);

                            if (fullInfo.exists && (!fullInfo.size || fullInfo.size >= 512)) {
                                const entry = {
                                    mediaId: idStr,
                                    driveFileId: it.drive_file_id || null,
                                    localUri: targetFullUri,
                                    localThumbUri: thumbInfo.exists ? targetThumbUri : targetFullUri,
                                    filename,
                                    size: fullInfo.size || 0,
                                    mimeType: it.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg'),
                                    cachedAt: Date.now(),
                                    itemData: it,
                                };
                                localFilesMap.set(idStr, entry);
                                if (it.drive_file_id) {
                                    localFilesMap.set(String(it.drive_file_id), entry);
                                }
                                notifyListeners();
                            }
                        }
                    }
                } catch (dlErr) {
                    console.warn(`[LocalVaultService] Auto-sync download error for ${idStr}:`, dlErr?.message || dlErr);
                } finally {
                    syncedCount++;
                    const pct = Math.round((syncedCount / totalToSync) * 100);
                    this._notifyAutoSync({ isSyncing: true, current: syncedCount, total: totalToSync, percentage: pct });
                }
            }
        };

        try {
            await Promise.all([worker(), worker()]);
            await this._persistIndex();
            notifyListeners();
            this._notifyAutoSync({ isSyncing: false, isComplete: true, current: totalToSync, total: totalToSync, percentage: 100 });
        } catch (e) {
            console.warn('[LocalVaultService] AutoSync workers error:', e);
        } finally {
            this._isAutoSyncRunning = false;
        }
    },
};
