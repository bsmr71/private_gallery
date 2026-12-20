import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image as RNImage } from 'react-native';
import { SecurityService } from './securityService';
import { MediaUrlHelper } from './mediaUrl';
import { CryptoService } from './cryptoService';

const VAULT_DIR = `${FileSystemLegacy.documentDirectory}vault_storage/`;
const INDEX_FILE = `${VAULT_DIR}.vault_index.json`;
const CATALOG_FILE = `${VAULT_DIR}.vault_catalog.json`;
const ALBUMS_FILE = `${VAULT_DIR}.vault_albums.json`;
const INDEX_KEY = '@vault_local_files_index';
const CATALOG_KEY = '@vault_offline_catalog';
const STATS_KEY = '@vault_offline_stats';

const THUMB_VERSION = 2;
const THUMB_SHORT_SIDE = 720;
const THUMB_JPEG_QUALITY = 0.88;

// In-memory index cache for 0ms synchronous lookups: Map<mediaId, Entry>
let localFilesMap = new Map();
// Track ONLY explicitly deleted local URIs so _persistIndex NEVER wipes entries added by Native Kotlin on disk!
const explicitlyDeletedUris = new Set();
// In-memory Drive catalog cache (immune to concurrent disk write races & 0ms filter/scroll!)
let inMemoryCatalogMap = new Map();
let catalogLoadedFromDisk = false;
let catalogWriteChain = Promise.resolve();
let indexWriteChain = Promise.resolve();
let isInitialized = false;
const activeDownloads = new Set();
const visibleDownloadQueue = [];
let activeVisibleWorkers = 0;
const MAX_VISIBLE_WORKERS = 4;
const activeThumbBuilds = new Map();
const activeDecryptions = new Map();
const thumbUpgradeQueue = [];
const queuedThumbUpgradeKeys = new Set();
const failedThumbUpgradeKeys = new Set();
let activeThumbUpgradeWorkers = 0;
const MAX_THUMB_UPGRADE_WORKERS = 2;
let persistDebounceTimer = null;
const listeners = new Set();

function upgradeDriveThumbnailUrl(url) {
    if (!url || typeof url !== 'string') return null;
    if (url.includes('gallery.bsmrlab.com')) return null;
    if (/=s\d+/.test(url)) return url.replace(/=s\d+/, '=s1024');
    if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+/, '=s1024');
    return url;
}

function getImageDimensions(uri) {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                resolve(null);
            }
        }, 1500);

        try {
            RNImage.getSize(
                uri,
                (width, height) => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve({ width, height });
                    }
                },
                () => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve(null);
                    }
                }
            );
        } catch (e) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(null);
            }
        }
    });
}

