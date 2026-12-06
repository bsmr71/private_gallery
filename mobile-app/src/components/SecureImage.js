import React, { useState, useEffect } from 'react';
import { View, StyleSheet, ActivityIndicator } from 'react-native';
import { Image } from 'expo-image';
import { MediaUrlHelper } from '../services/mediaUrl';
import { StorageService } from '../services/storage';
import { LocalVaultService } from '../services/localVaultService';

export default function SecureImage({
    source,
    style,
    resizeMode = 'cover',
    mediaId = null,
    showLoader = false,
    preferFullResolution = false,
    placeholderSource = null,
    fallbackSource = null,
    ...props
}) {
    const rawUri = typeof source === 'string' ? source : source?.uri;
    const [token, setToken] = useState(MediaUrlHelper.getToken());
    const [loading, setLoading] = useState(true);
    const [useCloudFallback, setUseCloudFallback] = useState(false);
    const [useThumbnailFallback, setUseThumbnailFallback] = useState(false);
    const [decryptedLocalUri, setDecryptedLocalUri] = useState(null);
    const [vaultTick, setVaultTick] = useState(0);

    const mediaKey = mediaId
        ? (typeof mediaId === 'object'
            ? String(mediaId.id || mediaId.drive_file_id || mediaId.local_media_id || '')
            : String(mediaId))
        : '';

    // Check synchronous local file in private vault for 0ms instant loading
    const localThumbSyncUri = (mediaId && !useCloudFallback)
        ? LocalVaultService.getLocalThumbUri(mediaId)
        : null;
    const localFullSyncUri = (mediaId && !useCloudFallback)
        ? LocalVaultService.getLocalUri(mediaId)
        : null;

    let syncLocalUri = null;
    if (mediaId && !useCloudFallback) {
        if (preferFullResolution) {
            // ZERO-BLUR RULE: In full-screen viewer, NEVER settle for a grid thumbnail as syncLocalUri.
            // If the original file is encrypted (.enc), localFullSyncUri is null so hasEncryptedLocalVault
            // triggers full-resolution decryption while localThumbSyncUri acts as an instant 0ms placeholder.
            syncLocalUri = localFullSyncUri;
        } else {
            syncLocalUri = localThumbSyncUri || localFullSyncUri;
        }
    } else if (rawUri && rawUri.startsWith('file://') && !rawUri.endsWith('.enc') && !useCloudFallback) {
        syncLocalUri = rawUri;
    }

    const hasEncryptedLocalVault = Boolean(
        mediaId && !syncLocalUri && !useCloudFallback && LocalVaultService.hasLocalMedia(mediaId)
    );

    const needsThumbUpgrade = Boolean(
        !preferFullResolution && mediaId && !useCloudFallback && LocalVaultService.needsThumbUpgrade(mediaId)
    );

    // Auto-download encrypted Google Drive tiles & watch for local vault arrival (grid + full-screen)
    useEffect(() => {
        if (syncLocalUri || decryptedLocalUri || hasEncryptedLocalVault) return;
        const isDriveItem = Boolean(mediaId && typeof mediaId === 'object' && mediaId.drive_file_id);
        if (!isDriveItem) return;

        if (!rawUri || preferFullResolution) {
            LocalVaultService.queueVisibleAutoCache(mediaId);
        }

        const unsub = LocalVaultService.subscribe(() => {
            if (LocalVaultService.hasLocalMedia(mediaId)) {
                setVaultTick((t) => t + 1);
            }
        });
        return () => unsub && unsub();
    }, [mediaKey, syncLocalUri, decryptedLocalUri, hasEncryptedLocalVault, rawUri, preferFullResolution, vaultTick]);

    // Auto-upgrade legacy 360px thumbnails to crisp 720px HD in background without flicker
    useEffect(() => {
        if (!needsThumbUpgrade) return;

        const currentThumb = localThumbSyncUri;
        LocalVaultService.queueThumbUpgrade(mediaId);
        const unsub = LocalVaultService.subscribe(() => {
            const latestThumb = LocalVaultService.getLocalThumbUri(mediaId);
            if (latestThumb && latestThumb !== currentThumb) {
                setVaultTick((t) => t + 1);
            }
        });
        return () => unsub && unsub();
    }, [needsThumbUpgrade, mediaKey, localThumbSyncUri]);

    // Reset fallback state only when the actual media identity or raw URI changes
    useEffect(() => {
        setUseCloudFallback(false);
        setUseThumbnailFallback(false);
        setDecryptedLocalUri(null);
        setLoading(!syncLocalUri);
    }, [mediaKey, rawUri, preferFullResolution]);

    // If item exists in Local Vault as encrypted .enc:
    // - preferFullResolution=true  -> decrypt 100% lossless full-resolution original from local .enc
    // - preferFullResolution=false -> generate crisp 720px HD thumbnail from local .enc (0 network!)
    useEffect(() => {
        let isMounted = true;
        if (!hasEncryptedLocalVault) return;

        const resolveEncryptedLocal = async () => {
            try {
                const uri = preferFullResolution
                    ? await LocalVaultService.getPlayableLocalUri(mediaId)
                    : await LocalVaultService.getOrCreateLocalThumbUri(mediaId);
                if (isMounted && uri) {
                    setDecryptedLocalUri(uri);
                    setLoading(false);
                } else if (isMounted) {
                    setUseCloudFallback(true);
                }
            } catch (e) {
                if (isMounted) setUseCloudFallback(true);
            }
        };

        resolveEncryptedLocal();
        return () => { isMounted = false; };
    }, [hasEncryptedLocalVault, mediaKey, preferFullResolution, vaultTick]);

    useEffect(() => {
        if (!token) {
            StorageService.getToken().then((t) => {
                if (t) {
                    setToken(t);
                    MediaUrlHelper.setToken(t);
                }
            });
        }
    }, [token]);

    const localUri = syncLocalUri || decryptedLocalUri;

    let resolvedUri = null;
    if (useThumbnailFallback && fallbackSource) {
        const thumbRaw = typeof fallbackSource === 'string' ? fallbackSource : fallbackSource?.uri;
        resolvedUri = MediaUrlHelper.resolve(thumbRaw, token);
    } else if (localUri) {
        resolvedUri = localUri;
    } else if (!hasEncryptedLocalVault) {
        resolvedUri = MediaUrlHelper.resolve(rawUri, token);
    }

    // If localUri happens to be a video file (.mp4/.mov), fallback to thumbnail
    if (resolvedUri && resolvedUri.split('?')[0].match(/\.(mp4|mov|m4v|3gp|webm)$/i)) {
        if (fallbackSource) {
            const thumbRaw = typeof fallbackSource === 'string' ? fallbackSource : fallbackSource?.uri;
            resolvedUri = MediaUrlHelper.resolve(thumbRaw, token);
        } else {
            resolvedUri = MediaUrlHelper.resolve(rawUri, token);
        }
    }

    let resolvedPlaceholder = null;
    if (preferFullResolution && localThumbSyncUri) {
        resolvedPlaceholder = localThumbSyncUri;
    } else if (placeholderSource) {
        const phRaw = typeof placeholderSource === 'string' ? placeholderSource : placeholderSource?.uri;
        if (phRaw) {
            resolvedPlaceholder = MediaUrlHelper.resolve(phRaw, token);
        }
    }

    // Target URI to display: prefer resolved primary URI, fall back to resolved placeholder
    const targetUri = resolvedUri || resolvedPlaceholder;

    if (!targetUri) {
        return <View style={[styles.container, styles.placeholder, style]} />;
    }

    // Do not pass raw video files (.mp4/.mov) to Image component
    const isVideoFile = targetUri.split('?')[0].match(/\.(mp4|mov|m4v|3gp|webm)$/i);
    if (isVideoFile) {
        return <View style={[styles.container, styles.placeholder, style]} />;
    }

    // If query string already carries token= or URI is local file://, avoid extra Authorization header
    // to prevent Android OkHttp/Glide CORS and header compatibility issues
    const hasQueryToken = targetUri.includes('token=') || targetUri.startsWith('file://') || targetUri.startsWith('content://');

    return (
        <View style={[styles.container, style]}>
            <Image
                source={{
                    uri: targetUri,
                    headers: (token && !hasQueryToken) ? { Authorization: `Bearer ${token}` } : undefined,
                }}
                placeholder={resolvedPlaceholder && resolvedPlaceholder !== targetUri ? { uri: resolvedPlaceholder } : undefined}
                placeholderContentFit={resizeMode === 'contain' ? 'contain' : 'cover'}
                style={StyleSheet.absoluteFill}
                contentFit={resizeMode === 'contain' ? 'contain' : 'cover'}
                transition={localUri ? 0 : 120}
                cachePolicy="memory-disk"
                onLoadEnd={() => setLoading(false)}
                onError={(e) => {
                    console.warn('[SecureImage error]', targetUri, e?.error);
                    if (localUri && !useCloudFallback) {
                        // Never delete encrypted local vault entries on transient render error!
                        console.log('[SecureImage] Local render failed, falling back to cloud URL...');
                        setUseCloudFallback(true);
                        return;
                    }
                    if (fallbackSource && !useThumbnailFallback) {
                        console.log('[SecureImage] Cloud stream failed, falling back to thumbnail...');
                        setUseThumbnailFallback(true);
                        return;
                    }
                    setLoading(false);
                }}
                {...props}
            />
            {showLoader && loading && (
                <View style={styles.center}>
                    <ActivityIndicator size="small" color="#555558" />
                </View>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        overflow: 'hidden',
        backgroundColor: 'transparent',
    },
    placeholder: {
        backgroundColor: 'transparent',
    },
    center: {
        ...StyleSheet.absoluteFillObject,
        alignItems: 'center',
        justifyContent: 'center',
    },
});
