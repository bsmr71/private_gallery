import { Platform } from 'react-native';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as MediaLibrary from 'expo-media-library/legacy';
import { LocalVaultService } from './localVaultService';
import { NativeSyncService } from './nativeSyncService';
import { SecurityService } from './securityService';
import { MediaUrlHelper } from './mediaUrl';

export const DeviceGalleryService = {
    /**
     * Request MediaLibrary permissions for saving to public gallery.
     */
    async requestGalleryPermission() {
        try {
            const { status } = await MediaLibrary.requestPermissionsAsync();
            return status === 'granted';
        } catch (e) {
            console.warn('[DeviceGalleryService] Permission request error:', e);
            return false;
        }
    },

    /**
     * Download and save a single media file to the user's phone storage / public gallery.
     * Uses expo-media-library/legacy to insert directly into Android MediaStore / iOS Camera Roll (Album: Private Gallery).
     * Falls back to native Share Sheet if permission is denied.
     * @param {Object} mediaItem - The media item object
     * @returns {Promise<{ success: boolean, method: 'mediaLibrary'|'share'|'failed', message?: string }>}
     */
    async saveToDeviceGallery(mediaItem) {
        if (!mediaItem || !mediaItem.id) {
            return { success: false, method: 'failed', message: 'Berkas tidak valid' };
        }

        const isVideo = Boolean(
            mediaItem.type === 'video' ||
            (mediaItem.mime_type && mediaItem.mime_type.includes('video')) ||
            (mediaItem.original_filename && mediaItem.original_filename.match(/\.(mp4|mov|m4v)$/i))
        );
        const ext = isVideo ? 'mp4' : 'jpg';
        const cleanRawName = String(mediaItem.original_filename || mediaItem.title || `media_${mediaItem.id}`)
            .replace(/\.enc$/i, '');
        const filename = cleanRawName.includes('.') ? cleanRawName : `${cleanRawName}.${ext}`;
        const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');

        try {
            await LocalVaultService.init();

            // 1. On Android: use 100% Native MediaStore Exporter (works on Android 7 - 16 / targetSdk 36!)
            // Directly decrypts local .enc if needed, detects true magic bytes, and commits IS_PENDING 1 -> 0 into Pictures/Lumina or Movies/Lumina!
            if (Platform.OS === 'android' && NativeSyncService.isNativeGalleryExportAvailable()) {
                let nativeSourcePath = LocalVaultService.getLocalUri(mediaItem);
                if (!nativeSourcePath && mediaItem.drive_file_id) {
                    await LocalVaultService.cacheMediaFromCloud(mediaItem);
                    nativeSourcePath = LocalVaultService.getLocalUri(mediaItem);
                }
                if (!nativeSourcePath) {
                    nativeSourcePath = await LocalVaultService.getPlayableLocalUri(mediaItem);
                }
                if (nativeSourcePath) {
                    const nativeRes = await NativeSyncService.saveFileToDeviceGallery(
                        nativeSourcePath,
                        safeName,
                        mediaItem.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg')
                    );
                    if (nativeRes && nativeRes.success && Number(nativeRes.bytesWritten) > 0) {
                        return {
                            success: true,
                            method: 'mediaLibrary',
                            uri: nativeRes.uri,
                            filename: nativeRes.filename,
                            message: `Berkas berhasil disimpan ke Galeri HP (Album: Lumina / ${nativeRes.filename})`,
                        };
                    }
                }
            }

            // 2. Fallback / iOS path: Decrypt local encrypted .enc file via getPlayableLocalUri
            let sourceFileUri = await LocalVaultService.getPlayableLocalUri(mediaItem);
            let createdTempExport = false;

            if (!sourceFileUri && mediaItem.drive_file_id) {
                await LocalVaultService.cacheMediaFromCloud(mediaItem);
                sourceFileUri = await LocalVaultService.getPlayableLocalUri(mediaItem);
            }

            if (!sourceFileUri) {
                const rawUrl = mediaItem.download_url || mediaItem.stream_url;
                if (!rawUrl) {
                    throw new Error('Berkas belum tersedia secara lokal. Hubungkan ke Google Drive terlebih dahulu.');
                }
                const token = MediaUrlHelper.getToken();
                const resolvedUrl = MediaUrlHelper.resolve(rawUrl);

                const tempTargetUri = `${FileSystemLegacy.cacheDirectory}export_${Date.now()}_${safeName}`;
                const res = await FileSystemLegacy.downloadAsync(resolvedUrl, tempTargetUri, {
                    headers: token ? { Authorization: `Bearer ${token}` } : {},
                });

                if (res.status !== 200) {
                    throw new Error(`Unduhan gagal dengan status ${res.status}`);
                }
                sourceFileUri = res.uri;
                createdTempExport = true;
            }

            // 3. Save to MediaLibrary (iOS / fallback)
            try {
                SecurityService.suppressNextAutoLock?.(15000);
                const hasPermission = await this.requestGalleryPermission();
                if (hasPermission) {
                    const formattedUri = sourceFileUri.startsWith('file:///')
                        ? sourceFileUri
                        : (sourceFileUri.startsWith('file://') ? sourceFileUri.replace('file://', 'file:///') : `file:///${sourceFileUri.replace(/^\/+/, '')}`);

                    await MediaLibrary.saveToLibraryAsync(formattedUri);

                    if (createdTempExport) {
                        FileSystemLegacy.deleteAsync(sourceFileUri, { idempotent: true }).catch(() => {});
                    }

                    return {
                        success: true,
                        method: 'mediaLibrary',
                        message: 'Berkas berhasil disimpan ke Galeri HP Anda.',
                    };
                }
            } catch (mediaLibErr) {
                console.warn('[DeviceGalleryService] MediaLibrary save error, falling back to Share:', mediaLibErr);
            }

            // 4. Fallback to Android native Share Sheet if permission is not granted or MediaLibrary fails
            const isSharingAvailable = await Sharing.isAvailableAsync();
            if (isSharingAvailable) {
                await Sharing.shareAsync(sourceFileUri, {
                    mimeType: mediaItem.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg'),
                    dialogTitle: `Simpan ${filename} ke Galeri HP`,
                    UTI: isVideo ? 'public.movie' : 'public.image',
                });

                return {
                    success: true,
                    method: 'share',
                    message: 'Lembar simpan ke Galeri HP berhasil dibuka',
                };
            }

            return {
                success: false,
                method: 'failed',
                message: 'Izin akses galeri ditolak dan fitur penyimpanan tidak didukung.',
            };
        } catch (err) {
            console.error('[DeviceGalleryService] saveToDeviceGallery error:', err);
            return {
                success: false,
                method: 'failed',
                message: err?.message || 'Gagal menyimpan ke galeri HP',
            };
        }
    },

    /**
     * Download and save multiple media files to device storage via native sharing.
     */
    async saveMultipleToDeviceGallery(items, { onProgress, onComplete, onError } = {}) {
        if (!items || items.length === 0) {
            onComplete && onComplete({ successCount: 0, total: 0 });
            return;
        }

        const total = items.length;
        let successCount = 0;
        let failedCount = 0;

        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            onProgress && onProgress({
                current: i + 1,
                total,
                percentage: Math.round(((i + 1) / total) * 100),
                activeFilename: it.original_filename || it.title || `Berkas ${i + 1}`,
            });

            try {
                const res = await this.saveToDeviceGallery(it);
                if (res.success) {
                    successCount++;
                } else {
                    failedCount++;
                }
            } catch (e) {
                failedCount++;
            }
        }

        onComplete && onComplete({
            successCount,
            failedCount,
            total,
        });
    },
};