async function generateCrispThumbFile(sourceImageUri, key) {
    const safeKey = String(key).replace(/[^a-zA-Z0-9._-]/g, '_');
    const thumbDest = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeKey}.jpg`;
    let actions = [{ resize: { width: THUMB_SHORT_SIDE } }];

    const dims = await getImageDimensions(sourceImageUri);
    if (dims && dims.width > 0 && dims.height > 0) {
        const shortSide = Math.min(dims.width, dims.height);
        if (shortSide <= THUMB_SHORT_SIDE) {
            // Keep original dimensions if already <= 720px on short side (never upscale!)
            actions = [];
        } else if (dims.width >= dims.height) {
            // Landscape: pin height to 720px so 1:1 grid cover crop stays full 720x720 HD
            actions = [{ resize: { height: THUMB_SHORT_SIDE } }];
        } else {
            // Portrait: pin width to 720px so 1:1 grid cover crop stays full 720x720 HD
            actions = [{ resize: { width: THUMB_SHORT_SIDE } }];
        }
    }

    const manipulated = await ImageManipulator.manipulateAsync(
        sourceImageUri,
        actions,
        { compress: THUMB_JPEG_QUALITY, format: ImageManipulator.SaveFormat.JPEG }
    );

    if (manipulated && manipulated.uri) {
        await FileSystemLegacy.copyAsync({ from: manipulated.uri, to: thumbDest });
        try { await FileSystemLegacy.deleteAsync(manipulated.uri, { idempotent: true }); } catch (e) { }
        return thumbDest;
    }
    return null;
}

function cleanStr(val) {
    if (val === null || val === undefined) return null;
    const s = String(val).trim();
    if (!s || s.toLowerCase() === 'null' || s.toLowerCase() === 'undefined') return null;
    return s;
}

function sanitizeVaultEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const localUri = cleanStr(raw.localUri);
    if (!localUri) return null;
    const driveFileId = cleanStr(raw.driveFileId);
    const localThumbUri = cleanStr(raw.localThumbUri);
    const albumName = cleanStr(raw.albumName);
    const sha256 = cleanStr(raw.sha256);
    return {
        ...raw,
        mediaId: cleanStr(raw.mediaId) || (sha256 && sha256.length >= 24 ? `v_${sha256.slice(0, 24)}` : `local_${Date.now()}`),
        driveFileId,
        thumbDriveId: cleanStr(raw.thumbDriveId),
        metaDriveId: cleanStr(raw.metaDriveId),
        sha256,
        localUri,
        localThumbUri,
        albumName,
        resumableUploadUri: cleanStr(raw.resumableUploadUri),
        resumableUploadName: cleanStr(raw.resumableUploadName),
        backupLastError: cleanStr(raw.backupLastError),
    };
}

function resolveBackupStatus(entry) {
    if (!entry) return 'cloud_only';
    if (cleanStr(entry.driveFileId)) return 'backed_up';
    if (entry.backupStatus) return entry.backupStatus;
    return entry.pendingBackup ? 'pending_backup' : 'backed_up';
}

function resolvePlayableExtension(entry) {
    const isVideo = Boolean(
        (entry.mimeType && entry.mimeType.includes('video')) ||
        (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)(\.enc)?$/i))
    );
    if (isVideo) {
        const raw = (entry.filename || '').replace(/\.enc$/i, '');
        const ext = raw.includes('.') ? raw.split('.').pop().toLowerCase() : 'mp4';
        return ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv'].includes(ext) ? ext : 'mp4';
    }
    const raw = (entry.filename || '').replace(/\.enc$/i, '');
    const ext = raw.includes('.') ? raw.split('.').pop().toLowerCase() : '';
    if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'bmp'].includes(ext)) {
        return ext;
    }
    if (entry.mimeType && entry.mimeType.includes('png')) return 'png';
    if (entry.mimeType && entry.mimeType.includes('webp')) return 'webp';
    if (entry.mimeType && entry.mimeType.includes('gif')) return 'gif';
    return 'jpg';
}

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

            // 2. Load stored index from file-based JSON (NO 2MB Android AsyncStorage CursorWindow limit!)
            let loadedFromFile = false;
            try {
                const idxFileInfo = await FileSystemLegacy.getInfoAsync(INDEX_FILE);
                if (idxFileInfo.exists) {
                    const rawFileIndex = await FileSystemLegacy.readAsStringAsync(INDEX_FILE);
                    if (rawFileIndex) {
                        const parsed = JSON.parse(rawFileIndex);
                        if (Array.isArray(parsed)) {
                            const validEntries = parsed.filter((item) => item && item.localUri && (!item.size || item.size >= 512));
                            validEntries.forEach((item) => {
                                localFilesMap.set(String(item.mediaId), item);
                                if (item.driveFileId) localFilesMap.set(String(item.driveFileId), item);
                            });
                            loadedFromFile = true;
                        }
                    }
                }
            } catch (fileIdxErr) {
                console.warn('[LocalVaultService] Index file read warning:', fileIdxErr?.message || fileIdxErr);
            }

            // Legacy migration from AsyncStorage (isolated try/catch so Android >2MB CursorWindow error NEVER blocks disk scan!)
            if (!loadedFromFile) {
                try {
                    const rawIndex = await AsyncStorage.getItem(INDEX_KEY);
                    if (rawIndex) {
                        const parsed = JSON.parse(rawIndex);
                        if (Array.isArray(parsed)) {
                            const validEntries = parsed.filter((item) => item && item.localUri && (!item.size || item.size >= 512));
                            validEntries.forEach((item) => {
                                localFilesMap.set(String(item.mediaId), item);
                                if (item.driveFileId) localFilesMap.set(String(item.driveFileId), item);
                            });
                            await this._persistIndex();
                        }
                    }
                } catch (legacyErr) {
                    console.warn('[LocalVaultService] Legacy AsyncStorage index too large or corrupt, clearing key & recovering from disk:', legacyErr?.message || legacyErr);
                    AsyncStorage.removeItem(INDEX_KEY).catch(() => { });
                }
            }

            // 3. ALWAYS scan VAULT_DIR to auto-recover ALL files on disk (recovers full 9+ GB local vault!)
            try {
                const diskFiles = await FileSystemLegacy.readDirectoryAsync(VAULT_DIR);
                const knownUris = new Set(Array.from(localFilesMap.values()).map((e) => e && e.localUri).filter(Boolean));
                let recoveredCount = 0;

                for (const filename of diskFiles) {
                    if (!filename || filename.startsWith('.') || filename.startsWith('thumb_')) continue;

                    const fileUri = `${VAULT_DIR}${filename}`;
                    if (knownUris.has(fileUri)) continue;

                    let mediaId = null;
                    let isVideo = false;
                    const isEncFile = filename.toLowerCase().endsWith('.enc');

                    const fullMatch = filename.match(/^full_([^_.]+)\.([a-zA-Z0-9]+)$/i);
                    const cloudMatch = filename.match(/^cloud_(.+)_([0-9]+)\.([a-zA-Z0-9]+)$/i);
                    const vaultMatch = filename.match(/^vault_(.+)_([0-9]+)\.([a-zA-Z0-9]+)$/i);

                    if (fullMatch) {
                        mediaId = fullMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi'].includes(fullMatch[2].toLowerCase());
                    } else if (cloudMatch) {
                        mediaId = cloudMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi'].includes(cloudMatch[3].toLowerCase());
                    } else if (vaultMatch) {
                        mediaId = vaultMatch[1];
                        isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi'].includes(vaultMatch[3].toLowerCase());
                    } else {
                        // Catch-all: recover ANY media or .enc file stored in VAULT_DIR regardless of naming pattern
                        const ext = filename.includes('.') ? filename.split('.').pop().toLowerCase() : '';
                        const knownMediaExt = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi', 'enc'].includes(ext);
                        if (knownMediaExt) {
                            mediaId = filename.replace(/\.[^.]+$/, '');
                            isVideo = ['mp4', 'mov', 'm4v', '3gp', 'webm', 'mkv', 'avi'].includes(ext);
                        }
                    }

                    if (mediaId && !localFilesMap.has(String(mediaId))) {
                        const fileInfo = await FileSystemLegacy.getInfoAsync(fileUri);
                        if (fileInfo.exists && (!fileInfo.size || fileInfo.size >= 512)) {
                            const safeKey = String(mediaId).replace(/[^a-zA-Z0-9._-]/g, '_');
                            const thumbV2Uri = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeKey}.jpg`;
                            const thumbV1Uri = `${VAULT_DIR}thumb_${mediaId}.jpg`;
                            const thumbV2Info = await FileSystemLegacy.getInfoAsync(thumbV2Uri);
                            const thumbV1Info = thumbV2Info.exists ? { exists: false } : await FileSystemLegacy.getInfoAsync(thumbV1Uri);

                            const resolvedThumbUri = thumbV2Info.exists
                                ? thumbV2Uri
                                : (thumbV1Info.exists ? thumbV1Uri : (isEncFile || isVideo ? null : fileUri));

                            const entry = {
                                mediaId: String(mediaId),
                                localUri: fileUri,
                                localThumbUri: resolvedThumbUri,
                                thumbVersion: thumbV2Info.exists ? THUMB_VERSION : (thumbV1Info.exists ? 1 : 0),
                                filename: filename,
                                size: fileInfo.size || 0,
                                mimeType: isVideo ? 'video/mp4' : 'image/jpeg',
                                isEncrypted: isEncFile,
                                pendingBackup: String(mediaId).startsWith('local_'),
                                backupStatus: String(mediaId).startsWith('local_') ? 'pending_backup' : 'backed_up',
                                cachedAt: fileInfo.modificationTime ? fileInfo.modificationTime * 1000 : Date.now(),
                            };

                            localFilesMap.set(String(mediaId), entry);
                            knownUris.add(fileUri);
                            recoveredCount++;
                        }
                    }
                }

                if (recoveredCount > 0) {
                    console.log(`[LocalVaultService] Auto-recovered ${recoveredCount} files from disk storage`);
                    await this._persistIndex();
                }
            } catch (scanErr) {
                console.warn('[LocalVaultService] Disk scan warning:', scanErr);
            }

            // Load cached Drive catalog into RAM once on init
            if (!catalogLoadedFromDisk) {
                try {
                    const catInfo = await FileSystemLegacy.getInfoAsync(CATALOG_FILE);
                    if (catInfo.exists) {
                        const rawCatalog = await FileSystemLegacy.readAsStringAsync(CATALOG_FILE);
                        if (rawCatalog) {
                            const parsed = JSON.parse(rawCatalog);
                            if (Array.isArray(parsed)) {
                                parsed.forEach((it) => {
                                    if (it && (it.drive_file_id || it.id)) {
                                        const key = String(it.drive_file_id || it.id);
                                        inMemoryCatalogMap.set(key, it);
                                    }
                                });
                            }
                        }
                    }
                } catch (catErr) {
                    console.warn('[LocalVaultService] Catalog file read warning (will rebuild from Drive):', catErr?.message || catErr);
                } finally {
                    catalogLoadedFromDisk = true;
                }
            }

            isInitialized = true;
            console.log(`[LocalVaultService] Initialized with ${localFilesMap.size} local vault items & ${inMemoryCatalogMap.size} catalog items`);
        } catch (err) {
            console.warn('[LocalVaultService] Init error:', err);
            isInitialized = true;
        }
    },

    /**
     * Immediately absorb a single entry emitted by Native Kotlin VaultIngestEngine (0ms real-time UI update!).
     */
    ingestNativeEntry(rawEntry) {
        const entry = sanitizeVaultEntry(rawEntry);
        if (!entry) return false;
        localFilesMap.set(String(entry.mediaId), entry);
        if (entry.driveFileId) localFilesMap.set(String(entry.driveFileId), entry);
        isInitialized = true;
        notifyListeners();
        return true;
    },

    /**
     * Reload vault index & catalog from disk with safe MERGE (never clobbers in-memory entries or loses driveFileId!).
     */
    async reloadFromDisk() {
        try {
            let didChange = false;
            const idxFileInfo = await FileSystemLegacy.getInfoAsync(INDEX_FILE);
            if (idxFileInfo.exists) {
                const rawFileIndex = await FileSystemLegacy.readAsStringAsync(INDEX_FILE);
                if (rawFileIndex) {
                    const parsed = JSON.parse(rawFileIndex);
                    if (Array.isArray(parsed)) {
                        const mergedByUri = new Map();
                        const mergedBySha = new Map();

                        // 1. Seed from disk (authoritative for native VaultIngestEngine, VaultDriveDownloadEngine & VaultBackgroundWorker)
                        for (const raw of parsed) {
                            const item = sanitizeVaultEntry(raw);
                            if (!item || (item.size && item.size < 512)) continue;
                            mergedByUri.set(item.localUri, item);
                            if (item.sha256) mergedBySha.set(item.sha256, item);
                        }

                        // 2. Preserve any in-memory-only updates (e.g. driveFileId or thumb just written in JS)
                        for (const memRaw of localFilesMap.values()) {
                            const mem = sanitizeVaultEntry(memRaw);
                            if (!mem) continue;
                            const disk = mergedByUri.get(mem.localUri) || (mem.sha256 ? mergedBySha.get(mem.sha256) : null);
                            if (disk) {
                                if (!disk.driveFileId && mem.driveFileId) {
                                    disk.driveFileId = mem.driveFileId;
                                    disk.pendingBackup = false;
                                    disk.backupStatus = 'backed_up';
                                }
                                if (!disk.localThumbUri && mem.localThumbUri) {
                                    disk.localThumbUri = mem.localThumbUri;
                                    disk.thumbVersion = mem.thumbVersion || disk.thumbVersion;
                                }
                            } else {
                                mergedByUri.set(mem.localUri, mem);
                                if (mem.sha256) mergedBySha.set(mem.sha256, mem);
                            }
                        }

                        const nextMap = new Map();
                        for (const item of mergedByUri.values()) {
                            nextMap.set(String(item.mediaId), item);
                            if (item.driveFileId) nextMap.set(String(item.driveFileId), item);
                        }
                        localFilesMap = nextMap;
                        didChange = true;
                    }
                }
            }

            // Also merge .vault_catalog.json written by Native VaultDriveDownloadEngine while app was in background
            try {
                const catInfo = await FileSystemLegacy.getInfoAsync(CATALOG_FILE);
                if (catInfo.exists) {
                    const rawCatalog = await FileSystemLegacy.readAsStringAsync(CATALOG_FILE);
                    if (rawCatalog) {
                        const parsedCat = JSON.parse(rawCatalog);
                        if (Array.isArray(parsedCat) && parsedCat.length > 0) {
                            for (const it of parsedCat) {
                                if (it && (it.drive_file_id || it.id)) {
                                    const key = String(it.drive_file_id || it.id);
                                    if (!inMemoryCatalogMap.has(key)) {
                                        inMemoryCatalogMap.set(key, it);
                                        didChange = true;
                                    }
                                }
                            }
                            catalogLoadedFromDisk = true;
                        }
                    }
                }
            } catch (catReloadErr) { }

            isInitialized = true;
            if (didChange) {
                notifyListeners();
            }
        } catch (err) {
            console.warn('[LocalVaultService] reloadFromDisk warning:', err?.message || err);
        }
    },

    /**
     * ZERO-LEAK INVARIANT: Wipe all transient decrypted plaintext files (photos/videos)
     * from cacheDirectory & memory cache whenever the app locks or goes to background!
     */
    async wipeTransientDecryptedCache() {
        try {
            const cacheDir = FileSystemLegacy.cacheDirectory;
            if (!cacheDir) return 0;
            const files = await FileSystemLegacy.readDirectoryAsync(cacheDir);
            let wiped = 0;
            const prefixes = this._isDownloadingAll
                ? ['transient_play_', 'export_', 'vid_dl_']
                : ['transient_play_', 'thumb_dec_', 'export_', 'vid_dl_', 'sync_stg_', 'dl_gd_', 'dl_srv_'];
            for (const f of files) {
                if (prefixes.some((p) => f.startsWith(p))) {
                    try {
                        await FileSystemLegacy.deleteAsync(`${cacheDir}${f}`, { idempotent: true });
                        wiped++;
                    } catch (e) { }
                }
            }
            try {
                const { Image: ExpoImage } = require('expo-image');
                if (ExpoImage?.clearMemoryCache) await ExpoImage.clearMemoryCache();
            } catch (e) { }
            if (wiped > 0) {
                console.log(`[LocalVaultService] Auto-wiped ${wiped} transient decrypted cache file(s)`);
            }
            return wiped;
        } catch (err) {
            return 0;
        }
    },

    /**
     * Find an existing vault entry by exact SHA-256 content hash to prevent duplicate encryption.
     */
    findBySha256(sha256) {
        if (!sha256) return null;
        for (const entry of localFilesMap.values()) {
            if (entry && entry.sha256 && entry.sha256 === sha256) {
                return entry;
            }
        }
        return null;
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

            for (const item of localFilesMap.values()) {
                if (
                    item.mediaId === idStr ||
                    item.driveFileId === idStr ||
                    item.sha256 === idStr ||
                    item.localUri === idStr
                ) {
                    localFilesMap.set(idStr, item);
                    return item;
                }
            }
            return null;
        }

        const item = mediaIdOrItem;
        const candidates = [
            item.id,
            item.local_media_id,
            item.drive_file_id,
            item.google_drive_file_id,
            item.file_id,
        ].map(cleanStr).filter(Boolean);

        for (const c of candidates) {
            if (localFilesMap.has(c)) {
                const found = localFilesMap.get(c);
                // Alias other keys to the EXACT SAME entry object WITHOUT mutating entry.mediaId!
                for (const alias of candidates) {
                    if (!localFilesMap.has(alias)) {
                        localFilesMap.set(alias, found);
                    }
                }
                return found;
            }
        }

        const targetSha = cleanStr(item.sha256);
        const targetLocalUri = cleanStr(item.localUri);
        if (targetSha || targetLocalUri) {
            for (const entry of localFilesMap.values()) {
                if (
                    (targetSha && entry.sha256 === targetSha) ||
                    (targetLocalUri && entry.localUri === targetLocalUri)
                ) {
                    for (const alias of candidates) {
                        if (!localFilesMap.has(alias)) localFilesMap.set(alias, entry);
                    }
                    return entry;
                }
            }
        }

        // Strict fallback: match by filename ONLY when file size (> 0) also matches identically
        const filename = cleanStr(item.original_filename || item.filename);
        const itemSize = Number(item.size) || 0;
        if (filename && itemSize > 0) {
            for (const entry of localFilesMap.values()) {
                if (
                    (entry.filename === filename || entry.itemData?.original_filename === filename) &&
                    Number(entry.size) === itemSize
                ) {
                    for (const alias of candidates) {
                        if (!localFilesMap.has(alias)) localFilesMap.set(alias, entry);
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
     * Works INSTANTLY (0s) for ANY local item (🔒 pending_backup, ☁️↑ backing_up, ☁️✓ backed_up)
     * — even if localFilesMap is mid-sync or item ID transitioned!
     */
    async getPlayableLocalUri(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return null;
        await this.init();

        let entry = this._resolveEntry(mediaIdOrItem);
        const objItem = typeof mediaIdOrItem === 'object' ? mediaIdOrItem : null;
        const directLocalUri = cleanStr(entry?.localUri) || cleanStr(objItem?.localUri);

        if (!directLocalUri) {
            return null;
        }

        // Synthesize fallback entry from item object if localFilesMap missed during rapid reload/ID transition
        if (!entry) {
            entry = {
                mediaId: cleanStr(objItem?.local_media_id) || cleanStr(objItem?.id) || `tmp_${Date.now()}`,
                localUri: directLocalUri,
                filename: objItem?.original_filename || objItem?.title || directLocalUri.split('/').pop(),
                mimeType: objItem?.mime_type || (objItem?.type === 'video' ? 'video/mp4' : 'image/jpeg'),
                isEncrypted: Boolean(objItem?.is_encrypted || directLocalUri.endsWith('.enc')),
            };
        }

        const mediaId = entry.mediaId || (objItem ? (objItem.local_media_id || objItem.id) : mediaIdOrItem);

        if (entry.isEncrypted || directLocalUri.endsWith('.enc')) {
            const safeKey = String(mediaId).replace(/[^a-zA-Z0-9._-]/g, '_');
            const ext = resolvePlayableExtension(entry);
            const cachePlayUri = `${FileSystemLegacy.cacheDirectory}transient_play_${safeKey}.${ext}`;

            if (activeDecryptions.has(cachePlayUri)) {
                return await activeDecryptions.get(cachePlayUri);
            }

            const decryptPromise = (async () => {
                const tempDecryptUri = `${cachePlayUri}.tmp_${Date.now()}`;
                try {
                    const info = await FileSystemLegacy.getInfoAsync(cachePlayUri);
                    if (info.exists && info.size >= 512) {
                        return cachePlayUri;
                    }

                    const srcInfo = await FileSystemLegacy.getInfoAsync(directLocalUri);
                    if (!srcInfo.exists || (srcInfo.size !== undefined && srcInfo.size < 44)) {
                        return null;
                    }

                    await CryptoService.decryptFile(directLocalUri, tempDecryptUri);
                    const verified = await FileSystemLegacy.getInfoAsync(tempDecryptUri);
                    if (verified.exists && verified.size >= 512) {
                        try { await FileSystemLegacy.deleteAsync(cachePlayUri, { idempotent: true }); } catch (e) { }
                        await FileSystemLegacy.moveAsync({ from: tempDecryptUri, to: cachePlayUri });
                        return cachePlayUri;
                    }
                } catch (e) {
                    console.warn('[LocalVaultService] Failed to decrypt local file for playback:', e);
                    try { await FileSystemLegacy.deleteAsync(tempDecryptUri, { idempotent: true }); } catch (delErr) { }
                    return null;
                } finally {
                    activeDecryptions.delete(cachePlayUri);
                }
                return null;
            })();

            activeDecryptions.set(cachePlayUri, decryptPromise);
            return await decryptPromise;
        }

        // Verify unencrypted file exists on disk and is non-empty
        try {
            const info = await FileSystemLegacy.getInfoAsync(directLocalUri);
            if (!info.exists || (info.size !== undefined && info.size < 512)) {
                return null;
            }
        } catch (e) {
            return null;
        }

        return directLocalUri;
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
            } catch (e) { }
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
     * Check synchronously whether an existing local photo thumbnail is legacy v1 (360px)
     * and should be lazily upgraded in background to crisp 720px HD (thumbVersion = 2).
     */
    needsThumbUpgrade(mediaIdOrItem) {
        if (!mediaIdOrItem || SecurityService.isDecoyMode()) return false;
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry || !entry.localUri) return false;
        if ((entry.thumbVersion || 0) >= THUMB_VERSION) return false;

        const key = String(entry.mediaId || '');
        if (!key || failedThumbUpgradeKeys.has(key)) return false;

        const isVideo = Boolean(
            (entry.mimeType && entry.mimeType.includes('video')) ||
            (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)(\.enc)?$/i))
        );
        if (isVideo) return false;

        // If unencrypted image is rendered directly from its full original file, it is already crisp!
        if (!entry.isEncrypted && entry.localThumbUri === entry.localUri) {
            return false;
        }

        // Only upgrade when an older v1 thumbnail exists (missing thumbs are built by getOrCreateLocalThumbUri)
        return Boolean(entry.localThumbUri && !entry.localThumbUri.includes(`thumb_v${THUMB_VERSION}_`));
    },

    /**
     * Queue a legacy v1 (360px) local thumbnail for non-blocking background upgrade to crisp 720px HD.
     * Runs strictly locally from the encrypted .enc file (0 network calls, max 2 concurrent workers).
     */
    queueThumbUpgrade(mediaIdOrItem) {
        if (!this.needsThumbUpgrade(mediaIdOrItem)) return;
        const entry = this._resolveEntry(mediaIdOrItem);
        if (!entry || !entry.mediaId) return;

        const key = String(entry.mediaId);
        if (queuedThumbUpgradeKeys.has(key) || failedThumbUpgradeKeys.has(key)) return;

        queuedThumbUpgradeKeys.add(key);
        thumbUpgradeQueue.unshift(entry);
        if (thumbUpgradeQueue.length > 48) {
            const dropped = thumbUpgradeQueue.pop();
            if (dropped && dropped.mediaId) queuedThumbUpgradeKeys.delete(String(dropped.mediaId));
        }

        const runNext = () => {
            while (activeThumbUpgradeWorkers < MAX_THUMB_UPGRADE_WORKERS && thumbUpgradeQueue.length > 0) {
                const nextEntry = thumbUpgradeQueue.shift();
                if (!nextEntry || !nextEntry.mediaId) break;
                const nextKey = String(nextEntry.mediaId);
                if ((nextEntry.thumbVersion || 0) >= THUMB_VERSION) {
                    queuedThumbUpgradeKeys.delete(nextKey);
                    continue;
                }

                activeThumbUpgradeWorkers++;
                (async () => {
                    try {
                        const playableUri = await this.getPlayableLocalUri(nextKey);
                        if (!playableUri) {
                            failedThumbUpgradeKeys.add(nextKey);
                            return;
                        }
                        const oldThumbUri = nextEntry.localThumbUri;
                        const newThumbUri = await generateCrispThumbFile(playableUri, nextKey);
                        if (newThumbUri) {
                            nextEntry.localThumbUri = newThumbUri;
                            nextEntry.thumbVersion = THUMB_VERSION;
                            if (nextEntry.itemData && (!nextEntry.itemData.thumbnail_url || String(nextEntry.itemData.thumbnail_url).startsWith('file://'))) {
                                nextEntry.itemData.thumbnail_url = newThumbUri;
                            }
                            if (oldThumbUri && oldThumbUri !== newThumbUri && oldThumbUri !== nextEntry.localUri) {
                                FileSystemLegacy.deleteAsync(oldThumbUri, { idempotent: true }).catch(() => { });
                            }
                            notifyListeners();
                            this._schedulePersistIndex();
                        } else {
                            failedThumbUpgradeKeys.add(nextKey);
                        }
                    } catch (e) {
                        failedThumbUpgradeKeys.add(nextKey);
                    } finally {
                        queuedThumbUpgradeKeys.delete(nextKey);
                        activeThumbUpgradeWorkers--;
                        runNext();
                    }
                })();
            }
        };

        runNext();
    },

    /**
     * Lazily generate & cache a crisp 720px HD local JPEG thumbnail inside VAULT_DIR (.nomedia) for an encrypted photo.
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
            (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)(\.enc)?$/i))
        );
        if (isVideo) return null;

        const key = String(entry.mediaId || (typeof mediaIdOrItem === 'object' ? mediaIdOrItem.id : mediaIdOrItem));
        if (activeThumbBuilds.has(key)) {
            return await activeThumbBuilds.get(key);
        }

        const buildPromise = (async () => {
            try {
                const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
                const thumbDest = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeKey}.jpg`;
                const existingThumbInfo = await FileSystemLegacy.getInfoAsync(thumbDest);
                if (existingThumbInfo.exists && (!existingThumbInfo.size || existingThumbInfo.size >= 512)) {
                    entry.localThumbUri = thumbDest;
                    entry.thumbVersion = THUMB_VERSION;
                    this._schedulePersistIndex();
                    notifyListeners();
                    return thumbDest;
                }

                // Decrypt encrypted photo locally (0 network calls)
                const playableUri = await this.getPlayableLocalUri(entry.mediaId);
                if (!playableUri) return null;

                let createdThumbUri = null;
                try {
                    createdThumbUri = await generateCrispThumbFile(playableUri, key);
                } catch (manipErr) {
                    // Fallback: copy decrypted image directly as thumbnail
                    await FileSystemLegacy.copyAsync({ from: playableUri, to: thumbDest });
                    createdThumbUri = thumbDest;
                }

                if (createdThumbUri) {
                    entry.localThumbUri = createdThumbUri;
                    entry.thumbVersion = THUMB_VERSION;
                    if (entry.itemData) {
                        entry.itemData.thumbnail_url = createdThumbUri;
                    }
                    this._schedulePersistIndex();
                    notifyListeners();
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
        const seen = new Set();
        for (const entry of localFilesMap.values()) {
            if (entry && entry.localUri) seen.add(entry.localUri);
        }
        return seen.size;
    },

    /**
     * Synchronously count unique local vault items currently waiting for Google Drive backup.
     */
    getPendingBackupCount() {
        if (SecurityService.isDecoyMode()) return 0;
        const seen = new Set();
        let count = 0;
        for (const entry of localFilesMap.values()) {
            if (!entry || !entry.localUri || seen.has(entry.localUri)) continue;
            seen.add(entry.localUri);
            const status = resolveBackupStatus(entry);
            if (!entry.driveFileId && status !== 'backed_up') {
                count++;
            }
        }
        return count;
    },

    /**
     * Debounced persist for background thumbnail upgrades so fast scrolling stays 60fps.
     */
    _schedulePersistIndex() {
        if (persistDebounceTimer) {
            clearTimeout(persistDebounceTimer);
        }
        persistDebounceTimer = setTimeout(() => {
            persistDebounceTimer = null;
            this._persistIndex().catch(() => { });
        }, 1200);
    },

    /**
     * Atomic Read-Merge-Write persist to .vault_index.json via serialized queue + .tmp swap.
     * Preserves any concurrent native Kotlin VaultIngestEngine / VaultBackgroundWorker updates!
     */
    async _persistIndex() {
        indexWriteChain = indexWriteChain.then(async () => {
            try {
                const byUri = new Map();
                const bySha = new Map();

                // 1. Read disk entries first so we NEVER overwrite items written by Kotlin in background
                try {
                    const diskInfo = await FileSystemLegacy.getInfoAsync(INDEX_FILE);
                    if (diskInfo.exists) {
                        const rawDisk = await FileSystemLegacy.readAsStringAsync(INDEX_FILE);
                        if (rawDisk) {
                            const parsedDisk = JSON.parse(rawDisk);
                            if (Array.isArray(parsedDisk)) {
                                for (const raw of parsedDisk) {
                                    const dEntry = sanitizeVaultEntry(raw);
                                    if (!dEntry) continue;
                                    byUri.set(dEntry.localUri, dEntry);
                                    if (dEntry.sha256) bySha.set(dEntry.sha256, dEntry);
                                }
                            }
                        }
                    }
                } catch (diskReadErr) { }

                // 2. Overlay current in-memory localFilesMap (preserving disk driveFileId if RAM didn't have it yet)
                const memSeen = new Set();
                for (const rawMem of localFilesMap.values()) {
                    const mem = sanitizeVaultEntry(rawMem);
                    if (!mem || memSeen.has(mem.localUri)) continue;
                    memSeen.add(mem.localUri);

                    const existingDisk = byUri.get(mem.localUri) || (mem.sha256 ? bySha.get(mem.sha256) : null);
                    if (existingDisk) {
                        const memMutatedNewer = (mem._dupMutatedAt || 0) > (existingDisk._dupMutatedAt || 0);
                        const aliasSet = memMutatedNewer
                            ? new Set((Array.isArray(mem.aliasDriveIds) ? mem.aliasDriveIds : []).filter(Boolean).map(String))
                            : new Set([
                                ...(Array.isArray(existingDisk.aliasDriveIds) ? existingDisk.aliasDriveIds : []),
                                ...(Array.isArray(mem.aliasDriveIds) ? mem.aliasDriveIds : []),
                                existingDisk.driveFileId,
                                mem.driveFileId,
                            ].filter(Boolean).map(String));

                        const dupMap = new Map();
                        const addDupList = (arr) => {
                            if (!Array.isArray(arr)) return;
                            for (const r of arr) {
                                if (r && r.id) dupMap.set(String(r.id), r);
                            }
                        };
                        if (memMutatedNewer) {
                            addDupList(mem.duplicateCopies);
                        } else {
                            addDupList(existingDisk.duplicateCopies);
                            addDupList(mem.duplicateCopies);
                        }

                        const merged = {
                            ...existingDisk,
                            ...mem,
                            driveFileId: mem.driveFileId || existingDisk.driveFileId || null,
                            thumbDriveId: mem.thumbDriveId || existingDisk.thumbDriveId || null,
                            metaDriveId: mem.metaDriveId || existingDisk.metaDriveId || null,
                            localThumbUri: mem.localThumbUri || existingDisk.localThumbUri || null,
                            aliasDriveIds: Array.from(aliasSet),
                            duplicateCopies: Array.from(dupMap.values()),
                            _dupMutatedAt: Math.max(mem._dupMutatedAt || 0, existingDisk._dupMutatedAt || 0),
                        };
                        if (merged.driveFileId) {
                            merged.pendingBackup = false;
                            merged.backupStatus = 'backed_up';
                        }
                        byUri.set(merged.localUri, merged);
                        if (merged.sha256) bySha.set(merged.sha256, merged);
                        localFilesMap.set(String(merged.mediaId), merged);
                        if (merged.driveFileId) localFilesMap.set(String(merged.driveFileId), merged);
                    } else {
                        byUri.set(mem.localUri, mem);
                        if (mem.sha256) bySha.set(mem.sha256, mem);
                    }
                }

                // ONLY drop URIs that were EXPLICITLY deleted by the user in this session!
                // NEVER drop entries written to disk by Native Kotlin (VaultDriveDownloadEngine / VaultIngestEngine)!
                const finalList = Array.from(byUri.values()).filter((e) => e && e.localUri && !explicitlyDeletedUris.has(e.localUri));
                for (const entry of finalList) {
                    if (!localFilesMap.has(String(entry.mediaId))) {
                        localFilesMap.set(String(entry.mediaId), entry);
                    }
                    if (entry.driveFileId && !localFilesMap.has(String(entry.driveFileId))) {
                        localFilesMap.set(String(entry.driveFileId), entry);
                    }
                }

                const tmpIdx = `${INDEX_FILE}.tmp_${Date.now()}`;
                await FileSystemLegacy.writeAsStringAsync(tmpIdx, JSON.stringify(finalList));
                await FileSystemLegacy.moveAsync({ from: tmpIdx, to: INDEX_FILE });
                notifyListeners();
            } catch (err) {
                console.warn('[LocalVaultService] Persist index error:', err);
            }
        }).catch(() => { });
        return await indexWriteChain;
    },

    /**
     * Save/update the offline media catalog in RAM (instant, zero-failure) AND serialize atomic
     * file writes to .vault_catalog.json so concurrent callers can NEVER corrupt JSON!
     */
    async saveOfflineCatalog(items, stats = null) {
        if (!Array.isArray(items) || items.length === 0) return;
        try {
            await this.init();

            let changed = false;
            items.forEach((it) => {
                if (it && (it.drive_file_id || it.id)) {
                    const key = String(it.drive_file_id || it.id);
                    const prev = inMemoryCatalogMap.get(key) || {};
                    inMemoryCatalogMap.set(key, { ...prev, ...it });
                    changed = true;
                }
            });

            if (changed) {
                notifyListeners();
            }

            // Serialize disk writes atomically via temp file + moveAsync
            const snapshot = Array.from(inMemoryCatalogMap.values());
            catalogWriteChain = catalogWriteChain.then(async () => {
                try {
                    const tmpFile = `${CATALOG_FILE}.tmp`;
                    await FileSystemLegacy.writeAsStringAsync(tmpFile, JSON.stringify(snapshot));
                    await FileSystemLegacy.moveAsync({ from: tmpFile, to: CATALOG_FILE });
                } catch (writeErr) {
                    try {
                        await FileSystemLegacy.writeAsStringAsync(CATALOG_FILE, JSON.stringify(snapshot));
                    } catch (fallbackErr) {
                        console.warn('[LocalVaultService] Failed to persist offline catalog:', fallbackErr?.message || fallbackErr);
                    }
                }
            }).catch(() => { });

            await catalogWriteChain;

            if (stats) {
                await AsyncStorage.setItem(STATS_KEY, JSON.stringify(stats)).catch(() => { });
            }
        } catch (err) {
            console.warn('[LocalVaultService] Failed to save offline catalog:', err);
        }
    },

    /**
     * Retrieve offline media catalog from BOTH:
     * 1) Real local files stored in private vault_storage/ (100% offline), AND
     * 2) Cached Google Drive catalog items (with drive_file_id, NEVER legacy gallery.bsmrlab.com server placeholders!)
     */
    async getOfflineMediaCatalog({ albumId = null, filterTab = 'all', includeHidden = false, onlyHidden = false } = {}) {
        await this.init();

        const seenLocalUris = new Set();
        const seenDriveIds = new Set();
        const seenSha256 = new Set();
        let list = [];

        // 1. All real local files in vault_storage/ (0ms offline! Strict 3-key dedup: localUri + driveFileId + sha256)
        localFilesMap.forEach((rawEntry, idStr) => {
            const entry = sanitizeVaultEntry(rawEntry);
            if (!entry || !entry.localUri || seenLocalUris.has(entry.localUri)) return;
            if (entry.sha256 && seenSha256.has(entry.sha256)) return;
            if (entry.driveFileId && seenDriveIds.has(String(entry.driveFileId))) return;

            seenLocalUris.add(entry.localUri);
            if (entry.driveFileId) seenDriveIds.add(String(entry.driveFileId));
            if (Array.isArray(entry.aliasDriveIds)) {
                for (const aid of entry.aliasDriveIds) {
                    if (aid) seenDriveIds.add(String(aid));
                }
            }
            if (entry.sha256) seenSha256.add(entry.sha256);

            const itemData = entry.itemData || {};
            const isHidden = Boolean(entry.isHiddenVault || itemData.is_hidden_vault);
            if (onlyHidden && !isHidden) return;
            if (!onlyHidden && !includeHidden && isHidden) return;

            const hasExplicitImageExt = Boolean(
                entry.filename && entry.filename.match(/\.(jpg|jpeg|png|webp|gif|heic|heif|bmp)(\.enc)?$/i)
            );
            const hasExplicitVideoExt = Boolean(
                entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)(\.enc)?$/i)
            );
            const isVideo = hasExplicitImageExt
                ? false
                : Boolean(
                    hasExplicitVideoExt ||
                    (entry.mimeType && entry.mimeType.includes('video')) ||
                    itemData.type === 'video'
                );
            const safeThumb = (entry.localThumbUri && !entry.localThumbUri.endsWith('.enc'))
                ? entry.localThumbUri
                : (!isVideo && !entry.isEncrypted && !entry.localUri.endsWith('.enc') ? entry.localUri : null);
            const safePlayable = (!entry.isEncrypted && !entry.localUri.endsWith('.enc')) ? entry.localUri : null;
            const albumName = entry.albumName || cleanStr(itemData.album_name) || cleanStr(itemData.album?.name) || null;
            const resolvedAlbumId = albumName ? `local_${albumName.toLowerCase()}` : (itemData.album_id || null);

            const backupStatus = resolveBackupStatus(entry);
            const cleanRemoteThumb = upgradeDriveThumbnailUrl(itemData.thumbnail_url);

            // Immutable content-addressed ID (v_<sha256_24>) NEVER mutates when backup finishes!
            const stableItemId = (entry.mediaId && String(entry.mediaId).startsWith('v_'))
                ? String(entry.mediaId)
                : String(entry.driveFileId || entry.mediaId || idStr);

            list.push({
                id: stableItemId,
                local_media_id: String(entry.mediaId || idStr),
                drive_file_id: entry.driveFileId || cleanStr(itemData.drive_file_id) || null,
                thumb_drive_id: entry.thumbDriveId || cleanStr(itemData.thumb_drive_id) || null,
                meta_drive_id: entry.metaDriveId || cleanStr(itemData.meta_drive_id) || null,
                sha256: entry.sha256 || cleanStr(itemData.sha256) || null,
                title: cleanStr(itemData.title) || (entry.filename || `Media #${idStr}`).replace(/\.[^.]+$/, ''),
                original_filename: entry.filename || itemData.original_filename || `media_${idStr}`,
                type: isVideo ? 'video' : 'image',
                mime_type: entry.mimeType || itemData.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg'),
                size: entry.size || itemData.size || 0,
                thumbnail_url: safeThumb || cleanRemoteThumb,
                stream_url: safePlayable,
                download_url: safePlayable,
                is_favorite: Boolean(entry.isFavorite || itemData.is_favorite),
                is_hidden_vault: isHidden,
                created_at: cleanStr(itemData.created_at) || new Date(entry.capturedAt || entry.cachedAt || Date.now()).toISOString(),
                formatted_date: itemData.formatted_date || '',
                album_id: resolvedAlbumId,
                album_name: albumName,
                pending_backup: backupStatus !== 'backed_up',
                backup_status: backupStatus,
                backup_error: entry.backupLastError || null,
                is_local_only: !entry.driveFileId,
                is_locally_cached: true,
                is_encrypted: Boolean(entry.isEncrypted),
                localUri: entry.localUri,
                localThumbUri: safeThumb,
                _cachedAt: entry.capturedAt || entry.cachedAt || 0,
            });
        });

        // 2. Also include cached Google Drive catalog items from RAM (synced atomically with .vault_catalog.json!)
        // Strictly ignore old gallery.bsmrlab.com placeholder entries without drive_file_id & deduplicate by driveId + sha256!
        try {
            if (inMemoryCatalogMap.size === 0 && !catalogLoadedFromDisk) {
                const catInfo = await FileSystemLegacy.getInfoAsync(CATALOG_FILE);
                if (catInfo.exists) {
                    const rawCatalog = await FileSystemLegacy.readAsStringAsync(CATALOG_FILE);
                    const parsed = JSON.parse(rawCatalog);
                    if (Array.isArray(parsed)) {
                        for (const it of parsed) {
                            if (it && cleanStr(it.drive_file_id)) {
                                inMemoryCatalogMap.set(String(it.drive_file_id), it);
                            }
                        }
                    }
                }
                catalogLoadedFromDisk = true;
            }

            for (const it of inMemoryCatalogMap.values()) {
                const dId = cleanStr(it?.drive_file_id);
                if (!it || !dId) continue;
                if (seenDriveIds.has(dId)) continue;
                const remoteSha = cleanStr(it.sha256);
                if (remoteSha && seenSha256.has(remoteSha)) continue;
                // Self-healing deduplication for deterministic Drive names media_<sha256_24>.enc against local sha256!
                const detMatch = String(it.original_filename || '').match(/^media_([0-9a-f]{24})\.enc$/i);
                if (detMatch) {
                    const prefix = detMatch[1].toLowerCase();
                    let matchedLocal = false;
                    for (const s of seenSha256) {
                        if (s.toLowerCase().startsWith(prefix)) {
                            matchedLocal = true;
                            break;
                        }
                    }
                    if (matchedLocal) {
                        // Auto-heal local entry if its driveFileId wasn't linked yet!
                        const localEntry = localFilesMap.get(`v_${prefix}`);
                        if (localEntry && !cleanStr(localEntry.driveFileId)) {
                            localEntry.driveFileId = dId;
                            localEntry.pendingBackup = false;
                            localEntry.backupStatus = 'backed_up';
                            localFilesMap.set(dId, localEntry);
                            const row = list.find((r) => r.local_media_id === `v_${prefix}`);
                            if (row) {
                                row.drive_file_id = dId;
                                row.pending_backup = false;
                                row.backup_status = 'backed_up';
                                row.is_local_only = false;
                            }
                        }
                        seenDriveIds.add(dId);
                        continue;
                    }
                }

                seenDriveIds.add(dId);
                if (remoteSha) seenSha256.add(remoteSha);

                const isHidden = Boolean(it.is_hidden_vault);
                if (onlyHidden && !isHidden) continue;
                if (!onlyHidden && !includeHidden && isHidden) continue;

                const cleanThumb = upgradeDriveThumbnailUrl(it.thumbnail_url);
                list.push({
                    ...it,
                    id: dId,
                    drive_file_id: dId,
                    thumbnail_url: cleanThumb,
                    stream_url: null,
                    download_url: null,
                    backup_status: 'cloud_only',
                    pending_backup: false,
                    is_locally_cached: false,
                    is_hidden_vault: isHidden,
                });
            }
        } catch (e) { }

        // Apply album filter if requested
        if (albumId) {
            list = list.filter((it) => String(it.album_id) === String(albumId) || String(it.album_name || '').toLowerCase() === String(albumId).replace(/^local_/, '').toLowerCase());
        }

        // Apply tab filter (image, video, favorite)
        if (filterTab === 'image') {
            list = list.filter((it) => it.type === 'image');
        } else if (filterTab === 'video') {
            list = list.filter((it) => it.type === 'video');
        } else if (filterTab === 'favorite' || filterTab === 'favorites') {
            list = list.filter((it) => Boolean(it.is_favorite));
        }

        // Sort newest first by created_at / cachedAt
        list.sort((a, b) => {
            const tA = new Date(a.created_at || 0).getTime() || a._cachedAt || 0;
            const tB = new Date(b.created_at || 0).getTime() || b._cachedAt || 0;
            return tB - tA;
        });

        return list;
    },

    /**
     * Retrieve live local vault gallery stats (100% computed from local files & Drive catalog).
     */
    async getOfflineStats() {
        await this.init();
        const items = await this.getOfflineMediaCatalog();
        let images = 0;
        let videos = 0;
        let favorites = 0;
        let pendingBackup = 0;
        let backedUp = 0;
        let cloudOnly = 0;
        const albumSet = new Set();

        for (const it of items) {
            if (it.type === 'video') videos++;
            else images++;
            if (it.is_favorite) favorites++;
            if (it.album_name) albumSet.add(it.album_name.toLowerCase());
            if (it.backup_status === 'cloud_only') cloudOnly++;
            else if (it.pending_backup || it.backup_status === 'pending_backup' || it.backup_status === 'backing_up' || it.backup_status === 'backup_retry') pendingBackup++;
            else backedUp++;
        }

        return {
            total: items.length,
            images,
            videos,
            favorites,
            albums: albumSet.size,
            pendingBackup,
            backedUp,
            cloudOnly,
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
            let computedSha256 = extraMeta.sha256 || (extraMeta.itemData && extraMeta.itemData.sha256) || null;
            let originalPlainSize = sourceInfo.size || 0;

            if (extraMeta.alreadyEncrypted) {
                // File downloaded from Drive is already AES-256-GCM .enc
                const encTargetUri = `${VAULT_DIR}vault_${mediaId}_${Date.now()}.enc`;
                await FileSystemLegacy.copyAsync({ from: sourceUri, to: encTargetUri });
                finalTargetUri = encTargetUri;
                isEncrypted = true;
            } else if (CryptoService.isNativeCryptoAvailable() && !extraMeta.skipEncryption) {
                // STRICT FAIL-SAFE ENCRYPTION: Never silently fall back to plaintext!
                // Encrypt at-rest using 1MB streaming AES-256-GCM while computing SHA-256 in a single pass.
                const encTargetUri = `${VAULT_DIR}vault_${mediaId}_${Date.now()}.enc`;
                const encRes = await CryptoService.encryptFileWithHash(sourceUri, encTargetUri);
                finalTargetUri = encRes.uri || encTargetUri;
                computedSha256 = encRes.sha256 || computedSha256;
                if (encRes.plaintextSize > 0) originalPlainSize = encRes.plaintextSize;
                isEncrypted = true;

                // Deduplication guard: if an identical SHA-256 already exists in local vault, keep main gallery 100% single
                // and record the duplicate entry into duplicateCopies so user can review & delete in Utilitas -> Duplikat!
                if (computedSha256 && !extraMeta.allowDuplicate) {
                    const existingDup = this.findBySha256(computedSha256);
                    if (existingDup && existingDup.localUri && existingDup.localUri !== finalTargetUri) {
                        const existingInfo = await FileSystemLegacy.getInfoAsync(existingDup.localUri);
                        if (existingInfo.exists) {
                            try { await FileSystemLegacy.deleteAsync(finalTargetUri, { idempotent: true }); } catch (e) { }
                            const prevDups = Array.isArray(existingDup.duplicateCopies) ? existingDup.duplicateCopies : [];
                            existingDup.duplicateCopies = [
                                ...prevDups,
                                {
                                    id: `dup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                                    filename: originalFilename || safeName,
                                    albumName: extraMeta.albumName || null,
                                    size: originalPlainSize || existingDup.size || 0,
                                    detectedAt: new Date().toISOString(),
                                    source: 'upload',
                                },
                            ];
                            localFilesMap.set(String(existingDup.mediaId), existingDup);
                            await this._persistIndex();
                            console.log(`[LocalVaultService] Routed identical upload (${originalFilename}) to Duplicates utility -> existing ${existingDup.mediaId}`);
                            return existingDup.localUri;
                        }
                    }
                }
            } else {
                // Only allowed on platforms without native crypto module (e.g. Expo Go dev)
                await FileSystemLegacy.copyAsync({
                    from: sourceUri,
                    to: targetUri,
                });
            }

            // Copy or generate crisp 720px HD local thumbnail into private vault sandbox (.nomedia)
            // so grid scrolling is 0ms instant & 100% offline even when main file is encrypted .enc!
            let savedThumbUri = null;
            let savedThumbVersion = 0;
            const safeThumbKey = String(mediaId).replace(/[^a-zA-Z0-9._-]/g, '_');

            if (extraMeta.localThumbUri) {
                try {
                    const thumbInfo = await FileSystemLegacy.getInfoAsync(extraMeta.localThumbUri);
                    if (thumbInfo.exists) {
                        const thumbDest = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeThumbKey}.jpg`;
                        await FileSystemLegacy.copyAsync({ from: extraMeta.localThumbUri, to: thumbDest });
                        savedThumbUri = thumbDest;
                        savedThumbVersion = THUMB_VERSION;
                    }
                } catch (tErr) {
                    console.warn('[LocalVaultService] Thumbnail save warning:', tErr);
                }
            } else if (!isVideo && !extraMeta.alreadyEncrypted) {
                try {
                    savedThumbUri = await generateCrispThumbFile(sourceUri, mediaId);
                    if (savedThumbUri) savedThumbVersion = THUMB_VERSION;
                } catch (photoThumbErr) {
                    // Non-fatal: will be lazily generated on first render if needed
                }
            } else if (extraMeta.alreadyEncrypted && CryptoService.isNativeCryptoAvailable()) {
                // Downloaded .enc from Google Drive: decrypt to temp once to compute SHA-256 & build instant 720px HD local thumbnail!
                const tempDecUri = `${FileSystemLegacy.cacheDirectory}thumb_dec_${safeThumbKey}_${Date.now()}.${isVideo ? 'mp4' : 'jpg'}`;
                try {
                    await CryptoService.decryptFile(finalTargetUri, tempDecUri);
                    if (!computedSha256) {
                        computedSha256 = await CryptoService.computeFileSha256(tempDecUri);
                    }
                    // Deduplicate if an identical SHA-256 already exists locally on the phone!
                    if (computedSha256 && !extraMeta.allowDuplicate) {
                        const existingDup = this.findBySha256(computedSha256);
                        if (existingDup && existingDup.localUri && existingDup.localUri !== finalTargetUri) {
                            const existingInfo = await FileSystemLegacy.getInfoAsync(existingDup.localUri);
                            if (existingInfo.exists) {
                                try { await FileSystemLegacy.deleteAsync(finalTargetUri, { idempotent: true }); } catch (e) { }
                                if (extraMeta.driveFileId && !cleanStr(existingDup.driveFileId)) {
                                    existingDup.driveFileId = String(extraMeta.driveFileId);
                                    existingDup.pendingBackup = false;
                                    existingDup.backupStatus = 'backed_up';
                                    localFilesMap.set(String(extraMeta.driveFileId), existingDup);
                                    await this._persistIndex();
                                }
                                return existingDup.localUri;
                            }
                        }
                    }
                    const thumbDest = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeThumbKey}.jpg`;
                    if (isVideo) {
                        const VideoThumbnails = require('expo-video-thumbnails');
                        if (VideoThumbnails?.getThumbnailAsync) {
                            const vt = await VideoThumbnails.getThumbnailAsync(tempDecUri, { time: 500, quality: THUMB_JPEG_QUALITY });
                            if (vt?.uri) {
                                await FileSystemLegacy.copyAsync({ from: vt.uri, to: thumbDest });
                                try { await FileSystemLegacy.deleteAsync(vt.uri, { idempotent: true }); } catch (e) { }
                                savedThumbUri = thumbDest;
                                savedThumbVersion = THUMB_VERSION;
                            }
                        }
                    } else {
                        savedThumbUri = await generateCrispThumbFile(tempDecUri, mediaId);
                        if (savedThumbUri) savedThumbVersion = THUMB_VERSION;
                    }
                } catch (encThumbErr) {
                    // Non-fatal fallback
                } finally {
                    try { await FileSystemLegacy.deleteAsync(tempDecUri, { idempotent: true }); } catch (e) { }
                }
            }

            const driveId = extraMeta.driveFileId || null;
            const pendingBackup = extraMeta.pendingBackup !== undefined ? Boolean(extraMeta.pendingBackup) : !driveId;
            const backupStatus = driveId ? 'backed_up' : (pendingBackup ? 'pending_backup' : 'backed_up');
            const cleanTitle = (originalFilename || safeName).replace(/\.enc$/i, '').replace(/\.[^.]+$/, '');
            const resolvedMime = mimeType || (isVideo ? 'video/mp4' : 'image/jpeg');

            // Preserve original file capture/modification timestamp instead of overwriting with "now"
            const rawCapturedMs = extraMeta.capturedAt
                || (extraMeta.itemData && extraMeta.itemData.created_at ? new Date(extraMeta.itemData.created_at).getTime() : 0)
                || (sourceInfo.modificationTime ? Math.round(sourceInfo.modificationTime * 1000) : 0)
                || Date.now();
            const safeCapturedMs = Number.isFinite(rawCapturedMs) && rawCapturedMs > 0 ? rawCapturedMs : Date.now();
            const resolvedCreatedAt = (extraMeta.itemData && extraMeta.itemData.created_at) || new Date(safeCapturedMs).toISOString();

            const stableMediaId = (computedSha256 && computedSha256.length >= 24 && !extraMeta.alreadyEncrypted)
                ? `v_${computedSha256.slice(0, 24)}`
                : String(mediaId);

            const catalogItem = {
                id: stableMediaId,
                local_media_id: stableMediaId,
                drive_file_id: driveId,
                thumb_drive_id: extraMeta.thumbDriveId || (extraMeta.itemData && extraMeta.itemData.thumb_drive_id) || null,
                meta_drive_id: extraMeta.metaDriveId || (extraMeta.itemData && extraMeta.itemData.meta_drive_id) || null,
                sha256: computedSha256,
                title: (extraMeta.itemData && extraMeta.itemData.title) || cleanTitle,
                original_filename: originalFilename || safeName,
                type: isVideo ? 'video' : 'image',
                mime_type: resolvedMime,
                size: originalPlainSize,
                album_name: extraMeta.albumName || (extraMeta.itemData && extraMeta.itemData.album_name) || null,
                created_at: resolvedCreatedAt,
                is_favorite: Boolean(extraMeta.itemData && extraMeta.itemData.is_favorite),
                is_hidden_vault: Boolean(extraMeta.isHiddenVault || (extraMeta.itemData && extraMeta.itemData.is_hidden_vault)),
                pending_backup: pendingBackup,
                backup_status: backupStatus,
                is_local_only: !driveId,
                ...(extraMeta.itemData || {}),
            };

            const entry = {
                mediaId: stableMediaId,
                driveFileId: driveId,
                thumbDriveId: catalogItem.thumb_drive_id,
                metaDriveId: catalogItem.meta_drive_id,
                sha256: computedSha256,
                localUri: finalTargetUri,
                localThumbUri: savedThumbUri,
                thumbVersion: savedThumbVersion,
                filename: originalFilename || safeName,
                albumName: catalogItem.album_name,
                size: originalPlainSize,
                mimeType: resolvedMime,
                capturedAt: safeCapturedMs,
                cachedAt: Date.now(),
                isEncrypted: isEncrypted,
                isFavorite: Boolean(catalogItem.is_favorite),
                isHiddenVault: Boolean(catalogItem.is_hidden_vault),
                pendingBackup: pendingBackup,
                backupStatus: backupStatus,
                backupRetryCount: 0,
                backupNextRetryAt: 0,
                backupLastError: null,
                resumableUploadUri: null,
                resumableUploadName: null,
                resumableUploadCreatedAt: 0,
                itemData: catalogItem,
            };

            localFilesMap.set(stableMediaId, entry);
            if (String(mediaId) !== stableMediaId) {
                localFilesMap.set(String(mediaId), entry);
            }
            if (driveId) {
                localFilesMap.set(String(driveId), entry);
            }
            if (extraMeta.dbId) {
                localFilesMap.set(String(extraMeta.dbId), entry);
            }

            await this._persistIndex();
            // ONLY write to .vault_catalog.json if item has a Google Drive ID (prevents orphan local_xxx ghost duplicates!)
            if (driveId) {
                await this.saveOfflineCatalog([catalogItem]);
            }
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
     * Respects exponential backoff unless includeBackoff=true (e.g. manual user sync).
     */
    async getPendingBackupEntries(options = {}) {
        const { includeBackoff = false } = options;
        await this.init();
        const now = Date.now();
        const seen = new Set();
        const pending = [];
        const TEN_MIN_MS = 10 * 60 * 1000;
        for (const entry of localFilesMap.values()) {
            if (!entry || !entry.localUri || seen.has(entry.localUri)) continue;
            seen.add(entry.localUri);
            const status = resolveBackupStatus(entry);
            if (!cleanStr(entry.driveFileId) && status !== 'backed_up') {
                // Never double-upload an item actively uploading (< 10m), while auto-recovering stale crashed uploads (> 10m)!
                const activeUploadLock = status === 'backing_up' && entry.backingUpStartedAt && (now - entry.backingUpStartedAt) < TEN_MIN_MS;
                if (!includeBackoff && activeUploadLock) {
                    continue;
                }
                if (!includeBackoff && entry.backupNextRetryAt && entry.backupNextRetryAt > now) {
                    continue;
                }
                pending.push(entry);
            }
        }
        // Oldest queued first so backups finish in FIFO order
        pending.sort((a, b) => (a.cachedAt || 0) - (b.cachedAt || 0));
        return pending;
    },

    /**
     * Update backup state machine fields (status, retry backoff, resumable upload URI) for a local vault item.
     */
    async updateBackupState(localMediaId, patch = {}) {
        if (!localMediaId) return;
        await this.init();
        const key = String(localMediaId);
        const entry = localFilesMap.get(key) || this._resolveEntry(key);
        if (!entry) return;

        const updatedEntry = {
            ...entry,
            ...patch,
            ...(patch.backupStatus === 'backing_up' ? { backingUpStartedAt: Date.now() } : {}),
            ...(patch.backupStatus && patch.backupStatus !== 'backing_up' ? { backingUpStartedAt: 0 } : {}),
            itemData: {
                ...(entry.itemData || {}),
                ...(patch.backupStatus ? { backup_status: patch.backupStatus, pending_backup: patch.backupStatus !== 'backed_up' } : {}),
                ...(patch.backupLastError !== undefined ? { backup_error: patch.backupLastError } : {}),
            },
        };

        localFilesMap.set(String(entry.mediaId || key), updatedEntry);
        if (updatedEntry.driveFileId) {
            localFilesMap.set(String(updatedEntry.driveFileId), updatedEntry);
        }

        await this._persistIndex();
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
    async markBackedUp(localMediaId, driveFileId, thumbDriveId = null, metaDriveId = null) {
        if (!localMediaId || !driveFileId) return;
        await this.init();
        const key = String(localMediaId);
        const entry = localFilesMap.get(key) || this._resolveEntry(key);
        if (!entry) return;

        const stableId = (entry.mediaId && String(entry.mediaId).startsWith('v_'))
            ? String(entry.mediaId)
            : String(driveFileId);

        const updatedItemData = {
            ...(entry.itemData || {}),
            id: stableId,
            local_media_id: String(entry.mediaId || key),
            drive_file_id: String(driveFileId),
            thumb_drive_id: thumbDriveId || entry.thumbDriveId || (entry.itemData && entry.itemData.thumb_drive_id) || null,
            meta_drive_id: metaDriveId || entry.metaDriveId || (entry.itemData && entry.itemData.meta_drive_id) || null,
            pending_backup: false,
            backup_status: 'backed_up',
            backup_error: null,
            is_local_only: false,
        };

        const updatedEntry = {
            ...entry,
            driveFileId: String(driveFileId),
            thumbDriveId: updatedItemData.thumb_drive_id,
            metaDriveId: updatedItemData.meta_drive_id,
            pendingBackup: false,
            backupStatus: 'backed_up',
            backupRetryCount: 0,
            backupNextRetryAt: 0,
            backupLastError: null,
            resumableUploadUri: null,
            resumableUploadName: null,
            resumableUploadCreatedAt: 0,
            itemData: updatedItemData,
        };

        localFilesMap.set(String(entry.mediaId || key), updatedEntry);
        localFilesMap.set(String(driveFileId), updatedEntry);

        // Purge any legacy orphan local_xxx key from inMemoryCatalogMap
        if (entry.mediaId && String(entry.mediaId) !== String(driveFileId)) {
            inMemoryCatalogMap.delete(String(entry.mediaId));
        }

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

                            // Extract real video thumbnail locally if video is plaintext, or download/decrypt thumb_drive_id
                            if (isVideo && mediaItem.thumb_drive_id) {
                                try {
                                    const rawThumbTemp = `${FileSystemLegacy.cacheDirectory}dl_gd_th_raw_${idStr}`;
                                    await GoogleDriveDirectService.downloadFileDirectly(mediaItem.thumb_drive_id, rawThumbTemp);
                                    const thumbOutPath = `${FileSystemLegacy.cacheDirectory}dl_gd_th_${idStr}.jpg`;
                                    if (mediaItem.thumb_is_encrypted && CryptoService.isNativeCryptoAvailable()) {
                                        try {
                                            await CryptoService.decryptFile(rawThumbTemp, thumbOutPath);
                                            tempThumbPath = thumbOutPath;
                                        } catch (decThumbErr) {
                                            tempThumbPath = rawThumbTemp;
                                        }
                                        if (tempThumbPath !== rawThumbTemp) {
                                            FileSystemLegacy.deleteAsync(rawThumbTemp, { idempotent: true }).catch(() => { });
                                        }
                                    } else {
                                        tempThumbPath = rawThumbTemp;
                                    }
                                } catch (thErr) {
                                    tempThumbPath = null;
                                }
                            } else if (isVideo && !isEncRemote) {
                                try {
                                    const VideoThumbnails = require('expo-video-thumbnails');
                                    if (VideoThumbnails?.getThumbnailAsync) {
                                        const th = await VideoThumbnails.getThumbnailAsync(tempPath, { time: 500, quality: THUMB_JPEG_QUALITY });
                                        if (th?.uri) tempThumbPath = th.uri;
                                    }
                                } catch (vtErr) { }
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
                        try { await FileSystemLegacy.deleteAsync(tempPath, { idempotent: true }); } catch (e) { }
                        if (tempThumbPath) {
                            try { await FileSystemLegacy.deleteAsync(tempThumbPath, { idempotent: true }); } catch (e) { }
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
                        } catch (vtErr) { }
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
            try { await FileSystemLegacy.deleteAsync(tempSrvPath, { idempotent: true }); } catch (e) { }
            if (tempSrvThumb) {
                try { await FileSystemLegacy.deleteAsync(tempSrvThumb, { idempotent: true }); } catch (e) { }
            }
        }

        return false;
    },

    /**
     * Bounded-concurrency auto-cache for visible grid tiles so encrypted Google Drive items
     * automatically download & render their real thumbnails as you scroll (no need to tap one by one!).
     */
    queueVisibleAutoCache(mediaItem) {
        if (!mediaItem || !mediaItem.id || SecurityService.isDecoyMode()) return;
        const idStr = String(mediaItem.id);
        if (this.hasLocalMedia(mediaItem) || activeDownloads.has(idStr)) return;
        if (visibleDownloadQueue.some((it) => String(it.id) === idStr)) return;

        // Prioritize newest visible tiles (keep queue bounded to 60 most recent visible tiles)
        visibleDownloadQueue.unshift(mediaItem);
        if (visibleDownloadQueue.length > 60) {
            visibleDownloadQueue.pop();
        }

        const runNext = () => {
            while (activeVisibleWorkers < MAX_VISIBLE_WORKERS && visibleDownloadQueue.length > 0) {
                const nextItem = visibleDownloadQueue.shift();
                if (!nextItem) break;
                const nextId = String(nextItem.id);
                if (this.hasLocalMedia(nextItem) || activeDownloads.has(nextId)) continue;

                activeVisibleWorkers++;
                this.cacheMediaFromCloud(nextItem)
                    .catch(() => { })
                    .finally(() => {
                        activeVisibleWorkers--;
                        runNext();
                    });
            }
        };

        runNext();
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
     * =========================================================================
     * 100% OFFLINE-FIRST LOCAL CRUD & DIRECT GOOGLE DRIVE SYNC METHODS
     * (Replaces all broken gallery.bsmrlab.com API calls across the app!)
     * =========================================================================
     */

    async _removeIdsFromCatalogFile(idsToRemove) {
        if (!idsToRemove || idsToRemove.size === 0) return;
        try {
            for (const [k, it] of Array.from(inMemoryCatalogMap.entries())) {
                if (!it || idsToRemove.has(k) || idsToRemove.has(String(it.id || '')) || idsToRemove.has(String(it.drive_file_id || '')) || idsToRemove.has(String(it.local_media_id || ''))) {
                    inMemoryCatalogMap.delete(k);
                }
            }
            const snapshot = Array.from(inMemoryCatalogMap.values());
            catalogWriteChain = catalogWriteChain.then(async () => {
                const tmpFile = `${CATALOG_FILE}.tmp`;
                await FileSystemLegacy.writeAsStringAsync(tmpFile, JSON.stringify(snapshot));
                await FileSystemLegacy.moveAsync({ from: tmpFile, to: CATALOG_FILE });
            }).catch(() => { });
            await catalogWriteChain;
        } catch (e) { }
    },

    async _updateCatalogFileItem(idOrDriveId, patch, extraDriveId = null) {
        try {
            const targets = new Set([cleanStr(idOrDriveId), cleanStr(extraDriveId)].filter(Boolean));
            if (targets.size === 0) return;
            let changed = false;
            for (const [k, it] of inMemoryCatalogMap.entries()) {
                if (
                    it &&
                    (targets.has(k) ||
                        targets.has(String(it.id || '')) ||
                        targets.has(String(it.drive_file_id || '')) ||
                        targets.has(String(it.local_media_id || '')))
                ) {
                    inMemoryCatalogMap.set(k, { ...it, ...patch });
                    changed = true;
                }
            }
            if (changed) {
                const snapshot = Array.from(inMemoryCatalogMap.values());
                catalogWriteChain = catalogWriteChain.then(async () => {
                    const tmpFile = `${CATALOG_FILE}.tmp`;
                    await FileSystemLegacy.writeAsStringAsync(tmpFile, JSON.stringify(snapshot));
                    await FileSystemLegacy.moveAsync({ from: tmpFile, to: CATALOG_FILE });
                }).catch(() => { });
                await catalogWriteChain;
            }
        } catch (e) { }
    },

    /**
     * Delete a specific media file from local vault (and optionally permanently from Google Drive!).
     * Cleans up .enc, thumb_v2_*, legacy thumb_*, local index, and cached Drive catalog cleanly.
     */
    async deleteLocalMedia(mediaIdOrItem, options = {}) {
        const { deleteFromDrive = false } = options || {};
        if (!mediaIdOrItem) return false;
        await this.init();

        const entry = this._resolveEntry(mediaIdOrItem);
        const objItem = typeof mediaIdOrItem === 'object' ? mediaIdOrItem : null;
        const driveId = entry?.driveFileId || objItem?.drive_file_id || null;
        const aliasDriveIds = Array.isArray(entry?.aliasDriveIds) ? entry.aliasDriveIds.filter(Boolean).map(String) : [];
        const thumbDriveId = entry?.thumbDriveId || objItem?.thumb_drive_id || null;
        const metaDriveId = entry?.metaDriveId || objItem?.meta_drive_id || null;

        // 1. Delete from Google Drive directly if requested (including ALL aliasDriveIds so it NEVER comes back!)
        if (deleteFromDrive && (driveId || aliasDriveIds.length > 0)) {
            try {
                const { GoogleDriveDirectService } = require('./googleDriveDirectService');
                await GoogleDriveDirectService.deleteMediaFilesOnDrive({
                    driveFileId: driveId,
                    aliasDriveIds,
                    thumbDriveId,
                    metaDriveId,
                    originalFilename: entry?.filename || objItem?.original_filename || null,
                });
            } catch (gdErr) {
                console.warn('[LocalVaultService] Drive delete warning:', gdErr?.message || gdErr);
            }
        }

        // 2. Delete local vault files (.enc + all thumbnail versions)
        const idsToRemove = new Set();
        if (typeof mediaIdOrItem === 'string' || typeof mediaIdOrItem === 'number') {
            idsToRemove.add(String(mediaIdOrItem));
        } else if (objItem) {
            if (objItem.id) idsToRemove.add(String(objItem.id));
            if (objItem.local_media_id) idsToRemove.add(String(objItem.local_media_id));
            if (objItem.drive_file_id) idsToRemove.add(String(objItem.drive_file_id));
        }
        aliasDriveIds.forEach((aid) => idsToRemove.add(aid));

        if (entry) {
            if (entry.localUri) explicitlyDeletedUris.add(entry.localUri);
            if (entry.mediaId) idsToRemove.add(String(entry.mediaId));
            if (entry.driveFileId) idsToRemove.add(String(entry.driveFileId));
            try {
                if (entry.localUri) await FileSystemLegacy.deleteAsync(entry.localUri, { idempotent: true });
                if (entry.localThumbUri && entry.localThumbUri !== entry.localUri) {
                    await FileSystemLegacy.deleteAsync(entry.localThumbUri, { idempotent: true });
                }
                if (entry.mediaId) {
                    const safeKey = String(entry.mediaId).replace(/[^a-zA-Z0-9._-]/g, '_');
                    await FileSystemLegacy.deleteAsync(`${VAULT_DIR}thumb_v${THUMB_VERSION}_${safeKey}.jpg`, { idempotent: true });
                    await FileSystemLegacy.deleteAsync(`${VAULT_DIR}thumb_${entry.mediaId}.jpg`, { idempotent: true });
                }
            } catch (e) { }

            for (const [k, v] of Array.from(localFilesMap.entries())) {
                if (
                    v &&
                    (v.localUri === entry.localUri ||
                        (entry.sha256 && v.sha256 === entry.sha256) ||
                        idsToRemove.has(String(k)))
                ) {
                    localFilesMap.delete(k);
                }
            }
            await this._persistIndex();
        }

        // 3. Remove from cached Drive catalog only when deleting from Drive OR if it was local-only
        if (deleteFromDrive || !driveId) {
            await this._removeIdsFromCatalogFile(idsToRemove);
        }

        notifyListeners();
        return true;
    },

    /**
     * Toggle Favorite 100% locally (0ms offline) and sync .meta to Google Drive in background if online.
     */
    async toggleFavoriteLocal(mediaIdOrItem) {
        await this.init();
        const entry = this._resolveEntry(mediaIdOrItem);
        const objItem = typeof mediaIdOrItem === 'object' ? mediaIdOrItem : null;
        const targetId = entry?.mediaId || objItem?.id || String(mediaIdOrItem);

        const currentFav = Boolean(entry ? (entry.isFavorite || entry.itemData?.is_favorite) : objItem?.is_favorite);
        const nextFav = !currentFav;

        if (entry) {
            entry.isFavorite = nextFav;
            entry.itemData = { ...(entry.itemData || {}), is_favorite: nextFav };
            localFilesMap.set(String(entry.mediaId), entry);
            if (entry.driveFileId) localFilesMap.set(String(entry.driveFileId), entry);
            await this._persistIndex();
        }

        await this._updateCatalogFileItem(targetId, { is_favorite: nextFav }, entry?.driveFileId || objItem?.drive_file_id);
        if (entry?.driveFileId) {
            this._syncMetadataToDriveBackground(entry).catch(() => { });
        }
        notifyListeners();
        return { success: true, is_favorite: nextFav };
    },

    /**
     * Rename media title 100% locally (0ms offline) + background .meta update on Google Drive.
     */
    async renameMediaLocal(mediaIdOrItem, newTitle) {
        const trimmed = (newTitle || '').trim();
        if (!trimmed) return { success: false };
        await this.init();
        const entry = this._resolveEntry(mediaIdOrItem);
        const objItem = typeof mediaIdOrItem === 'object' ? mediaIdOrItem : null;
        const targetId = entry?.mediaId || objItem?.id || String(mediaIdOrItem);

        if (entry) {
            entry.itemData = { ...(entry.itemData || {}), title: trimmed };
            localFilesMap.set(String(entry.mediaId), entry);
            if (entry.driveFileId) localFilesMap.set(String(entry.driveFileId), entry);
            await this._persistIndex();
        }

        await this._updateCatalogFileItem(targetId, { title: trimmed }, entry?.driveFileId || objItem?.drive_file_id);
        if (entry?.driveFileId) {
            this._syncMetadataToDriveBackground(entry).catch(() => { });
        }
        notifyListeners();
        return { success: true, title: trimmed };
    },

    /**
     * Lock/unlock media items into the offline Hidden Sub-Vault ("Brankas Terkunci").
     */
    async setHiddenVaultLocal(mediaIds, isHidden = true) {
        if (!Array.isArray(mediaIds) || mediaIds.length === 0) return { success: false, count: 0 };
        await this.init();
        let count = 0;

        for (const id of mediaIds) {
            const entry = this._resolveEntry(id);
            if (entry) {
                entry.isHiddenVault = Boolean(isHidden);
                entry.itemData = { ...(entry.itemData || {}), is_hidden_vault: Boolean(isHidden) };
                localFilesMap.set(String(entry.mediaId), entry);
                if (entry.driveFileId) localFilesMap.set(String(entry.driveFileId), entry);
                count++;
                if (entry.driveFileId) {
                    this._syncMetadataToDriveBackground(entry).catch(() => { });
                }
            }
            await this._updateCatalogFileItem(id, { is_hidden_vault: Boolean(isHidden) }, entry?.driveFileId);
        }

        await this._persistIndex();
        notifyListeners();
        return {
            success: true,
            count,
            message: isHidden
                ? `${count} media berhasil disembunyikan ke Brankas Terkunci (Offline).`
                : `${count} media dikembalikan ke Galeri Utama.`,
        };
    },

    /**
     * Local persistent album registry (supports empty user-created albums 100% offline!).
     */
    async _readSavedAlbumNames() {
        try {
            const info = await FileSystemLegacy.getInfoAsync(ALBUMS_FILE);
            if (!info.exists) return [];
            const raw = await FileSystemLegacy.readAsStringAsync(ALBUMS_FILE);
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'string' && n.trim()) : [];
        } catch (e) {
            return [];
        }
    },

    async createLocalAlbum(albumName) {
        const clean = (albumName || '').trim();
        if (!clean) throw new Error('Nama album tidak boleh kosong');
        await this.init();
        const existing = await this._readSavedAlbumNames();
        if (!existing.some((n) => n.toLowerCase() === clean.toLowerCase())) {
            existing.push(clean);
            await FileSystemLegacy.writeAsStringAsync(ALBUMS_FILE, JSON.stringify(existing));
        }

        // Best-effort create matching subfolder on Google Drive when online
        try {
            const { GoogleDriveDirectService } = require('./googleDriveDirectService');
            const token = await GoogleDriveDirectService.getValidAccessToken();
            if (token) {
                const rootId = await GoogleDriveDirectService.ensureVaultFolder(token);
                if (rootId) {
                    await GoogleDriveDirectService.ensureSubfolder(rootId, clean, token);
                }
            }
        } catch (e) { }

        notifyListeners();
        return { success: true, album: { id: `local_${clean.toLowerCase()}`, name: clean, media_count: 0 } };
    },

    async getLocalAlbums() {
        await this.init();
        const items = await this.getOfflineMediaCatalog();
        const savedNames = await this._readSavedAlbumNames();
        const map = new Map();

        for (const name of savedNames) {
            const key = `local_${name.toLowerCase()}`;
            map.set(key, {
                id: key,
                name,
                media_count: 0,
                cover_url: null,
                cover_media_id: null,
            });
        }

        for (const item of items) {
            const name = (item.album_name || '').trim();
            if (!name) continue;
            const key = `local_${name.toLowerCase()}`;
            if (!map.has(key)) {
                map.set(key, {
                    id: key,
                    name,
                    media_count: 1,
                    cover_url: this.getLocalThumbUri(item) || item.thumbnail_url || null,
                    cover_media_id: item,
                });
            } else {
                const rec = map.get(key);
                rec.media_count += 1;
                if (!rec.cover_url) {
                    rec.cover_url = this.getLocalThumbUri(item) || item.thumbnail_url || null;
                    rec.cover_media_id = item;
                }
            }
        }

        return Array.from(map.values()).sort((a, b) => b.media_count - a.media_count || a.name.localeCompare(b.name));
    },

    /**
     * Move or Copy media items into an album 100% offline + move Drive folder in background.
     */
    async moveOrCopyToAlbumLocal(mediaIds, targetAlbumName, mode = 'move') {
        if (!Array.isArray(mediaIds) || mediaIds.length === 0) return { success: false, error: 'Tidak ada media dipilih' };
        await this.init();
        const cleanAlbum = targetAlbumName ? String(targetAlbumName).trim() : null;
        if (cleanAlbum) {
            await this.createLocalAlbum(cleanAlbum).catch(() => { });
        }
        const targetAlbumId = cleanAlbum ? `local_${cleanAlbum.toLowerCase()}` : null;
        let processed = 0;

        for (const id of mediaIds) {
            const entry = this._resolveEntry(id);
            if (mode === 'copy' && entry && entry.localUri) {
                // Duplicate encrypted local entry into target album
                const copyId = `local_copy_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
                const copyEncUri = `${VAULT_DIR}vault_${copyId}.enc`;
                try {
                    await FileSystemLegacy.copyAsync({ from: entry.localUri, to: copyEncUri });
                    let copyThumbUri = null;
                    if (entry.localThumbUri && entry.localThumbUri !== entry.localUri) {
                        copyThumbUri = `${VAULT_DIR}thumb_v${THUMB_VERSION}_${copyId}.jpg`;
                        await FileSystemLegacy.copyAsync({ from: entry.localThumbUri, to: copyThumbUri }).catch(() => { copyThumbUri = null; });
                    }
                    const copiedEntry = {
                        ...entry,
                        mediaId: copyId,
                        driveFileId: null,
                        thumbDriveId: null,
                        metaDriveId: null,
                        localUri: copyEncUri,
                        localThumbUri: copyThumbUri,
                        albumName: cleanAlbum,
                        pendingBackup: true,
                        backupStatus: 'pending_backup',
                        cachedAt: Date.now(),
                        itemData: {
                            ...(entry.itemData || {}),
                            id: copyId,
                            local_media_id: copyId,
                            drive_file_id: null,
                            album_id: targetAlbumId,
                            album_name: cleanAlbum,
                            pending_backup: true,
                            backup_status: 'pending_backup',
                        },
                    };
                    localFilesMap.set(copyId, copiedEntry);
                    processed++;
                } catch (cErr) { }
            } else {
                // Move item into target album locally + move on Drive
                if (entry) {
                    entry.albumName = cleanAlbum;
                    entry.itemData = {
                        ...(entry.itemData || {}),
                        album_id: targetAlbumId,
                        album_name: cleanAlbum,
                    };
                    localFilesMap.set(String(entry.mediaId), entry);
                    if (entry.driveFileId) {
                        localFilesMap.set(String(entry.driveFileId), entry);
                        this._moveDriveEntryToAlbumBackground(entry, cleanAlbum).catch(() => { });
                    }
                    processed++;
                }
                await this._updateCatalogFileItem(id, { album_id: targetAlbumId, album_name: cleanAlbum }, entry?.driveFileId);
            }
        }

        await this._persistIndex();
        notifyListeners();
        return {
            success: true,
            target_album_id: targetAlbumId,
            target_album_name: cleanAlbum || 'Tanpa Album',
            message: mode === 'copy'
                ? `${processed} media berhasil disalin ke album "${cleanAlbum || 'Tanpa Album'}".`
                : `${processed} media berhasil dipindahkan ke album "${cleanAlbum || 'Tanpa Album'}".`,
        };
    },

    async _moveDriveEntryToAlbumBackground(entry, targetAlbumName) {
        try {
            const { GoogleDriveDirectService } = require('./googleDriveDirectService');
            const token = await GoogleDriveDirectService.getValidAccessToken();
            if (!token || !entry.driveFileId) return;
            const rootId = await GoogleDriveDirectService.ensureVaultFolder(token);
            if (!rootId) return;
            const destFolderId = targetAlbumName
                ? await GoogleDriveDirectService.ensureSubfolder(rootId, targetAlbumName, token)
                : rootId;
            await GoogleDriveDirectService.moveFileToFolder(entry.driveFileId, destFolderId);
            if (entry.thumbDriveId) {
                await GoogleDriveDirectService.moveFileToFolder(entry.thumbDriveId, destFolderId).catch(() => { });
            }
            if (entry.metaDriveId) {
                await GoogleDriveDirectService.moveFileToFolder(entry.metaDriveId, destFolderId).catch(() => { });
            }
            await this._syncMetadataToDriveBackground(entry);
        } catch (e) { }
    },

    async _syncMetadataToDriveBackground(entry) {
        try {
            if (!entry || !entry.driveFileId || !entry.metaDriveId) return;
            const { GoogleDriveDirectService } = require('./googleDriveDirectService');
            const manifest = {
                media_file_id: entry.driveFileId,
                thumb_drive_id: entry.thumbDriveId || entry.itemData?.thumb_drive_id || null,
                original_filename: entry.filename,
                title: entry.itemData?.title || entry.filename,
                type: (entry.mimeType && entry.mimeType.includes('video')) ? 'video' : 'image',
                mime_type: entry.mimeType || 'image/jpeg',
                size: entry.size || 0,
                sha256: entry.sha256 || null,
                album_name: entry.albumName || null,
                created_at: entry.itemData?.created_at || new Date(entry.capturedAt || entry.cachedAt || Date.now()).toISOString(),
                is_favorite: Boolean(entry.isFavorite || entry.itemData?.is_favorite),
                is_hidden_vault: Boolean(entry.isHiddenVault || entry.itemData?.is_hidden_vault),
                is_encrypted: Boolean(entry.isEncrypted),
            };
            let payload = JSON.stringify(manifest);
            if (entry.isEncrypted && CryptoService.isNativeCryptoAvailable()) {
                try { payload = await CryptoService.encryptMetadata(manifest); } catch (e) { }
            }
            await GoogleDriveDirectService.updateSmallFile(entry.metaDriveId, payload);
        } catch (e) { }
    },

    /**
     * Instant 0ms offline search across local encrypted vault & cached Drive catalog.
     */
    async searchLocalCatalog(queryText) {
        const q = (queryText || '').trim().toLowerCase();
        if (!q || SecurityService.isDecoyMode()) return [];
        const all = await this.getOfflineMediaCatalog();
        return all.filter((it) => {
            const hay = [
                it.title,
                it.original_filename,
                it.album_name,
                it.type === 'video' ? 'video mp4' : 'foto photo image gambar',
                it.created_at,
                it.formatted_date,
            ].filter(Boolean).join(' ').toLowerCase();
            return hay.includes(q);
        });
    },

    /**
     * 100% Offline comprehensive duplicate detector across:
     * 1) Multiple Google Drive copies mapping to the exact same SHA-256 (aliasDriveIds),
     * 2) Identical photos newly inserted into Vault folder / uploaded (duplicateCopies),
     * 3) Separate local/Drive catalog entries sharing identical SHA-256 or exact size + normalized filename.
     * Main gallery ALWAYS stays 100% single (zero double); all duplicate copies appear cleanly here so user can delete any copy!
     */
    async findLocalDuplicates() {
        await this.init();

        const formatBytes = (b) => {
            if (!b || b <= 0) return '0 B';
            if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
            if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
            return `${(b / 1024).toFixed(1)} KB`;
        };
        const fmtDate = (isoOrMs) => {
            if (!isoOrMs) return '';
            const d = new Date(isoOrMs);
            if (Number.isNaN(d.getTime())) return String(isoOrMs).slice(0, 10);
            return d.toISOString().slice(0, 10);
        };

        const groups = [];
        const coveredDriveIds = new Set();
        const coveredLocalUris = new Set();
        let totalCopies = 0;
        let totalWasted = 0;

        // 1. Inspect every unique local vault entry for Drive alias duplicates & newly-inserted duplicateCopies
        const seenUris = new Set();
        for (const rawEntry of localFilesMap.values()) {
            const entry = sanitizeVaultEntry(rawEntry);
            if (!entry || !entry.localUri || seenUris.has(entry.localUri)) continue;
            seenUris.add(entry.localUri);

            const primaryDriveId = cleanStr(entry.driveFileId);
            const extraDriveIds = (Array.isArray(entry.aliasDriveIds) ? entry.aliasDriveIds : [])
                .map((x) => cleanStr(x))
                .filter((id) => id && id !== primaryDriveId);
            const dupRecords = (Array.isArray(entry.duplicateCopies) ? entry.duplicateCopies : [])
                .filter((r) => r && r.id);

            if (extraDriveIds.length === 0 && dupRecords.length === 0) continue;

            coveredLocalUris.add(entry.localUri);
            if (primaryDriveId) coveredDriveIds.add(primaryDriveId);
            extraDriveIds.forEach((id) => coveredDriveIds.add(id));

            const isVideo = Boolean(
                (entry.mimeType && entry.mimeType.includes('video')) ||
                (entry.filename && entry.filename.match(/\.(mp4|mov|m4v|3gp|webm|mkv|avi)(\.enc)?$/i))
            );
            const thumbUrl = (entry.localThumbUri && !entry.localThumbUri.endsWith('.enc'))
                ? entry.localThumbUri
                : (entry.itemData?.thumbnail_url || null);
            const displayFilename = (entry.filename || entry.itemData?.original_filename || entry.mediaId).replace(/\.enc$/i, '');
            const fileSize = Number(entry.size) || Number(entry.itemData?.size) || 0;

            const keeperItem = {
                id: String(entry.mediaId),
                parent_media_id: String(entry.mediaId),
                drive_file_id: primaryDriveId,
                title: entry.itemData?.title || displayFilename,
                original_filename: displayFilename,
                type: isVideo ? 'video' : 'image',
                size: fileSize,
                thumbnail_url: thumbUrl,
                album_name: entry.albumName || entry.itemData?.album_name || null,
                created_at: entry.itemData?.created_at || new Date(entry.capturedAt || entry.cachedAt || Date.now()).toISOString(),
                formatted_date: fmtDate(entry.itemData?.created_at || entry.capturedAt || entry.cachedAt),
                is_keeper: true,
                is_locally_cached: true,
                source_label: primaryDriveId ? 'Utama • HP & Drive' : 'Utama • Di HP',
            };

            const groupItems = [keeperItem];

            for (const aliasId of extraDriveIds) {
                const catMeta = inMemoryCatalogMap.get(aliasId) || {};
                groupItems.push({
                    id: `alias_${aliasId}`,
                    parent_media_id: String(entry.mediaId),
                    parent_item: keeperItem,
                    drive_file_id: aliasId,
                    alias_drive_id: aliasId,
                    is_drive_alias: true,
                    title: catMeta.title || displayFilename,
                    original_filename: (catMeta.original_filename || displayFilename).replace(/\.enc$/i, ''),
                    type: isVideo ? 'video' : 'image',
                    size: Number(catMeta.size) || fileSize,
                    thumbnail_url: thumbUrl || catMeta.thumbnail_url || null,
                    album_name: catMeta.album_name || entry.albumName || null,
                    created_at: catMeta.created_at || keeperItem.created_at,
                    formatted_date: fmtDate(catMeta.created_at || keeperItem.created_at),
                    is_keeper: false,
                    is_locally_cached: false,
                    source_label: 'Salinan di Google Drive',
                });
            }

            for (const rec of dupRecords) {
                groupItems.push({
                    id: String(rec.id),
                    parent_media_id: String(entry.mediaId),
                    parent_item: keeperItem,
                    dup_record_id: String(rec.id),
                    is_local_dup_record: true,
                    title: rec.filename || displayFilename,
                    original_filename: String(rec.filename || displayFilename).replace(/\.enc$/i, ''),
                    type: isVideo ? 'video' : 'image',
                    size: Number(rec.size) || fileSize,
                    thumbnail_url: thumbUrl,
                    album_name: rec.albumName || null,
                    created_at: rec.detectedAt || new Date().toISOString(),
                    formatted_date: fmtDate(rec.detectedAt),
                    is_keeper: false,
                    is_locally_cached: true,
                    source_label: rec.source === 'folder_vault' ? 'Salinan Baru (Folder Vault)' : 'Salinan Baru (Unggahan)',
                });
            }

            const extraCount = groupItems.length - 1;
            const wasted = extraDriveIds.length * fileSize;
            totalCopies += extraCount;
            totalWasted += wasted;

            groups.push({
                group_key: `entry_${entry.mediaId}`,
                filename: displayFilename,
                copy_count: groupItems.length,
                formatted_size: formatBytes(fileSize),
                keeper_id: keeperItem.id,
                items: groupItems,
                wasted_bytes: wasted,
                formatted_wasted: wasted > 0 ? formatBytes(wasted) : '0 B (Sudah Dicegah)',
            });
        }

        // 2. Also scan Drive catalog items not yet merged into local entries for identical size + normalized filename
        const bySig = new Map();
        const catalogAll = await this.getOfflineMediaCatalog({ includeHidden: false });
        for (const it of catalogAll) {
            if (it.drive_file_id && coveredDriveIds.has(String(it.drive_file_id))) continue;
            const normName = String(it.original_filename || it.title || '').replace(/\.enc$/i, '').toLowerCase().trim();
            const key = it.sha256
                ? `sha:${it.sha256}`
                : (it.size > 0 && normName ? `sig:${it.size}_${normName}` : null);
            if (!key) continue;
            if (!bySig.has(key)) bySig.set(key, []);
            bySig.get(key).push(it);
        }

        for (const [groupKey, groupItemsRaw] of bySig.entries()) {
            if (groupItemsRaw.length < 2) continue;
            groupItemsRaw.sort((a, b) => {
                const scoreA = (a.drive_file_id ? 2 : 0) + (a.is_locally_cached ? 1 : 0);
                const scoreB = (b.drive_file_id ? 2 : 0) + (b.is_locally_cached ? 1 : 0);
                return scoreB - scoreA;
            });
            const keeper = groupItemsRaw[0];
            const mappedItems = groupItemsRaw.map((it, idx) => ({
                ...it,
                is_keeper: idx === 0,
                formatted_date: it.formatted_date || fmtDate(it.created_at),
                source_label: idx === 0 ? 'Utama' : (it.is_locally_cached ? 'Salinan Lokal' : 'Salinan di Google Drive'),
            }));
            const extraCount = mappedItems.length - 1;
            const fileSize = Number(keeper.size) || 0;
            const wasted = mappedItems.slice(1).reduce((acc, it) => acc + (Number(it.size) || 0), 0);
            totalCopies += extraCount;
            totalWasted += wasted;

            groups.push({
                group_key: groupKey,
                filename: String(keeper.original_filename || keeper.title || 'Media').replace(/\.enc$/i, ''),
                copy_count: mappedItems.length,
                formatted_size: formatBytes(fileSize),
                keeper_id: keeper.id,
                items: mappedItems,
                wasted_bytes: wasted,
                formatted_wasted: formatBytes(wasted),
            });
        }

        return {
            success: true,
            duplicate_groups_count: groups.length,
            total_duplicate_copies: totalCopies,
            total_wasted_bytes: totalWasted,
            formatted_total_wasted: formatBytes(totalWasted),
            groups,
        };
    },

    /**
     * Safely delete ONE chosen copy from a duplicate group ("bisa dihapus salah satunya")
     * without ever accidentally destroying the remaining kept photo!
     */
    async deleteDuplicateCopy(copyItem, group = null) {
        if (!copyItem) return false;
        await this.init();

        // Case A: Newly-inserted duplicate record (already deduplicated on disk -> just remove the duplicate log record!)
        if (copyItem.is_local_dup_record && copyItem.parent_media_id) {
            const entry = this._resolveEntry(copyItem.parent_media_id);
            if (entry) {
                entry.duplicateCopies = (Array.isArray(entry.duplicateCopies) ? entry.duplicateCopies : [])
                    .filter((r) => String(r?.id) !== String(copyItem.dup_record_id || copyItem.id));
                entry._dupMutatedAt = Date.now();
                localFilesMap.set(String(entry.mediaId), entry);
                await this._persistIndex();
                notifyListeners();
            }
            return true;
        }

        // Case B: Extra Google Drive copy sharing the same SHA-256 (aliasDriveId) -> delete ONLY that Drive file!
        if (copyItem.is_drive_alias && copyItem.alias_drive_id && copyItem.parent_media_id) {
            const aliasId = String(copyItem.alias_drive_id);
            try {
                const { GoogleDriveDirectService } = require('./googleDriveDirectService');
                await GoogleDriveDirectService.deleteMediaFilesOnDrive({
                    driveFileId: aliasId,
                    originalFilename: copyItem.original_filename || null,
                });
            } catch (gdErr) {
                console.warn('[LocalVaultService] Delete alias Drive file warning:', gdErr?.message || gdErr);
            }

            const entry = this._resolveEntry(copyItem.parent_media_id);
            if (entry) {
                entry.aliasDriveIds = (Array.isArray(entry.aliasDriveIds) ? entry.aliasDriveIds : [])
                    .filter((id) => String(id) !== aliasId);
                entry._dupMutatedAt = Date.now();
                localFilesMap.set(String(entry.mediaId), entry);
                await this._persistIndex();
            }
            await this._removeIdsFromCatalogFile(new Set([aliasId]));
            notifyListeners();
            return true;
        }

        // Case C: User chose to delete the PRIMARY keeper card while another Drive alias copy exists ->
        // delete the old primary Drive ID and seamlessly promote the remaining Drive copy to primary (local .enc stays intact!)
        if (copyItem.is_keeper && copyItem.parent_media_id && group && Array.isArray(group.items)) {
            const remainingAlias = group.items.find((it) => it.is_drive_alias && it.alias_drive_id);
            const remainingLocalDup = group.items.find((it) => it.is_local_dup_record && it.dup_record_id);
            const entry = this._resolveEntry(copyItem.parent_media_id);
            if (entry && remainingAlias) {
                const oldPrimaryDriveId = cleanStr(entry.driveFileId);
                const newPrimaryDriveId = String(remainingAlias.alias_drive_id);
                if (oldPrimaryDriveId) {
                    try {
                        const { GoogleDriveDirectService } = require('./googleDriveDirectService');
                        await GoogleDriveDirectService.deleteMediaFilesOnDrive({
                            driveFileId: oldPrimaryDriveId,
                            originalFilename: entry.filename || null,
                        });
                    } catch (e) {}
                    await this._removeIdsFromCatalogFile(new Set([oldPrimaryDriveId]));
                }
                entry.driveFileId = newPrimaryDriveId;
                entry.aliasDriveIds = (Array.isArray(entry.aliasDriveIds) ? entry.aliasDriveIds : [])
                    .filter((id) => String(id) !== oldPrimaryDriveId && String(id) !== newPrimaryDriveId);
                entry._dupMutatedAt = Date.now();
                if (entry.itemData) {
                    entry.itemData.drive_file_id = newPrimaryDriveId;
                }
                localFilesMap.set(String(entry.mediaId), entry);
                localFilesMap.set(newPrimaryDriveId, entry);
                await this._persistIndex();
                notifyListeners();
                return true;
            }
            if (entry && remainingLocalDup) {
                // Swap title/metadata to the newly inserted copy & clear the duplicate record!
                entry.filename = remainingLocalDup.original_filename || entry.filename;
                if (entry.itemData) {
                    entry.itemData.title = remainingLocalDup.title || entry.itemData.title;
                    entry.itemData.original_filename = remainingLocalDup.original_filename || entry.itemData.original_filename;
                }
                entry.duplicateCopies = (Array.isArray(entry.duplicateCopies) ? entry.duplicateCopies : [])
                    .filter((r) => String(r?.id) !== String(remainingLocalDup.dup_record_id));
                entry._dupMutatedAt = Date.now();
                localFilesMap.set(String(entry.mediaId), entry);
                await this._persistIndex();
                notifyListeners();
                return true;
            }
        }

        // Case D: Separate standalone item -> delete normally from local + Google Drive
        return await this.deleteLocalMedia(copyItem, { deleteFromDrive: true });
    },

    // =========================================================================
    // SINGLETON BACKGROUND DUPLICATE MERGE ENGINE (Survives Lock Screen & Modal Unmount!)
    // =========================================================================
    _mergeRunning: false,
    _mergeCancelled: false,
    _mergeListeners: new Set(),
    _mergeGroupDoneListeners: new Set(),
    _mergeProgress: {
        active: false,
        current: 0,
        total: 0,
        percentage: 0,
        activeFilename: '',
        label: 'Menggabungkan Semua Duplikat...',
        canCancel: true,
        mergedGroups: 0,
        removedCount: 0,
        activeGroupKey: null,
    },

    isMergeDuplicatesRunning() {
        return this._mergeRunning;
    },

    getMergeProgress() {
        return { ...this._mergeProgress, active: this._mergeRunning };
    },

    subscribeMergeProgress(cb, onGroupMerged = null) {
        if (typeof cb === 'function') this._mergeListeners.add(cb);
        if (typeof onGroupMerged === 'function') this._mergeGroupDoneListeners.add(onGroupMerged);
        return () => {
            if (typeof cb === 'function') this._mergeListeners.delete(cb);
            if (typeof onGroupMerged === 'function') this._mergeGroupDoneListeners.delete(onGroupMerged);
        };
    },

    _notifyMergeProgress() {
        const snap = this.getMergeProgress();
        this._mergeListeners.forEach((cb) => {
            try { cb(snap); } catch (e) {}
        });
    },

    cancelMergeDuplicates() {
        this._mergeCancelled = true;
    },

    async startMergeAllDuplicates(groupsSnapshot = [], { onComplete } = {}) {
        if (this._mergeRunning) {
            this._notifyMergeProgress();
            return;
        }
        if (!Array.isArray(groupsSnapshot) || groupsSnapshot.length === 0) return;

        const { NativeSyncService } = require('./nativeSyncService');
        this._mergeRunning = true;
        this._mergeCancelled = false;

        const totalToDelete = groupsSnapshot.reduce(
            (acc, g) => acc + Math.max(0, (g.items?.length || 1) - 1),
            0
        );

        this._mergeProgress = {
            active: true,
            current: 0,
            total: totalToDelete,
            percentage: 1,
            activeFilename: 'Memulai penggabungan duplikat...',
            label: 'Menggabungkan Semua Duplikat...',
            canCancel: true,
            mergedGroups: 0,
            removedCount: 0,
            activeGroupKey: null,
        };
        this._notifyMergeProgress();

        // Hold Android ForegroundService + PARTIAL_WAKE_LOCK + WifiLock WITHOUT opening any OS dialog!
        let startedFg = false;
        try {
            if (NativeSyncService?.startForegroundSync) {
                await NativeSyncService.startForegroundSync(
                    'Lumina: Menggabungkan Duplikat',
                    `Membersihkan ${totalToDelete} salinan ganda...`,
                    totalToDelete
                );
                startedFg = true;
            }
        } catch (fgErr) {}

        let removed = 0;
        let mergedGroups = 0;
        let nextIdx = 0;
        let lastNotifMs = 0;

        const processWorker = async () => {
            while (!this._mergeCancelled) {
                const myIdx = nextIdx++;
                if (myIdx >= groupsSnapshot.length) break;
                const group = groupsSnapshot[myIdx];
                if (!group) continue;

                const duplicates = (group.items || []).filter((m) => m.id !== group.keeper_id);
                let groupFailed = false;
                for (const dup of duplicates) {
                    if (this._mergeCancelled) break;
                    try {
                        await this.deleteDuplicateCopy(dup, group);
                        removed++;
                    } catch (e) {
                        groupFailed = true;
                    }
                    const pct = Math.min(100, Math.round((removed / Math.max(1, totalToDelete)) * 100));
                    const activeName = dup.original_filename || dup.title || group.filename || 'Media';
                    this._mergeProgress = {
                        active: true,
                        current: removed,
                        total: totalToDelete,
                        percentage: pct,
                        activeFilename: activeName,
                        label: 'Menggabungkan Semua Duplikat...',
                        canCancel: true,
                        mergedGroups,
                        removedCount: removed,
                        activeGroupKey: group.group_key,
                    };
                    this._notifyMergeProgress();

                    const now = Date.now();
                    if (startedFg && NativeSyncService?.updateForegroundSync && (now - lastNotifMs >= 650 || removed >= totalToDelete)) {
                        lastNotifMs = now;
                        NativeSyncService.updateForegroundSync(
                            `Lumina: Gabung Duplikat (${pct}%)`,
                            `${removed} / ${totalToDelete} salinan • ${activeName}`,
                            removed,
                            totalToDelete
                        ).catch(() => {});
                    }
                }

                if (!this._mergeCancelled && !groupFailed) {
                    mergedGroups++;
                    this._mergeGroupDoneListeners.forEach((cb) => {
                        try { cb(group.group_key); } catch (e) {}
                    });
                }
            }
        };

        try {
            const workerCount = Math.min(3, Math.max(1, groupsSnapshot.length));
            await Promise.all(Array.from({ length: workerCount }, () => processWorker()));
        } finally {
            const wasCancelled = this._mergeCancelled;
            this._mergeRunning = false;
            this._mergeProgress = {
                ...this._mergeProgress,
                active: false,
                mergedGroups,
                removedCount: removed,
                activeGroupKey: null,
            };
            this._notifyMergeProgress();

            if (startedFg && NativeSyncService?.stopForegroundSync) {
                NativeSyncService.stopForegroundSync({
                    successCount: removed,
                    failCount: 0,
                }).catch(() => {});
            }

            if (typeof onComplete === 'function') {
                try {
                    onComplete({ removed, mergedGroups, cancelled: wasCancelled });
                } catch (e) {}
            }
        }
    },

    /**
     * Calculate total storage used by local vault in MB/GB
     */
    async getVaultStorageUsage() {
        await this.init();
        let totalBytes = 0;
        let count = 0;
        const seenUris = new Set();

        localFilesMap.forEach((entry) => {
            if (!entry || !entry.localUri || seenUris.has(entry.localUri)) return;
            seenUris.add(entry.localUri);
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
    _downloadListeners: new Set(),
    _activeDownloadCallbacks: new Set(),
    _nativeDownloadUnsub: null,
    _lastNativeDiskReloadCount: 0,
    _lastHandledNativeFinishAt: 0,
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

    subscribeDownloadProgress(cb) {
        if (typeof cb !== 'function') return () => {};
        this._downloadListeners.add(cb);
        return () => this._downloadListeners.delete(cb);
    },

    _notifyDownloadListeners() {
        const snap = this.getDownloadProgress();
        this._downloadListeners.forEach((cb) => {
            try { cb(snap); } catch (e) {}
        });
    },

    _ensureNativeDownloadBridge() {
        if (this._nativeDownloadUnsub) return;
        let NativeSyncService = null;
        try {
            NativeSyncService = require('./nativeSyncService').NativeSyncService;
        } catch (e) {}
        if (!NativeSyncService?.isNativeDriveDownloadAvailable || !NativeSyncService.isNativeDriveDownloadAvailable()) {
            return;
        }

        this._nativeDownloadUnsub = NativeSyncService.subscribeNativeDriveDownload({
            onProgress: (snap) => {
                if (!snap) return;
                this._isDownloadingAll = snap.isRunning !== false;
                this._downloadProgress = {
                    current: snap.current || 0,
                    total: snap.total || 0,
                    percentage: snap.percentage || 0,
                    activeFilename: snap.activeFilename || '',
                };
                const prog = this.getDownloadProgress();
                this._notifyDownloadListeners();
                this._activeDownloadCallbacks.forEach((cb) => {
                    try { cb.onProgress && cb.onProgress(prog); } catch (e) {}
                });

                const newlySaved = Number(snap.successCount) || 0;
                if (newlySaved - this._lastNativeDiskReloadCount >= 8) {
                    this._lastNativeDiskReloadCount = newlySaved;
                    this.reloadFromDisk().catch(() => {});
                }
            },
            onComplete: async (snap) => {
                this._isDownloadingAll = false;
                this._lastNativeDiskReloadCount = 0;
                if (snap?.finishedAt) {
                    this._lastHandledNativeFinishAt = Number(snap.finishedAt) || Date.now();
                }
                this._downloadProgress = {
                    current: snap?.current || 0,
                    total: snap?.total || 0,
                    percentage: snap?.cancelled ? (snap?.percentage || 0) : 100,
                    activeFilename: snap?.cancelled
                        ? 'Dibatalkan'
                        : (snap?.error ? String(snap.error) : 'Selesai'),
                };

                await this.reloadFromDisk().catch(() => {});
                try {
                    const { Image: ExpoImage } = require('expo-image');
                    if (ExpoImage?.clearMemoryCache) await ExpoImage.clearMemoryCache();
                } catch (e) {}

                this._notifyDownloadListeners();

                const callbacks = Array.from(this._activeDownloadCallbacks);
                this._activeDownloadCallbacks.clear();
                for (const cb of callbacks) {
                    try {
                        if (snap?.error && !snap?.cancelled) {
                            cb.onError && cb.onError(new Error(String(snap.error)));
                        } else {
                            cb.onComplete && cb.onComplete({
                                successCount: snap?.successCount || 0,
                                total: snap?.total || 0,
                                skippedCount: snap?.skippedCount || 0,
                                failedCount: snap?.failedCount || 0,
                                cancelled: Boolean(snap?.cancelled),
                            });
                        }
                    } catch (e) {}
                }
            },
        });
    },

    /**
     * Re-attach JS state & UI to a running (or recently completed/resumable) Native Kotlin background download!
     * Called on LibraryScreen mount, AppState === 'active', and LocalOfflineSyncModal open.
     */
    async syncNativeDownloadState() {
        this._ensureNativeDownloadBridge();
        let NativeSyncService = null;
        try {
            NativeSyncService = require('./nativeSyncService').NativeSyncService;
        } catch (e) {}
        if (!NativeSyncService?.isNativeDriveDownloadAvailable || !NativeSyncService.isNativeDriveDownloadAvailable()) {
            return this.getDownloadProgress();
        }

        try {
            const state = await NativeSyncService.getNativeDriveDownloadState();
            if (!state) return this.getDownloadProgress();

            if (state.isRunning) {
                this._isDownloadingAll = true;
                this._downloadProgress = {
                    current: state.current || 0,
                    total: state.total || 0,
                    percentage: state.percentage || 0,
                    activeFilename: state.activeFilename || 'Mengunduh di latar belakang...',
                };
                await this.reloadFromDisk().catch(() => {});
                this._notifyDownloadListeners();
            } else if (state.isDesired && !state.isRunning) {
                // Desired flag persisted in Keystore: automatically resume headless download!
                this._isDownloadingAll = true;
                this._downloadProgress = {
                    current: state.current || 0,
                    total: state.total || 0,
                    percentage: state.percentage || 0,
                    activeFilename: 'Melanjutkan unduhan latar belakang...',
                };
                this._notifyDownloadListeners();
                await NativeSyncService.startNativeDriveDownload().catch(() => {});
            } else {
                const finishedAt = Number(state.finishedAt) || 0;
                if (this._isDownloadingAll || (finishedAt > 0 && finishedAt > this._lastHandledNativeFinishAt)) {
                    this._lastHandledNativeFinishAt = finishedAt || Date.now();
                    this._isDownloadingAll = false;
                    this._downloadProgress = {
                        current: state.current || 0,
                        total: state.total || 0,
                        percentage: state.percentage || 100,
                        activeFilename: state.cancelled ? 'Dibatalkan' : 'Selesai',
                    };
                    await this.reloadFromDisk().catch(() => {});
                    this._notifyDownloadListeners();
                }
            }
        } catch (e) {}

        return this.getDownloadProgress();
    },

    cancelDownloadAll() {
        this._downloadCancelled = true;
        this._isDownloadingAll = false;
        this._downloadProgress = {
            ...this._downloadProgress,
            activeFilename: 'Dibatalkan',
        };
        try {
            const { NativeSyncService } = require('./nativeSyncService');
            if (NativeSyncService?.cancelNativeDriveDownload) {
                NativeSyncService.cancelNativeDriveDownload().catch(() => {});
            }
        } catch (e) {}
        this._notifyDownloadListeners();
    },

    /**
     * Download entire gallery, specific items, or album to private local vault for 100% offline instant access.
     * On Android: delegates 100% to headless Native Kotlin VaultDriveDownloadEngine inside SyncForegroundService
     * + WorkManager so leaving/exiting/swiping the app or locking the screen NEVER stops the download!
     */
    async downloadAllToLocal({ items = null, albumId = null, onProgress, onComplete, onError } = {}) {
        this._ensureNativeDownloadBridge();

        if (this._isDownloadingAll) {
            if (onProgress || onComplete || onError) {
                this._activeDownloadCallbacks.add({ onProgress, onComplete, onError });
                onProgress && onProgress(this.getDownloadProgress());
            }
            console.log('[LocalVaultService] Attached callbacks to running background download');
            return;
        }

        this._isDownloadingAll = true;
        this._downloadCancelled = false;

        let startedForeground = false;
        let handedOffToNative = false;
        let NativeSyncService = null;
        try {
            NativeSyncService = require('./nativeSyncService').NativeSyncService;
        } catch (e) { }

        try {
            await this.init();

            // 100% DECOUPLED DIRECT-TO-GOOGLE-DRIVE DOWNLOAD (Ensure fresh OAuth token & folder ID are flushed to Keystore!)
            const { GoogleDriveDirectService } = require('./googleDriveDirectService');
            let gToken = await GoogleDriveDirectService.getValidAccessToken();
            if (!gToken) {
                gToken = await GoogleDriveDirectService.syncCredentialsFromServer(true);
            }
            if (!gToken) {
                throw new Error('Akun Google Drive belum terhubung di HP. Silakan hubungkan Google Drive terlebih dahulu.');
            }
            await GoogleDriveDirectService.ensureVaultFolder(gToken).catch(() => {});

            // ANDROID NATIVE IMMORTAL ENGINE PATH (Survives app exit, Back button, swipe-close & screen-off!)
            if (NativeSyncService?.isNativeDriveDownloadAvailable && NativeSyncService.isNativeDriveDownloadAvailable()) {
                const albumName = albumId ? String(albumId).replace(/^local_/i, '') : null;
                const specificIds = Array.isArray(items) && items.length > 0
                    ? items.map((it) => it?.drive_file_id || it?.id).filter(Boolean).map(String)
                    : null;

                this._lastNativeDiskReloadCount = 0;
                this._downloadProgress = {
                    current: 0,
                    total: specificIds ? specificIds.length : 0,
                    percentage: 1,
                    activeFilename: 'Memulai layanan unduh latar belakang...',
                };
                if (onProgress || onComplete || onError) {
                    this._activeDownloadCallbacks.add({ onProgress, onComplete, onError });
                }
                this._notifyDownloadListeners();
                onProgress && onProgress(this.getDownloadProgress());

                const launched = await NativeSyncService.startNativeDriveDownload({
                    albumName,
                    specificIds,
                });
                if (launched) {
                    // Handed off 100% to native Kotlin ForegroundService + WorkManager!
                    // Do NOT run JS loop or stopForegroundSync in finally.
                    handedOffToNative = true;
                    return;
                }
                this._activeDownloadCallbacks.clear();
            }

            // Fallback JS engine (non-Android platforms only)
            if (NativeSyncService?.startForegroundSync) {
                try {
                    await NativeSyncService.startForegroundSync(
                        'Lumina: Unduh Cache Offline',
                        'Menyiapkan unduhan dari Google Drive...',
                        0
                    );
                    startedForeground = true;
                } catch (fgErr) { }
            }

            // Resolve target items: either caller-selected items (multi-select "Cache App"),
            // or full gallery / specific album from offline catalog + direct Google Drive refresh.
            let targetItems = Array.isArray(items) && items.length > 0 ? items : null;
            if (!targetItems) {
                this._downloadProgress = {
                    current: 0,
                    total: 1,
                    percentage: 2,
                    activeFilename: 'Memeriksa daftar berkas di HP & Google Drive...',
                };
                onProgress && onProgress(this._downloadProgress);

                targetItems = await this.getOfflineMediaCatalog({ albumId });
                if (!targetItems || targetItems.length === 0) {
                    const freshCatalog = await GoogleDriveDirectService.listMediaCatalogFromDrive();
                    if (freshCatalog && freshCatalog.length > 0) {
                        await this.saveOfflineCatalog(freshCatalog);
                        targetItems = await this.getOfflineMediaCatalog({ albumId });
                        if (!targetItems || targetItems.length === 0) {
                            targetItems = freshCatalog;
                        }
                    }
                }
            }

            if (!targetItems || targetItems.length === 0) {
                this._isDownloadingAll = false;
                onComplete && onComplete({ successCount: 0, total: 0, skippedCount: 0, failedCount: 0, cancelled: false });
                return;
            }

            const total = targetItems.length;
            let completed = 0;
            let skipped = 0;
            let failed = 0;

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
                percentage: Math.round((completed / Math.max(1, total)) * 100),
                activeFilename: pending.length > 0
                    ? `Mengunduh ${pending.length} berkas tersisa dari Google Drive...`
                    : 'Semua berkas sudah tersimpan di HP',
            };
            onProgress && onProgress(this._downloadProgress);

            if (pending.length === 0) {
                this._isDownloadingAll = false;
                onComplete && onComplete({
                    successCount: 0,
                    total,
                    skippedCount: skipped,
                    failedCount: 0,
                    cancelled: false,
                });
                return;
            }

            const CONCURRENCY = 3;
            let index = 0;
            let downloadedSincePersist = 0;
            let lastNotifUpdateAt = 0;
            if (startedForeground && NativeSyncService?.updateForegroundSync) {
                NativeSyncService.updateForegroundSync(
                    'Lumina: Unduh Cache Offline',
                    `${completed}/${total} berkas • Mengunduh ${pending.length} tersisa...`,
                    completed,
                    total
                );
            }
            const downloadWorker = async () => {
                while (!this._downloadCancelled && index < pending.length) {
                    const it = pending[index++];
                    if (!it) break;
                    const filename = it.original_filename || it.title || `media_${it.id}`;
                    try {
                        const ok = await this._downloadItemToLocalVault(it);
                        if (!ok) {
                            failed++;
                        } else {
                            downloadedSincePersist++;
                            if (downloadedSincePersist >= 20) {
                                downloadedSincePersist = 0;
                                this._persistIndex().catch(() => { });
                            }
                        }
                    } catch (itemErr) {
                        failed++;
                    } finally {
                        completed++;
                        const pct = Math.round((completed / Math.max(1, total)) * 100);
                        this._downloadProgress = {
                            current: completed,
                            total,
                            percentage: pct,
                            activeFilename: filename,
                        };
                        onProgress && onProgress(this._downloadProgress);

                        const now = Date.now();
                        if (startedForeground && NativeSyncService?.updateForegroundSync && (now - lastNotifUpdateAt >= 650 || completed >= total)) {
                            lastNotifUpdateAt = now;
                            NativeSyncService.updateForegroundSync(
                                `Lumina: Unduh Offline (${pct}%)`,
                                `${completed} / ${total} berkas • ${filename}`,
                                completed,
                                total
                            );
                        }
                    }
                }
            };

            await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pending.length) }, () => downloadWorker()));
            await this._persistIndex();

            const successCount = Math.max(0, completed - skipped - failed);

            // Clear stale expo-image cache so newly downloaded real local thumbnails render immediately
            try {
                const { Image: ExpoImage } = require('expo-image');
                if (ExpoImage?.clearMemoryCache) await ExpoImage.clearMemoryCache();
                if (successCount > 0 && ExpoImage?.clearDiskCache) await ExpoImage.clearDiskCache();
            } catch (cacheErr) { }

            this._isDownloadingAll = false;
            this._downloadProgress = {
                current: completed,
                total,
                percentage: this._downloadCancelled ? Math.round((completed / Math.max(1, total)) * 100) : 100,
                activeFilename: this._downloadCancelled ? 'Dibatalkan' : 'Selesai',
            };
            onProgress && onProgress(this._downloadProgress);
            onComplete && onComplete({
                successCount,
                total,
                skippedCount: skipped,
                failedCount: failed,
                cancelled: this._downloadCancelled,
            });
            return;
        } catch (err) {
            this._isDownloadingAll = false;
            this._activeDownloadCallbacks.clear();
            this._notifyDownloadListeners();
            console.error('[LocalVaultService] Download all error:', err);
            onError && onError(err);
        } finally {
            if (!handedOffToNative) {
                this._isDownloadingAll = false;
                if (startedForeground && NativeSyncService?.stopForegroundSync) {
                    try {
                        await NativeSyncService.stopForegroundSync();
                    } catch (stopErr) { }
                }
            }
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
            try { cb(status); } catch (e) { }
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
                        } catch (tErr) { }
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
