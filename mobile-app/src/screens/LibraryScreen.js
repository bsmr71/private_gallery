import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
    View,
    Text,
    StyleSheet,
    FlatList,
    TouchableOpacity,
    Image,
    Dimensions,
    ActivityIndicator,
    Alert,
    RefreshControl,
    Platform,
    AppState,
    Animated,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as VideoThumbnails from 'expo-video-thumbnails';
import { BlurView } from 'expo-blur';
import { THEME } from '../constants/theme';
import { ApiService } from '../services/api';
import { StorageService } from '../services/storage';
import { SyncService } from '../services/syncService';
import { SecurityService, useDecoyMode, useAppLocked } from '../services/securityService';
import PhotoViewerModal from '../components/PhotoViewerModal';
import SecureImage from '../components/SecureImage';
import VideoGridThumbnail from '../components/VideoGridThumbnail';
import SFSymbol from '../components/SFSymbol';
import { LocalVaultService } from '../services/localVaultService';
import { GoogleDriveDirectService } from '../services/googleDriveDirectService';
import VaultSyncModal from '../components/VaultSyncModal';
import SecuritySettingsModal from '../components/SecuritySettingsModal';
import AlbumPickerModal from '../components/AlbumPickerModal';
import LocalOfflineSyncModal from '../components/LocalOfflineSyncModal';
import UploadMediaModal from '../components/UploadMediaModal';
import { DeviceGalleryService } from '../services/deviceGalleryService';
import { NativeSyncService } from '../services/nativeSyncService';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const COLUMN_COUNT = 3;
const ITEM_MARGIN = 1.5;
const ITEM_SIZE = (SCREEN_WIDTH - ITEM_MARGIN * (COLUMN_COUNT - 1)) / COLUMN_COUNT;

export default function LibraryScreen({ route, navigation }) {
    const insets = useSafeAreaInsets();
    const isDecoy = useDecoyMode();
    const isLocked = useAppLocked();
    const [mediaItems, setMediaItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadingDrive, setLoadingDrive] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [driveLoadError, setDriveLoadError] = useState(null);
    const [localVaultVer, setLocalVaultVer] = useState(0);
    const [page, setPage] = useState(1);
    const [hasMore, setHasMore] = useState(false);
    const [stats, setStats] = useState(null);
    const [isOfflineMode, setIsOfflineMode] = useState(false);

    // Active Album filter (from navigation params)
    const [activeAlbum, setActiveAlbum] = useState(
        route?.params?.albumId
            ? { id: route?.params?.albumId, name: route?.params?.albumName || 'Album' }
            : null
    );
    const activeAlbumRef = useRef(activeAlbum);
    useEffect(() => {
        activeAlbumRef.current = activeAlbum;
    }, [activeAlbum]);

    // Lightbox state
    const [viewerVisible, setViewerVisible] = useState(false);
    const [selectedIdx, setSelectedIdx] = useState(0);

    // Multi-select state
    const [isSelectMode, setIsSelectMode] = useState(false);
    const [selectedIds, setSelectedIds] = useState([]);
    const [batchDeleting, setBatchDeleting] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [uploadModalVisible, setUploadModalVisible] = useState(false);
    const [filterTab, setFilterTab] = useState('all');

    // Vault Sync state
    const [syncModalVisible, setSyncModalVisible] = useState(false);
    const [autoSyncStatus, setAutoSyncStatus] = useState(null);

    // Security Settings Modal state
    const [securityModalVisible, setSecurityModalVisible] = useState(false);

    // Album Picker Modal (Batch Move / Copy) state
    const [albumPickerVisible, setAlbumPickerVisible] = useState(false);
    const [albumDownloading, setAlbumDownloading] = useState(false);

    // Local Offline Vault Sync Modal state
    const [offlineSyncModalVisible, setOfflineSyncModalVisible] = useState(false);
    const [offlineAutoSync, setOfflineAutoSync] = useState(null);
    const [downloadAllState, setDownloadAllState] = useState({
        isRunning: false,
        current: 0,
        total: 0,
        percentage: 0,
        activeFilename: '',
    });

    const handleOneTapDownloadAll = useCallback(() => {
        if (LocalVaultService.isDownloadAllRunning()) {
            LocalVaultService.cancelDownloadAll();
            setDownloadAllState((prev) => ({ ...prev, isRunning: false }));
            return;
        }
        setDownloadAllState({
            isRunning: true,
            current: 0,
            total: mediaItems.length,
            percentage: 0,
            activeFilename: 'Menyiapkan unduhan dari Google Drive...',
        });
        LocalVaultService.downloadAllToLocal({
            albumId: activeAlbum?.id || null,
            onProgress: (prog) => {
                setDownloadAllState({
                    isRunning: true,
                    current: prog.current || 0,
                    total: prog.total || 0,
                    percentage: prog.percentage || 0,
                    activeFilename: prog.activeFilename || '',
                });
            },
            onComplete: (res) => {
                setDownloadAllState({ isRunning: false, current: 0, total: 0, percentage: 100, activeFilename: '' });
                setLocalVaultVer((v) => v + 1);
                if (!res?.cancelled) {
                    Alert.alert(
                        'Unduhan Selesai ⚡',
                        `${res?.successCount || 0} berkas baru tersimpan lokal di HP (${res?.skippedCount || 0} sudah ada sebelumnya). Sekarang 100% bisa dibuka offline tanpa loading!`
                    );
                }
            },
            onError: (err) => {
                setDownloadAllState({ isRunning: false, current: 0, total: 0, percentage: 0, activeFilename: '' });
                Alert.alert('Gagal Mengunduh', err?.message || 'Periksa koneksi internet / akun Google Drive Anda.');
            },
        });
    }, [activeAlbum?.id, mediaItems.length]);

    // Real-time Sync Progress for Home Screen
    const [syncState, setSyncState] = useState(SyncService.getCurrentProgress ? SyncService.getCurrentProgress() : {
        isSyncing: false,
        percentage: 0,
        current: 0,
        total: 0,
        currentFilename: '',
        successCount: 0,
        failCount: 0,
        isPaused: false,
        pauseReason: '',
    });
    const [syncBarVisible, setSyncBarVisible] = useState(false);
    const homeSyncAnim = useRef(new Animated.Value(0)).current;
    const homeProgressAnim = useRef(new Animated.Value(0)).current;

    const isFetchingRef = useRef(false);
    const pageRef = useRef(1);
    const hasMoreRef = useRef(false);

    const fetchMedia = useCallback(async (pageNum = 1, isRefresh = false, overrideAlbumId = undefined) => {
        if (isFetchingRef.current) return;
        isFetchingRef.current = true;

        const albumToUse = overrideAlbumId !== undefined ? overrideAlbumId : activeAlbumRef.current?.id;

        try {
            await LocalVaultService.init();

            // 100% DECOUPLED FROM SERVER (gallery.bsmrlab.com):
            // 1. Always load directly from Local Encrypted Vault (< 30ms, full offline, zero server placeholders!)
            const localItems = await LocalVaultService.getOfflineMediaCatalog({
                albumId: albumToUse,
                filterTab,
            });
            if (localItems && localItems.length > 0) {
                setMediaItems(localItems);
                setLoading(false);
            }
            const localStats = await LocalVaultService.getOfflineStats();
            if (localStats) setStats(localStats);
            setHasMore(false);
            hasMoreRef.current = false;

            // 2. Check Google Drive direct connection status & list all Drive files directly (fast, ~2-5s for 6,000+ files!)
            let gToken = null;
            try {
                gToken = await GoogleDriveDirectService.getValidAccessToken();
                if (!gToken) {
                    gToken = await GoogleDriveDirectService.syncCredentialsFromServer(true);
                }
            } catch (e) { }
            setIsOfflineMode(!gToken);

            if (gToken) {
                setLoadingDrive(true);
                setDriveLoadError(null);
                try {
                    const driveCatalog = await GoogleDriveDirectService.listMediaCatalogFromDrive();
                    if (driveCatalog && driveCatalog.length > 0) {
                        await LocalVaultService.saveOfflineCatalog(driveCatalog);
                        const mergedItems = await LocalVaultService.getOfflineMediaCatalog({
                            albumId: albumToUse,
                            filterTab,
                        });
                        // Direct in-memory fallback guarantees items NEVER disappear even if disk catalog read hiccups!
                        const finalItems = (mergedItems && mergedItems.length > 0)
                            ? mergedItems
                            : driveCatalog.filter((it) => {
                                if (albumToUse) {
                                    const matchAlbum = String(it.album_id) === String(albumToUse)
                                        || String(it.album_name || '').toLowerCase() === String(albumToUse).replace(/^local_/, '').toLowerCase();
                                    if (!matchAlbum) return false;
                                }
                                if (filterTab === 'image') return it.type === 'image';
                                if (filterTab === 'video') return it.type === 'video';
                                if (filterTab === 'favorite') return Boolean(it.is_favorite);
                                return true;
                            });
                        setMediaItems(finalItems);
                        const mergedStats = await LocalVaultService.getOfflineStats();
                        if (mergedStats && mergedStats.total > 0) {
                            setStats(mergedStats);
                        } else {
                            setStats({
                                total: driveCatalog.length,
                                images: driveCatalog.filter((i) => i.type !== 'video').length,
                                videos: driveCatalog.filter((i) => i.type === 'video').length,
                                favorites: driveCatalog.filter((i) => i.is_favorite).length,
                            });
                        }
                    } else if (!localItems || localItems.length === 0) {
                        setMediaItems([]);
                    }
                    // Run pending local backup asynchronously without blocking fetchMedia lock!
                    if (isRefresh) {
                        SyncService.backupPendingLocalVault().catch(() => { });
                    }
                } catch (driveErr) {
                    const errText = driveErr?.message || String(driveErr);
                    setDriveLoadError(errText);
                    console.warn('[LibraryScreen] Direct Drive catalog load warning:', errText);
                } finally {
                    setLoadingDrive(false);
                }
            } else if (!localItems || localItems.length === 0) {
                setMediaItems([]);
            }
        } catch (e) {
            console.warn('[LibraryScreen] Local vault read error:', e?.message || e);
        } finally {
            isFetchingRef.current = false;
            setLoading(false);
            setLoadingDrive(false);
            setRefreshing(false);
        }
    }, [filterTab]);

    useEffect(() => {
        const unsubscribe = SyncService.subscribe((state) => {
            setSyncState(state);

            if (state.isSyncing) {
                setSyncBarVisible(true);
                Animated.timing(homeSyncAnim, {
                    toValue: 1,
                    duration: 250,
                    useNativeDriver: true,
                }).start();
                Animated.timing(homeProgressAnim, {
                    toValue: Math.max(2, Math.min(100, state.percentage || 0)),
                    duration: 300,
                    useNativeDriver: false,
                }).start();
            } else if (state.isPaused) {
                setSyncBarVisible(true);
                Animated.timing(homeSyncAnim, {
                    toValue: 1,
                    duration: 250,
                    useNativeDriver: true,
                }).start();
            } else if ((state.successCount > 0 || state.failCount > 0) && !state.isSyncing) {
                Animated.timing(homeProgressAnim, {
                    toValue: 100,
                    duration: 200,
                    useNativeDriver: false,
                }).start();

                if (state.successCount > 0) {
                    fetchMedia(1, true);
                }

                const timer = setTimeout(() => {
                    Animated.timing(homeSyncAnim, {
                        toValue: 0,
                        duration: 350,
                        useNativeDriver: true,
                    }).start(() => {
                        setSyncBarVisible(false);
                        homeProgressAnim.setValue(0);
                    });
                }, 5000);

                return () => clearTimeout(timer);
            } else {
                setSyncBarVisible(false);
                homeProgressAnim.setValue(0);
            }
        });

        return unsubscribe;
    }, [fetchMedia]);

    // Automatic background vault synchronization
    const runAutoSync = useCallback(async () => {
        if (SecurityService.isDecoyMode()) return;
        try {
            await SyncService.triggerAutoSyncIfPending({
                onStart: ({ total }) => {
                    setAutoSyncStatus({
                        type: 'syncing',
                        message: `Menyinkronkan Vault... (1/${total})`,
                    });
                },
                onProgress: ({ current, total }) => {
                    setAutoSyncStatus({
                        type: 'syncing',
                        message: `Menyinkronkan Vault... (${current}/${total})`,
                    });
                },
                onComplete: (res) => {
                    if (res && res.successCount > 0) {
                        setAutoSyncStatus({
                            type: 'done',
                            message: `${res.successCount} foto baru terenkripsi ke Cloud`,
                        });
                        if (pageRef.current === 1) {
                            fetchMedia(1, true);
                        }
                        setTimeout(() => {
                            setAutoSyncStatus(null);
                        }, 3500);
                    } else {
                        setAutoSyncStatus(null);
                    }
                },
                onError: () => {
                    setAutoSyncStatus(null);
                },
            });
        } catch (e) {
            setAutoSyncStatus(null);
        }
    }, [fetchMedia]);

    // Subscribe to real-time global sync state
    useEffect(() => {
        const unsubscribe = SyncService.subscribe((syncState) => {
            if (syncState.isSyncing) {
                setAutoSyncStatus({
                    type: 'syncing',
                    message: `Menyinkronkan (${syncState.current}/${syncState.total}) • ${syncState.percentage}%`,
                });
            } else if (syncState.isCancelled) {
                setAutoSyncStatus({
                    type: 'done',
                    message: 'Sinkronisasi dibatalkan',
                });
                setTimeout(() => setAutoSyncStatus(null), 2500);
            } else if (syncState.successCount > 0 && !syncState.isSyncing) {
                setAutoSyncStatus({
                    type: 'done',
                    message: `${syncState.successCount} foto baru terenkripsi ke Cloud`,
                });
                if (pageRef.current === 1) {
                    fetchMedia(1, true);
                }
                setTimeout(() => setAutoSyncStatus(null), 3500);
            }
        });
        return unsubscribe;
    }, [fetchMedia]);

    // Handle navigation params changes (tapping album in AlbumsScreen or shortcuts)
    useEffect(() => {
        if (route?.params?.albumId) {
            const newAlbum = {
                id: route.params.albumId,
                name: route.params.albumName || 'Album',
            };
            setActiveAlbum(newAlbum);
            fetchMedia(1, true, newAlbum.id);
        } else if (route?.params?.clearAlbum) {
            setActiveAlbum(null);
            fetchMedia(1, true, null);
        }

        if (route?.params?.filterType) {
            setFilterTab(route.params.filterType);
            if (!route?.params?.albumId) {
                setActiveAlbum(null);
                fetchMedia(1, true, null);
            }
        }
    }, [route?.params?.albumId, route?.params?.albumName, route?.params?.filterType, route?.params?.clearAlbum, fetchMedia]);

    useEffect(() => {
        let isMounted = true;

        // 1. Local-First: Load entire local offline catalog immediately (< 30ms) with ZERO loading spinner
        LocalVaultService.init().then(async () => {
            try {
                const cachedItems = await LocalVaultService.getOfflineMediaCatalog({
                    albumId: activeAlbumRef.current?.id,
                    filterTab,
                });
                if (isMounted && cachedItems && cachedItems.length > 0) {
                    setMediaItems(cachedItems);
                    setLoading(false);
                    setHasMore(false);
                    hasMoreRef.current = false;
                }
                const cachedStats = await LocalVaultService.getOfflineStats();
                if (isMounted && cachedStats) {
                    setStats((prev) => prev || cachedStats);
                }
            } catch (e) { }

            // 2. Silently refresh from network in background (isRefresh=true prevents loading spinner!)
            if (isMounted) {
                fetchMedia(1, true);
                runAutoSync();
            }
        });

        let vaultRefreshTimer = null;
        const unsubVault = LocalVaultService.subscribe(() => {
            setLocalVaultVer((v) => v + 1);
            if (vaultRefreshTimer) clearTimeout(vaultRefreshTimer);
            vaultRefreshTimer = setTimeout(() => {
                vaultRefreshTimer = null;
                LocalVaultService.getOfflineMediaCatalog({
                    albumId: activeAlbumRef.current?.id,
                    filterTab,
                }).then(async (localItems) => {
                    if (isMounted && localItems && localItems.length > 0) {
                        setLoading(false);
                        setMediaItems(localItems);
                        const nextStats = await LocalVaultService.getOfflineStats().catch(() => null);
                        if (isMounted && nextStats) setStats(nextStats);
                    }
                }).catch(() => { });
            }, 120);
        });
        const unsubAutoSync = LocalVaultService.subscribeAutoSync((status) => {
            setOfflineAutoSync(status);
            if (status.isComplete) {
                setLocalVaultVer((v) => v + 1);
            }
        });
        const unsubDownloadAll = LocalVaultService.subscribeDownloadProgress((prog) => {
            if (!isMounted || !prog) return;
            setDownloadAllState({
                isRunning: Boolean(prog.isRunning),
                current: prog.current || 0,
                total: prog.total || 0,
                percentage: prog.percentage || 0,
                activeFilename: prog.activeFilename || '',
            });
            if (!prog.isRunning) {
                setLocalVaultVer((v) => v + 1);
            }
        });
        // Re-attach immediately if a Native Kotlin ForegroundService / WorkManager download is already running!
        LocalVaultService.syncNativeDownloadState().catch(() => {});

        return () => {
            isMounted = false;
            if (vaultRefreshTimer) clearTimeout(vaultRefreshTimer);
            unsubVault && unsubVault();
            unsubAutoSync && unsubAutoSync();
            unsubDownloadAll && unsubDownloadAll();
        };
    }, [fetchMedia, runAutoSync, filterTab]);

    const checkConnectivity = useCallback(async () => {
        try {
            const gToken = await GoogleDriveDirectService.getValidAccessToken();
            setIsOfflineMode(!gToken);
        } catch (e) {
            setIsOfflineMode(true);
        }
    }, []);

    // Listen for app returning to foreground (after user puts photos in folder)
    useEffect(() => {
        const subscription = AppState.addEventListener('change', (nextAppState) => {
            if (nextAppState === 'active') {
                // Skip heavy disk/gallery work while app is locked so PIN keypad stays 60 FPS instant!
                if (SecurityService.isAppLocked()) return;
                // Re-attach live background download banner & reload disk index written by Native ForegroundService / WorkManager!
                LocalVaultService.syncNativeDownloadState().catch(() => {});
                LocalVaultService.reloadFromDisk().then(() => {
                    fetchMedia(1, true);
                }).catch(() => {});
                checkConnectivity();
                runAutoSync();
            }
        });

        // Fast lightweight foreground folder watcher (2.5s): detects new Vault folder files instantly without blocking UI!
        const fastWatchInterval = setInterval(() => {
            if (AppState.currentState === 'active' && !SecurityService.isDecoyMode() && !SecurityService.isAppLocked()) {
                SyncService.scanAndEncryptFolderFast().catch(() => {});
            }
        }, 2500);

        // Connectivity & cloud backup check every 20 seconds
        const interval = setInterval(() => {
            if (AppState.currentState === 'active' && !SecurityService.isAppLocked()) {
                checkConnectivity();
                runAutoSync();
            }
        }, 20000);

        return () => {
            subscription.remove();
            clearInterval(fastWatchInterval);
            clearInterval(interval);
        };
    }, [checkConnectivity, runAutoSync]);

    const onRefresh = () => {
        setRefreshing(true);
        fetchMedia(1, true);
    };

    const loadMore = useCallback(() => {
        if (!isFetchingRef.current && hasMoreRef.current && !isOfflineMode) {
            fetchMedia(pageRef.current + 1);
        }
    }, [fetchMedia, isOfflineMode]);

    const handleItemPress = (item, index) => {
        if (isSelectMode) {
            toggleSelect(item.id);
            return;
        }

        // When offline, check local availability using smart resolution
        const hasLocal = LocalVaultService.hasLocalMedia(item);
        if (isOfflineMode && !hasLocal) {
            const isVideo = item.type === 'video' || item.mime_type?.includes('video');
            if (isVideo && !LocalVaultService.getLocalUri(item)) {
                Alert.alert(
                    'Video Belum Tersimpan Offline',
                    `"${item.title || item.original_filename || 'Video ini'}" belum selesai diunduh ke memori HP.\n\nHubungkan ponsel ke internet untuk memutar atau menyimpannya.`,
                    [{ text: 'Tutup', style: 'default' }]
                );
                return;
            }
        }

        setSelectedIdx(index);
        setViewerVisible(true);
    };

    const toggleSelect = (id) => {
        setSelectedIds((prev) => {
            const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
            if (next.length === 0) {
                setIsSelectMode(false);
            }
            return next;
        });
    };

    const handleToggleSelectAll = () => {
        if (selectedIds.length === displayedItems.length && displayedItems.length > 0) {
            setSelectedIds([]);
            setIsSelectMode(false);
        } else {
            setSelectedIds(displayedItems.map((m) => m.id));
        }
    };

    const handleBackToAlbums = () => {
        setActiveAlbum(null);
        navigation?.setParams({ albumId: null, albumName: null });
        navigation?.navigate('Albums');
    };

    const handleUploadPick = () => {
        setUploadModalVisible(true);
    };

    const handleBatchDelete = () => {
        if (selectedIds.length === 0 || batchDeleting) return;
        const selectedItems = displayedItems.filter((it) => selectedIds.includes(it.id));

        const executeDelete = async (deleteFromDrive) => {
            setBatchDeleting(true);
            try {
                const deletedIdSet = new Set();
                let idx = 0;
                const worker = async () => {
                    while (idx < selectedItems.length) {
                        const item = selectedItems[idx++];
                        if (!item) break;
                        try {
                            await LocalVaultService.deleteLocalMedia(item, { deleteFromDrive });
                            deletedIdSet.add(String(item.id));
                        } catch (e) {}
                    }
                };
                const concurrency = Math.min(3, Math.max(1, selectedItems.length));
                await Promise.all(Array.from({ length: concurrency }, () => worker()));

                // Immediately remove deleted items from grid state so they disappear in 0ms!
                if (deleteFromDrive && deletedIdSet.size > 0) {
                    setMediaItems((prev) => prev.filter((m) => !deletedIdSet.has(String(m.id))));
                }
                setSelectedIds([]);
                setIsSelectMode(false);
                setLocalVaultVer((v) => v + 1);
                fetchMedia(1, true);
                Alert.alert(
                    'Berhasil Dihapus',
                    deleteFromDrive
                        ? `${deletedIdSet.size} media berhasil dihapus permanen dari HP & Google Drive.`
                        : `${deletedIdSet.size} media berhasil dihapus dari memori cache HP.`
                );
            } catch (e) {
                Alert.alert('Gagal', 'Tidak dapat menghapus item terpilih');
            } finally {
                setBatchDeleting(false);
            }
        };

        Alert.alert(
            `Hapus ${selectedItems.length} Media Terpilih?`,
            'Pilih cakupan penghapusan:',
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Hapus di HP Saja',
                    onPress: () => executeDelete(false),
                },
                {
                    text: 'Hapus Permanen (HP & Drive)',
                    style: 'destructive',
                    onPress: () => executeDelete(true),
                },
            ]
        );
    };

    const handleExportSelectedToPhoneGallery = () => {
        if (selectedIds.length === 0) return;
        const selectedItems = displayedItems.filter((it) => selectedIds.includes(it.id));
        Alert.alert(
            'Simpan ke Galeri HP (Publik)',
            `Ekspor ${selectedItems.length} media terpilih ke aplikasi Galeri bawaan HP (Samsung Gallery, Google Photos, DCIM)?\n\nSetelah diekspor, media akan dapat dilihat langsung di aplikasi galeri ponsel Anda.`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Ekspor ke Galeri HP',
                    onPress: async () => {
                        Alert.alert('Memproses', `Sedang mengunduh dan menyimpan ${selectedItems.length} media ke Galeri HP Anda...`);
                        await DeviceGalleryService.saveMultipleToDeviceGallery(selectedItems, {
                            onComplete: (res) => {
                                Alert.alert(
                                    'Berhasil Disimpan 🎉',
                                    `Berhasil menyimpan ${res.successCount} berkas ke Galeri HP Anda (Album: Private Gallery). Anda sekarang bisa membukanya di luar aplikasi ini!`
                                );
                                setIsSelectMode(false);
                                setSelectedIds([]);
                            },
                        });
                    },
                },
            ]
        );
    };

    const handleCacheSelectedToAppVault = () => {
        if (selectedIds.length === 0) return;
        const selectedItems = displayedItems.filter((it) => selectedIds.includes(it.id));
        Alert.alert(
            'Simpan ke Cache Aplikasi (Anti-Loading)',
            `Simpan ${selectedItems.length} media ke memori internal aplikasi ini agar terbuka seketika (0 detik) dan bebas loading saat di-scroll?\n\nCatatan: Berkas TIDAK akan muncul di Galeri umum HP Anda (tetap aman dan privat).`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Simpan ke Cache App',
                    onPress: () => {
                        LocalVaultService.downloadAllToLocal({
                            items: selectedItems,
                            onComplete: (res) => {
                                Alert.alert(
                                    'Selesai ⚡',
                                    `Berhasil menyimpan ${res.successCount} berkas ke cache aplikasi. Media kini terbuka instan di aplikasi ini!`
                                );
                                setIsSelectMode(false);
                                setSelectedIds([]);
                                setLocalVaultVer((v) => v + 1);
                            },
                            onError: () => {
                                Alert.alert('Gagal', 'Terjadi kesalahan saat mengunduh berkas.');
                            },
                        });
                    },
                },
            ]
        );
    };

    const handleLockSelectedToVault = async () => {
        if (selectedIds.length === 0) return;
        Alert.alert(
            'Kunci ke Brankas Tersembunyi?',
            `Pindahkan ${selectedIds.length} foto/video ke Brankas Terkunci (Offline)? Media ini akan disembunyikan dari galeri utama dan hanya bisa dibuka dengan PIN khusus di tab Album → Brankas Terkunci.`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Kunci Sekarang',
                    onPress: async () => {
                        try {
                            const res = await LocalVaultService.setHiddenVaultLocal(selectedIds, true);
                            if (res.success) {
                                Alert.alert('Berhasil Dikunci 🔒', res.message);
                                setMediaItems((prev) => prev.filter((m) => !selectedIds.includes(m.id)));
                                setSelectedIds([]);
                                setIsSelectMode(false);
                            }
                        } catch (e) {
                            Alert.alert('Gagal', e.message || 'Tidak dapat memindahkan media.');
                        }
                    },
                },
            ]
        );
    };

    const handleDownloadAlbum = () => {
        if (!activeAlbum || albumDownloading) return;
        if (displayedItems.length === 0) {
            Alert.alert('Album Kosong', 'Tidak ada foto atau video dalam album ini untuk diekspor.');
            return;
        }

        Alert.alert(
            'Ekspor Album ke Galeri HP',
            `Ekspor seluruh ${displayedItems.length} foto & video dalam album "${activeAlbum.name}" ke Galeri HP (100% lokal)?`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Ekspor Sekarang',
                    onPress: async () => {
                        setAlbumDownloading(true);
                        try {
                            await DeviceGalleryService.saveMultipleToDeviceGallery(displayedItems, {
                                onComplete: (res) => {
                                    Alert.alert(
                                        'Ekspor Selesai 🎉',
                                        `Berhasil menyimpan ${res.successCount} berkas album "${activeAlbum.name}" ke Galeri HP Anda.`
                                    );
                                },
                            });
                        } catch (err) {
                            console.error('Album export error:', err);
                            Alert.alert('Gagal Mengekspor Album', err?.message || 'Terjadi kesalahan.');
                        } finally {
                            setAlbumDownloading(false);
                        }
                    },
                },
            ]
        );
    };

    const displayedItems = (isDecoy || isLocked)
        ? []
        : mediaItems.filter((item) => {
            if (filterTab === 'image') return item.type === 'image';
            if (filterTab === 'video') return item.type === 'video';
            if (filterTab === 'favorite') return item.is_favorite;
            return true;
        });

    if (isLocked) {
        return (
            <View style={styles.container}>
                <View style={[StyleSheet.absoluteFill, { backgroundColor: '#000000' }]} />
            </View>
        );
    }

    return (
        <View style={styles.container}>
            {/* Header (Authentic Apple Photos Style) */}
            <View style={styles.header}>
                {activeAlbum ? (
                    <View style={styles.headerAlbumWrap}>
                        {/* Row 1: Back + Album Title + Select + Upload */}
                        <View style={styles.headerTopRow}>
                            <TouchableOpacity
                                style={styles.albumBackBtn}
                                onPress={handleBackToAlbums}
                                activeOpacity={0.7}
                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                            >
                                <SFSymbol name="chevron.left" size={18} color="#0A84FF" />
                                <Text style={styles.albumBackText}>Album</Text>
                            </TouchableOpacity>

                            <View style={styles.albumHeaderCenter}>
                                <Text style={styles.albumHeaderTitle} numberOfLines={1}>
                                    {activeAlbum.name}
                                </Text>
                            </View>

                            <View style={styles.headerRightActions}>
                                {!isDecoy && mediaItems.length > 0 && (
                                    <TouchableOpacity
                                        style={styles.selectBtn}
                                        onPress={() => {
                                            setIsSelectMode(!isSelectMode);
                                            setSelectedIds([]);
                                        }}
                                        activeOpacity={0.6}
                                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                    >
                                        <Text style={styles.selectBtnText}>
                                            {isSelectMode ? 'Selesai' : 'Pilih'}
                                        </Text>
                                    </TouchableOpacity>
                                )}

                                <TouchableOpacity
                                    style={styles.uploadPlusBtn}
                                    onPress={handleUploadPick}
                                    disabled={uploading}
                                    activeOpacity={0.7}
                                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                >
                                    {uploading ? (
                                        <ActivityIndicator size="small" color="#0A84FF" />
                                    ) : (
                                        <SFSymbol name="plus" size={17} color="#0A84FF" weight="semibold" />
                                    )}
                                </TouchableOpacity>
                            </View>
                        </View>

                        {/* Row 2: Media count + Album utility pills */}
                        <View style={styles.headerSubRow}>
                            <Text style={styles.headerSubtitle} numberOfLines={1}>
                                {displayedItems.length} Media
                            </Text>

                            <View style={styles.headerUtilityCluster}>
                                <TouchableOpacity
                                    style={styles.albumActionPill}
                                    onPress={() => setOfflineSyncModalVisible(true)}
                                    activeOpacity={0.7}
                                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                    accessibilityLabel="Simpan Album ke HP (Offline)"
                                >
                                    <SFSymbol name="arrow.down.circle" size={14} color="#0A84FF" />
                                    <Text style={styles.albumActionText}>Offline</Text>
                                </TouchableOpacity>

                                <TouchableOpacity
                                    style={styles.albumActionPill}
                                    onPress={handleDownloadAlbum}
                                    disabled={albumDownloading}
                                    activeOpacity={0.7}
                                    hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                    accessibilityLabel="Unduh Seluruh Album (.zip)"
                                >
                                    {albumDownloading ? (
                                        <ActivityIndicator size="small" color="#0A84FF" />
                                    ) : (
                                        <>
                                            <SFSymbol name="folder" size={14} color="#0A84FF" />
                                            <Text style={styles.albumActionText}>Unduh ZIP</Text>
                                        </>
                                    )}
                                </TouchableOpacity>
                            </View>
                        </View>
                    </View>
                ) : (
                    <View style={styles.headerLibraryWrap}>
                        {/* Row 1: Title + Select + Upload */}
                        <View style={styles.headerTopRow}>
                            <Text
                                style={styles.headerTitle}
                                numberOfLines={1}
                            >
                                Perpustakaan
                            </Text>

                            <View style={styles.headerRightActions}>
                                {!isDecoy && mediaItems.length > 0 && (
                                    <TouchableOpacity
                                        style={styles.selectBtn}
                                        onPress={() => {
                                            setIsSelectMode(!isSelectMode);
                                            setSelectedIds([]);
                                        }}
                                        activeOpacity={0.6}
                                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                    >
                                        <Text style={styles.selectBtnText}>
                                            {isSelectMode ? 'Selesai' : 'Pilih'}
                                        </Text>
                                    </TouchableOpacity>
                                )}

                                <TouchableOpacity
                                    style={styles.uploadPlusBtn}
                                    onPress={handleUploadPick}
                                    disabled={uploading}
                                    activeOpacity={0.7}
                                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                >
                                    {uploading ? (
                                        <ActivityIndicator size="small" color="#0A84FF" />
                                    ) : (
                                        <SFSymbol name="plus" size={17} color="#0A84FF" weight="semibold" />
                                    )}
                                </TouchableOpacity>
                            </View>
                        </View>

                        {/* Row 2: Subtitle + Utility Action Capsule */}
                        <View style={styles.headerSubRow}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 8 }}>
                                <Text style={styles.headerSubtitle} numberOfLines={1}>
                                    {isDecoy
                                        ? '0 Media • 0 Foto, 0 Video'
                                        : stats
                                            ? `${stats.total} Media • ${stats.images} Foto, ${stats.videos} Video`
                                            : `${mediaItems.length} Media`}
                                </Text>
                                <View style={isOfflineMode ? styles.offlineStatusBadge : styles.onlineStatusBadge}>
                                    <View style={[styles.statusDot, { backgroundColor: isOfflineMode ? '#FF9F0A' : '#30D158' }]} />
                                    <Text style={[styles.statusBadgeText, { color: isOfflineMode ? '#FF9F0A' : '#30D158' }]}>
                                        {isOfflineMode ? 'Offline' : 'Online'}
                                    </Text>
                                </View>
                            </View>

                            {!isDecoy && (
                                <View style={styles.headerUtilityCluster}>
                                    {/* Offline Local Vault Button */}
                                    <TouchableOpacity
                                        style={styles.syncHeaderBtn}
                                        onPress={() => setOfflineSyncModalVisible(true)}
                                        activeOpacity={0.7}
                                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                        accessibilityLabel="Simpan ke HP (Offline Vault)"
                                    >
                                        <SFSymbol name="arrow.down.circle" size={15} color="#0A84FF" weight="semibold" />
                                    </TouchableOpacity>

                                    {/* Security & Passcode Settings */}
                                    <TouchableOpacity
                                        style={styles.syncHeaderBtn}
                                        onPress={() => setSecurityModalVisible(true)}
                                        activeOpacity={0.7}
                                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                        accessibilityLabel="Kunci & Keamanan"
                                    >
                                        <SFSymbol name="lock" size={15} color="#0A84FF" weight="semibold" />
                                    </TouchableOpacity>

                                    {/* Vault Sync Button */}
                                    <TouchableOpacity
                                        style={styles.syncHeaderBtn}
                                        onPress={() => setSyncModalVisible(true)}
                                        activeOpacity={0.7}
                                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                        accessibilityLabel="Sinkronkan Cloud"
                                    >
                                        <SFSymbol name="arrow.clockwise" size={15} color="#0A84FF" weight="semibold" />
                                    </TouchableOpacity>
                                </View>
                            )}
                        </View>
                    </View>
                )}

                {/* iOS 18 Segmented Filter Capsule */}
                <View style={styles.segmentedFilterContainer}>
                    {[
                        { key: 'all', label: 'Semua' },
                        { key: 'image', label: 'Foto' },
                        { key: 'video', label: 'Video' },
                        { key: 'favorite', label: 'Favorit' },
                    ].map((tab) => {
                        const active = filterTab === tab.key;
                        return (
                            <TouchableOpacity
                                key={tab.key}
                                style={[styles.segmentedTab, active && styles.segmentedTabActive]}
                                onPress={() => setFilterTab(tab.key)}
                                activeOpacity={0.7}
                            >
                                <Text style={[styles.segmentedLabel, active && styles.segmentedLabelActive]}>
                                    {tab.label}
                                </Text>
                            </TouchableOpacity>
                        );
                    })}
                </View>

                {/* Prominent One-Tap "Unduh Semua dari Google Drive" Banner */}
                {!isDecoy && (
                    <TouchableOpacity
                        style={styles.downloadAllBanner}
                        onPress={handleOneTapDownloadAll}
                        activeOpacity={0.75}
                    >
                        <View style={styles.downloadAllLeft}>
                            {downloadAllState.isRunning ? (
                                <ActivityIndicator size="small" color="#30D158" style={{ marginRight: 8 }} />
                            ) : (
                                <SFSymbol name="arrow.down.circle" size={16} color="#0A84FF" style={{ marginRight: 8 }} />
                            )}
                            <View style={{ flex: 1 }}>
                                <Text style={styles.downloadAllTitle} numberOfLines={1}>
                                    {downloadAllState.isRunning
                                        ? `Mengunduh dari Google Drive (${downloadAllState.current}/${downloadAllState.total}) • ${downloadAllState.percentage}%`
                                        : 'Unduh Semua dari Google Drive ke HP'}
                                </Text>
                                {downloadAllState.isRunning && downloadAllState.activeFilename ? (
                                    <Text style={styles.downloadAllSub} numberOfLines={1}>
                                        {downloadAllState.activeFilename}
                                    </Text>
                                ) : null}
                            </View>
                        </View>
                        <Text style={[styles.downloadAllAction, downloadAllState.isRunning && { color: '#FF453A' }]}>
                            {downloadAllState.isRunning ? 'Batal' : 'Unduh'}
                        </Text>
                    </TouchableOpacity>
                )}
            </View>

            {/* Photo Grid */}
            {(loading || loadingDrive) && mediaItems.length === 0 ? (
                <View style={styles.centerLoader}>
                    <ActivityIndicator size="large" color="#0A84FF" />
                    <Text style={styles.loadingText}>
                        {loadingDrive ? 'Memuat katalog dari Google Drive...' : 'Memuat Galeri...'}
                    </Text>
                </View>
            ) : (
                <FlatList
                    data={displayedItems}
                    keyExtractor={(item) => String(item.id)}
                    numColumns={COLUMN_COUNT}
                    extraData={{ selectedIds, isSelectMode, localVaultVer }}
                    initialNumToRender={24}
                    maxToRenderPerBatch={24}
                    windowSize={11}
                    removeClippedSubviews={false}
                    updateCellsBatchingPeriod={40}
                    renderItem={({ item, index }) => {
                        const isSelected = selectedIds.includes(item.id);
                        return (
                            <TouchableOpacity
                                style={styles.gridItem}
                                activeOpacity={0.85}
                                onPress={() => handleItemPress(item, index)}
                                onLongPress={() => {
                                    if (!isSelectMode) {
                                        setIsSelectMode(true);
                                        setSelectedIds([item.id]);
                                    } else {
                                        toggleSelect(item.id);
                                    }
                                }}
                                delayLongPress={220}
                            >
                                {item.type === 'video' ? (
                                    <VideoGridThumbnail
                                        item={item}
                                        style={styles.itemImage}
                                    />
                                ) : (
                                    <SecureImage
                                        source={item.thumbnail_url || item.stream_url}
                                        mediaId={item}
                                        style={styles.itemImage}
                                        resizeMode="cover"
                                        showLoader={false}
                                    />
                                )}

                                {isSelected && <View style={styles.selectedOverlay} />}

                                {/* Per-Item Encryption & Google Drive Backup Status Badge */}
                                {!isSelectMode && (() => {
                                    const hasLocal = LocalVaultService.hasLocalMedia(item);
                                    if (!hasLocal) {
                                        return (
                                            <View style={styles.cloudBadge}>
                                                <SFSymbol name="cloud.arrow.down" size={11} color="#64D2FF" />
                                            </View>
                                        );
                                    }
                                    const isPendingBackup = Boolean(
                                        item.pending_backup ||
                                        item.backup_status === 'pending_backup' ||
                                        item.backup_status === 'backing_up' ||
                                        item.backup_status === 'backup_retry' ||
                                        !item.drive_file_id
                                    );
                                    if (isPendingBackup) {
                                        return (
                                            <View style={styles.pendingBackupBadge}>
                                                <SFSymbol
                                                    name={item.backup_status === 'backing_up' ? 'cloud.arrow.up' : 'lock.fill'}
                                                    size={10}
                                                    color="#FF9F0A"
                                                />
                                            </View>
                                        );
                                    }
                                    return (
                                        <View style={styles.backedUpBadge}>
                                            <SFSymbol name="cloud.checkmark" size={10} color="#30D158" />
                                        </View>
                                    );
                                })()}

                                {item.type === 'video' && (
                                    <View style={styles.videoBadge}>
                                        <Text style={styles.videoBadgeText}>▶ Video</Text>
                                    </View>
                                )}

                                {item.is_favorite && !isSelectMode && (
                                    <View style={styles.favBadge}>
                                        <SFSymbol name="heart" size={13} color="#FF375F" focused />
                                    </View>
                                )}

                                {isSelectMode && (
                                    <View style={[styles.checkCircle, isSelected && styles.checkCircleActive]}>
                                        {isSelected && (
                                            <SFSymbol name="checkmark" size={12} color="#ffffff" weight="bold" />
                                        )}
                                    </View>
                                )}
                            </TouchableOpacity>
                        );
                    }}
                    onEndReached={loadMore}
                    onEndReachedThreshold={0.4}
                    refreshControl={
                        <RefreshControl
                            refreshing={refreshing}
                            onRefresh={onRefresh}
                            tintColor="#0A84FF"
                        />
                    }
                    contentContainerStyle={styles.listContent}
                    ListFooterComponent={
                        <View style={{ paddingVertical: 28, alignItems: 'center' }}>
                            {hasMore && !isOfflineMode ? (
                                <ActivityIndicator size="small" color="#0A84FF" style={{ marginBottom: 12 }} />
                            ) : null}

                            {/* Apple Photos Style Gallery Summary */}
                            <Text style={styles.appleFooterCountText}>
                                {isOfflineMode
                                    ? `⚡ Mode Offline • ${displayedItems.length} Foto & Video di HP`
                                    : stats
                                        ? `${stats.images || 0} Foto, ${stats.videos || 0} Video`
                                        : `${displayedItems.length} Berkas`}
                            </Text>

                            {/* Sync Status Line & Mini Progress in Gallery Footer */}
                            {offlineAutoSync?.isSyncing ? (
                                <View style={{ alignItems: 'center', width: '85%', marginBottom: 12 }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 6 }}>
                                        <ActivityIndicator size="small" color="#30D158" style={{ marginRight: 6 }} />
                                        <Text style={[styles.appleFooterSyncText, { color: '#30D158' }]}>
                                            Menyimpan ke HP untuk Offline ({offlineAutoSync.current}/{offlineAutoSync.total}) • {offlineAutoSync.percentage}%
                                        </Text>
                                    </View>
                                    <View style={styles.appleFooterMiniTrack}>
                                        <View style={[styles.appleFooterMiniFill, { backgroundColor: '#30D158', width: `${Math.max(3, offlineAutoSync.percentage || 0)}%` }]} />
                                    </View>
                                </View>
                            ) : null}

                            <TouchableOpacity
                                activeOpacity={0.7}
                                onPress={() => setSyncModalVisible(true)}
                                style={styles.appleFooterSyncWrap}
                            >
                                {syncState.isSyncing ? (
                                    <View style={{ alignItems: 'center', width: '85%' }}>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 6 }}>
                                            <ActivityIndicator size="small" color={syncState.phase === 'local_encrypt' ? '#30D158' : '#0A84FF'} style={{ marginRight: 6 }} />
                                            <Text style={styles.appleFooterSyncText}>
                                                {syncState.phase === 'local_encrypt'
                                                    ? `Mengenkripsi Lokal (${syncState.current}/${syncState.total}) • ${syncState.percentage}%`
                                                    : syncState.phase === 'cloud_pull'
                                                        ? `Mengunduh dari Drive (${syncState.current}/${syncState.total}) • ${syncState.percentage}%`
                                                        : `Backup ke Google Drive (${syncState.current}/${syncState.total}) • ${syncState.percentage}%`}
                                            </Text>
                                        </View>
                                        <View style={styles.appleFooterMiniTrack}>
                                            <View style={[
                                                styles.appleFooterMiniFill,
                                                {
                                                    width: `${Math.max(3, syncState.percentage || 0)}%`,
                                                    backgroundColor: syncState.phase === 'local_encrypt' ? '#30D158' : '#0A84FF',
                                                },
                                            ]} />
                                        </View>
                                    </View>
                                ) : syncState.isPaused ? (
                                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                        <SFSymbol name="exclamationmark.triangle.fill" size={13} color="#FF9F0A" style={{ marginRight: 6 }} />
                                        <Text style={[styles.appleFooterSyncText, { color: '#FF9F0A' }]}>
                                            Backup dijeda (Menunggu koneksi) • Ketuk untuk memeriksa
                                        </Text>
                                    </View>
                                ) : LocalVaultService.getPendingBackupCount() > 0 ? (
                                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                        <SFSymbol name="lock.fill" size={13} color="#FF9F0A" style={{ marginRight: 6 }} />
                                        <Text style={[styles.appleFooterSyncText, { color: '#FF9F0A' }]}>
                                            {LocalVaultService.getPendingBackupCount()} berkas terenkripsi di HP • Menunggu Backup Drive
                                        </Text>
                                    </View>
                                ) : (
                                    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                        <SFSymbol name="checkmark.cloud.fill" size={14} color="#30D158" style={{ marginRight: 6 }} />
                                        <Text style={styles.appleFooterSyncText}>
                                            Brankas Lokal Terenkripsi • Terbackup di Google Drive
                                        </Text>
                                    </View>
                                )}
                            </TouchableOpacity>
                        </View>
                    }
                    ListEmptyComponent={
                        <View style={styles.emptyWrap}>
                            <SFSymbol
                                name={isOfflineMode ? 'bolt.slash' : (activeAlbum ? 'folder' : 'photos')}
                                size={54}
                                color="#8E8E93"
                            />
                            <Text style={styles.emptyTitle}>
                                {isOfflineMode
                                    ? 'Belum Ada Berkas Offline'
                                    : (activeAlbum ? 'Album Masih Kosong' : 'Galeri Masih Kosong')}
                            </Text>
                            <Text style={styles.emptyDesc}>
                                {isOfflineMode
                                    ? 'Belum ada foto atau video yang diunduh ke HP, atau akun Google Drive belum terhubung.'
                                    : (activeAlbum
                                        ? 'Album ini belum berisi foto atau video.'
                                        : 'Belum ada foto yang terbaca dari Google Drive.')}
                            </Text>
                            <Text style={{ color: '#FF9F0A', fontSize: 11, textAlign: 'center', marginTop: 10, paddingHorizontal: 16 }}>
                                Info Drive: {GoogleDriveDirectService.getLastDiagnostic()}{driveLoadError ? `\nErr: ${driveLoadError}` : ''}
                            </Text>
                            <TouchableOpacity
                                style={{
                                    marginTop: 16,
                                    backgroundColor: '#0A84FF',
                                    paddingHorizontal: 20,
                                    paddingVertical: 10,
                                    borderRadius: 20,
                                }}
                                onPress={() => fetchMedia(1, true)}
                                activeOpacity={0.8}
                            >
                                <Text style={{ color: '#ffffff', fontSize: 13, fontWeight: '600' }}>
                                    Muat Ulang dari Google Drive
                                </Text>
                            </TouchableOpacity>
                        </View>
                    }
                />
            )}

            {/* Multi-Select Floating 2-Row Glass Action Bar (All 5 options always visible & never cut off!) */}
            {isSelectMode && (
                <View style={[styles.floatingSelectBar, { bottom: Math.max(insets.bottom, 16) + 64 }]}>
                    <View style={styles.floatingSelectHeaderRow}>
                        <TouchableOpacity
                            style={styles.selectToggleBtn}
                            onPress={handleToggleSelectAll}
                            activeOpacity={0.7}
                            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        >
                            <Text style={styles.selectToggleText}>
                                {selectedIds.length === displayedItems.length && displayedItems.length > 0
                                    ? 'Batal Semua'
                                    : 'Pilih Semua'}
                            </Text>
                        </TouchableOpacity>

                        <Text style={styles.selectCountText}>
                            {batchDeleting ? 'Menghapus...' : `${selectedIds.length} Dipilih`}
                        </Text>

                        <TouchableOpacity
                            style={styles.barDoneBtn}
                            onPress={() => {
                                setIsSelectMode(false);
                                setSelectedIds([]);
                            }}
                            activeOpacity={0.7}
                            hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        >
                            <Text style={styles.barDoneText}>Selesai</Text>
                        </TouchableOpacity>
                    </View>

                    {selectedIds.length > 0 && (
                        <View style={styles.floatingSelectActionsRow}>
                            <TouchableOpacity
                                style={styles.barActionItem}
                                onPress={handleExportSelectedToPhoneGallery}
                                disabled={batchDeleting}
                                activeOpacity={0.7}
                            >
                                <SFSymbol name="photo.on.rectangle" size={18} color="#0A84FF" />
                                <Text style={[styles.barActionLabel, { color: '#0A84FF' }]} numberOfLines={1}>Galeri HP</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={styles.barActionItem}
                                onPress={handleCacheSelectedToAppVault}
                                disabled={batchDeleting}
                                activeOpacity={0.7}
                            >
                                <SFSymbol name="bolt.fill" size={18} color="#30D158" />
                                <Text style={[styles.barActionLabel, { color: '#30D158' }]} numberOfLines={1}>Offline</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={styles.barActionItem}
                                onPress={() => setAlbumPickerVisible(true)}
                                disabled={batchDeleting}
                                activeOpacity={0.7}
                            >
                                <SFSymbol name="folder" size={18} color="#0A84FF" />
                                <Text style={[styles.barActionLabel, { color: '#0A84FF' }]} numberOfLines={1}>Album</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={styles.barActionItem}
                                onPress={handleLockSelectedToVault}
                                disabled={batchDeleting}
                                activeOpacity={0.7}
                            >
                                <SFSymbol name="lock.fill" size={18} color="#FF9F0A" />
                                <Text style={[styles.barActionLabel, { color: '#FF9F0A' }]} numberOfLines={1}>Kunci</Text>
                            </TouchableOpacity>

                            <TouchableOpacity
                                style={[styles.barActionItem, { backgroundColor: 'rgba(255, 69, 58, 0.14)' }]}
                                onPress={handleBatchDelete}
                                disabled={batchDeleting}
                                activeOpacity={0.7}
                            >
                                {batchDeleting ? (
                                    <ActivityIndicator size="small" color="#FF453A" />
                                ) : (
                                    <SFSymbol name="trash" size={18} color="#FF453A" />
                                )}
                                <Text style={[styles.barActionLabel, { color: '#FF453A' }]} numberOfLines={1}>Hapus</Text>
                            </TouchableOpacity>
                        </View>
                    )}
                </View>
            )}

            {/* Apple Photos Docked Bottom Progress Bar on Home */}
            {syncBarVisible && (
                <Animated.View
                    style={[
                        styles.homeSyncBarOuter,
                        {
                            bottom: isSelectMode ? (Math.max(insets.bottom, 16) + 120) : (Math.max(insets.bottom, 12) + 58),
                            opacity: homeSyncAnim,
                            transform: [
                                {
                                    translateY: homeSyncAnim.interpolate({
                                        inputRange: [0, 1],
                                        outputRange: [18, 0],
                                    }),
                                },
                            ],
                        },
                    ]}
                    pointerEvents="box-none"
                >
                    <TouchableOpacity
                        style={styles.homeSyncBarCard}
                        activeOpacity={0.88}
                        onPress={() => setSyncModalVisible(true)}
                    >
                        <BlurView tint="dark" intensity={90} style={StyleSheet.absoluteFill} />
                        <View style={styles.homeSyncBarInner}>
                            <View style={styles.homeSyncIconWrap}>
                                {syncState.isPaused ? (
                                    <SFSymbol name="exclamationmark.triangle.fill" size={17} color="#FF9F0A" />
                                ) : !syncState.isSyncing && (syncState.successCount > 0 || syncState.failCount > 0) ? (
                                    syncState.failCount > 0 && syncState.successCount === 0 ? (
                                        <SFSymbol name="xmark.circle.fill" size={17} color="#FF453A" />
                                    ) : syncState.failCount > 0 ? (
                                        <SFSymbol name="exclamationmark.triangle.fill" size={17} color="#FF9F0A" />
                                    ) : (
                                        <SFSymbol name="checkmark.circle.fill" size={17} color="#30D158" />
                                    )
                                ) : (
                                    <ActivityIndicator size="small" color="#0A84FF" />
                                )}
                            </View>

                            <View style={styles.homeSyncInfo}>
                                <View style={styles.homeSyncTitleRow}>
                                    <Text style={styles.homeSyncTitle} numberOfLines={1}>
                                        {syncState.isPaused
                                            ? 'Sinkronisasi Dijeda'
                                            : !syncState.isSyncing
                                                ? (syncState.failCount > 0 && syncState.successCount === 0
                                                    ? `Gagal mengunggah ${syncState.failCount} berkas`
                                                    : syncState.failCount > 0
                                                        ? `${syncState.successCount || 0} sukses, ${syncState.failCount} gagal`
                                                        : `${syncState.successCount} berkas berhasil tersimpan`)
                                                : syncState.phase === 'local_encrypt'
                                                    ? `Enkripsi Lokal (${syncState.current}/${syncState.total})`
                                                    : syncState.phase === 'cloud_pull'
                                                        ? `Mengunduh dari Drive (${syncState.current}/${syncState.total})`
                                                        : `Backup ke Drive (${syncState.current}/${syncState.total})`}
                                    </Text>
                                    <Text style={[
                                        styles.homeSyncPercentText,
                                        syncState.isPaused && { color: '#FF9F0A' },
                                        !syncState.isSyncing && syncState.successCount > 0 && { color: '#30D158' },
                                    ]}>
                                        {syncState.isPaused ? 'Dijeda' : !syncState.isSyncing ? 'Selesai' : `${syncState.percentage || 0}%`}
                                    </Text>
                                </View>

                                {syncState.isSyncing && (
                                    <Text style={styles.homeSyncSubtitle} numberOfLines={1}>
                                        {syncState.currentFilename || 'Mengunggah berkas ke server...'}
                                    </Text>
                                )}

                                <View style={styles.homeSyncTrack}>
                                    <Animated.View
                                        style={[
                                            styles.homeSyncFill,
                                            {
                                                width: homeProgressAnim.interpolate({
                                                    inputRange: [0, 100],
                                                    outputRange: ['0%', '100%'],
                                                }),
                                                backgroundColor: syncState.isPaused
                                                    ? '#FF9F0A'
                                                    : (!syncState.isSyncing && syncState.failCount > 0 && syncState.successCount === 0)
                                                        ? '#FF453A'
                                                        : (!syncState.isSyncing && syncState.successCount > 0)
                                                            ? '#30D158'
                                                            : '#0A84FF',
                                            },
                                        ]}
                                    />
                                </View>
                            </View>

                            <View style={styles.homeSyncChevron}>
                                <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                            </View>
                        </View>
                    </TouchableOpacity>
                </Animated.View>
            )}

            {/* Full-Screen Apple Photos Lightbox */}
            <PhotoViewerModal
                visible={viewerVisible}
                items={displayedItems}
                initialIndex={selectedIdx}
                onClose={() => setViewerVisible(false)}
                onMediaUpdated={(updated) => {
                    setMediaItems((prev) =>
                        prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m))
                    );
                }}
                onMediaDeleted={(deletedId) => {
                    setMediaItems((prev) => prev.filter((m) => m.id !== deletedId));
                }}
            />

            {/* Isolated Vault Sync Modal */}
            <VaultSyncModal
                visible={syncModalVisible}
                onClose={() => setSyncModalVisible(false)}
                onSyncCompleted={() => fetchMedia(1, true)}
            />

            {/* 4-Layer Security & Passcode Settings Modal */}
            <SecuritySettingsModal
                visible={securityModalVisible}
                onClose={() => setSecurityModalVisible(false)}
            />

            {/* Batch Move / Copy to Album Modal */}
            <AlbumPickerModal
                visible={albumPickerVisible}
                mediaIds={selectedIds}
                onClose={() => setAlbumPickerVisible(false)}
                onSuccess={() => {
                    setSelectedIds([]);
                    setIsSelectMode(false);
                    fetchMedia(1, true);
                }}
            />

            {/* Web-Style Upload Media Modal (WebP HD Conversion) */}
            <UploadMediaModal
                visible={uploadModalVisible}
                currentAlbum={activeAlbum}
                onClose={() => setUploadModalVisible(false)}
                onSuccess={() => {
                    fetchMedia(1, true);
                }}
            />

            {/* Local Offline Vault Sync Modal */}
            <LocalOfflineSyncModal
                visible={offlineSyncModalVisible}
                onClose={() => setOfflineSyncModalVisible(false)}
                totalMediaCount={stats?.total || mediaItems.length}
                targetAlbum={activeAlbum}
                onSyncFinished={() => {
                    setLocalVaultVer((v) => v + 1);
                }}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#000000',
    },
    header: {
        paddingTop: Platform.OS === 'ios' ? 52 : 46,
        paddingBottom: 10,
        paddingHorizontal: 16,
        backgroundColor: '#000000',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: 'rgba(255, 255, 255, 0.12)',
    },
    headerTopRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 2,
    },
    headerSubRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 8,
        minHeight: 30,
    },
    headerLibraryWrap: {
        width: '100%',
    },
    headerAlbumWrap: {
        width: '100%',
    },
    headerTitle: {
        fontSize: SCREEN_WIDTH < 380 ? 25 : 28,
        fontWeight: '700',
        color: '#ffffff',
        letterSpacing: -0.5,
        flex: 1,
        marginRight: 8,
    },
    headerSubtitle: {
        fontSize: 12,
        color: '#8E8E93',
        fontWeight: '400',
        flex: 1,
        marginRight: 8,
    },
    headerRightActions: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    headerUtilityCluster: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    selectBtn: {
        paddingVertical: 5,
        paddingHorizontal: 4,
    },
    selectBtnText: {
        color: '#0A84FF',
        fontWeight: '600',
        fontSize: 16,
        letterSpacing: -0.3,
    },
    albumActionPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 12,
        backgroundColor: 'rgba(10, 132, 255, 0.14)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(10, 132, 255, 0.25)',
    },
    albumActionText: {
        color: '#0A84FF',
        fontSize: 11,
        fontWeight: '600',
    },
    albumDownloadHeaderBtn: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: 'rgba(10, 132, 255, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 6,
    },
    uploadPlusBtn: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    syncHeaderBtn: {
        width: 30,
        height: 30,
        borderRadius: 15,
        backgroundColor: 'rgba(10, 132, 255, 0.14)',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(10, 132, 255, 0.25)',
    },
    syncBadge: {
        position: 'absolute',
        top: -4,
        right: -4,
        backgroundColor: '#30D158',
        borderRadius: 9,
        minWidth: 18,
        height: 18,
        paddingHorizontal: 4,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1.5,
        borderColor: '#000000',
    },
    syncBadgeText: {
        color: '#ffffff',
        fontSize: 10,
        fontWeight: '700',
    },
    segmentedFilterContainer: {
        flexDirection: 'row',
        backgroundColor: 'rgba(118, 118, 128, 0.24)',
        borderRadius: 9,
        padding: 2,
        marginTop: 4,
    },
    segmentedTab: {
        flex: 1,
        paddingVertical: 5,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 7,
    },
    segmentedTabActive: {
        backgroundColor: 'rgba(255, 255, 255, 0.18)',
    },
    segmentedLabel: {
        color: '#8E8E93',
        fontSize: 12,
        fontWeight: '500',
        letterSpacing: -0.2,
    },
    segmentedLabelActive: {
        color: '#ffffff',
        fontWeight: '600',
    },
    downloadAllBanner: {
        marginTop: 8,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: 'rgba(10, 132, 255, 0.14)',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(10, 132, 255, 0.35)',
        borderRadius: 12,
        paddingHorizontal: 12,
        paddingVertical: 9,
    },
    downloadAllLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 10,
    },
    downloadAllTitle: {
        color: '#ffffff',
        fontSize: 12.5,
        fontWeight: '600',
    },
    downloadAllSub: {
        color: '#8E8E93',
        fontSize: 11,
        marginTop: 1,
    },
    downloadAllAction: {
        color: '#0A84FF',
        fontSize: 12.5,
        fontWeight: '700',
    },
    listContent: {
        paddingBottom: 140,
    },
    gridItem: {
        width: ITEM_SIZE,
        height: ITEM_SIZE,
        marginRight: ITEM_MARGIN,
        marginBottom: ITEM_MARGIN,
        position: 'relative',
        backgroundColor: '#121214',
    },
    selectedOverlay: {
        ...StyleSheet.absoluteFillObject,
        backgroundColor: 'rgba(10, 132, 255, 0.22)',
        borderWidth: 2.5,
        borderColor: '#0A84FF',
        zIndex: 2,
    },
    itemImage: {
        width: '100%',
        height: '100%',
    },
    videoBadge: {
        position: 'absolute',
        bottom: 5,
        left: 5,
        backgroundColor: 'rgba(0, 0, 0, 0.65)',
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
    },
    videoBadgeText: {
        color: '#ffffff',
        fontSize: 10,
        fontWeight: '600',
        letterSpacing: -0.2,
    },
    favBadge: {
        position: 'absolute',
        bottom: 5,
        right: 5,
        backgroundColor: 'rgba(0, 0, 0, 0.45)',
        borderRadius: 10,
        padding: 3,
    },
    cloudBadge: {
        position: 'absolute',
        top: 5,
        left: 5,
        backgroundColor: 'rgba(0, 0, 0, 0.56)',
        borderRadius: 6,
        paddingHorizontal: 4,
        paddingVertical: 2,
    },
    pendingBackupBadge: {
        position: 'absolute',
        top: 5,
        left: 5,
        backgroundColor: 'rgba(28, 22, 8, 0.78)',
        borderRadius: 6,
        paddingHorizontal: 4,
        paddingVertical: 2,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 159, 10, 0.55)',
    },
    backedUpBadge: {
        position: 'absolute',
        top: 5,
        left: 5,
        backgroundColor: 'rgba(0, 0, 0, 0.44)',
        borderRadius: 6,
        paddingHorizontal: 4,
        paddingVertical: 2,
    },
    checkCircle: {
        position: 'absolute',
        top: 6,
        right: 6,
        width: 22,
        height: 22,
        borderRadius: 11,
        borderWidth: 1.8,
        borderColor: '#ffffff',
        backgroundColor: 'rgba(0,0,0,0.35)',
        alignItems: 'center',
        justifyContent: 'center',
    },
    checkCircleActive: {
        backgroundColor: '#0A84FF',
        borderColor: '#0A84FF',
    },
    centerLoader: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    loadingText: {
        color: '#8E8E93',
        marginTop: 10,
        fontSize: 13,
    },
    emptyWrap: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 120,
        paddingHorizontal: 30,
    },
    emptyTitle: {
        color: '#ffffff',
        fontSize: 18,
        fontWeight: '700',
        marginTop: 16,
        marginBottom: 6,
        letterSpacing: -0.3,
    },
    emptyDesc: {
        color: '#8E8E93',
        fontSize: 13,
        textAlign: 'center',
        lineHeight: 18,
    },
    floatingSelectBar: {
        position: 'absolute',
        alignSelf: 'center',
        width: '94%',
        backgroundColor: 'rgba(24, 24, 30, 0.97)',
        borderRadius: 20,
        paddingVertical: 10,
        paddingHorizontal: 12,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.16)',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.55,
        shadowRadius: 14,
        elevation: 14,
        zIndex: 999,
    },
    floatingSelectHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    floatingSelectActionsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginTop: 10,
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: 'rgba(255, 255, 255, 0.12)',
        gap: 6,
    },
    barActionItem: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 8,
        paddingHorizontal: 4,
        borderRadius: 12,
        backgroundColor: 'rgba(255, 255, 255, 0.06)',
        gap: 4,
    },
    barActionLabel: {
        fontSize: 10.5,
        fontWeight: '600',
    },
    floatingBarLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    selectToggleBtn: {
        paddingVertical: 4,
        paddingHorizontal: 8,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        borderRadius: 8,
    },
    selectToggleText: {
        color: '#0A84FF',
        fontSize: 12,
        fontWeight: '600',
    },
    selectCountText: {
        color: '#ffffff',
        fontWeight: '600',
        fontSize: 13,
    },
    albumBackBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 6,
        paddingRight: 6,
    },
    albumBackText: {
        color: '#0A84FF',
        fontSize: 17,
        fontWeight: '500',
        marginLeft: 2,
    },
    albumHeaderCenter: {
        flex: 1,
        marginHorizontal: 8,
    },
    albumHeaderTitle: {
        fontSize: 22,
        fontWeight: '700',
        color: '#ffffff',
        letterSpacing: -0.4,
    },
    floatingBarRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    barActionBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingVertical: 5,
        paddingHorizontal: 8,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        borderRadius: 8,
    },
    barActionText: {
        fontWeight: '600',
        fontSize: 12,
    },
    barDoneBtn: {
        paddingVertical: 5,
        paddingHorizontal: 10,
        backgroundColor: '#0A84FF',
        borderRadius: 8,
    },
    barDoneText: {
        color: '#ffffff',
        fontWeight: '700',
        fontSize: 12,
    },
    autoSyncPillOuter: {
        position: 'absolute',
        top: Platform.OS === 'ios' ? 56 : 46,
        alignSelf: 'center',
        zIndex: 9999,
        borderRadius: 20,
        overflow: 'hidden',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 255, 255, 0.2)',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.35,
        shadowRadius: 10,
        elevation: 10,
    },
    autoSyncPillInner: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 8,
        paddingHorizontal: 16,
        backgroundColor: Platform.OS === 'ios' ? 'transparent' : 'rgba(30, 30, 32, 0.94)',
    },
    autoSyncPillText: {
        color: '#ffffff',
        fontSize: 13,
        fontWeight: '600',
        letterSpacing: -0.2,
    },
    onlineStatusBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(48, 209, 88, 0.14)',
        borderRadius: 12,
        paddingHorizontal: 7,
        paddingVertical: 2,
        marginLeft: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(48, 209, 88, 0.35)',
    },
    offlineStatusBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(255, 159, 10, 0.14)',
        borderRadius: 12,
        paddingHorizontal: 7,
        paddingVertical: 2,
        marginLeft: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 159, 10, 0.35)',
    },
    statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        marginRight: 5,
    },
    statusBadgeText: {
        fontSize: 11,
        fontWeight: '600',
    },
    offlineFooterText: {
        color: '#8E8E93',
        fontSize: 12,
        fontWeight: '500',
    },
    appleFooterCountText: {
        color: '#ffffff',
        fontSize: 15,
        fontWeight: '600',
        letterSpacing: -0.2,
        marginBottom: 6,
    },
    appleFooterSyncWrap: {
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    appleFooterSyncText: {
        color: '#8E8E93',
        fontSize: 12,
        fontWeight: '500',
    },
    appleFooterMiniTrack: {
        width: '100%',
        maxWidth: 200,
        height: 3,
        backgroundColor: 'rgba(255, 255, 255, 0.15)',
        borderRadius: 1.5,
        overflow: 'hidden',
    },
    appleFooterMiniFill: {
        height: '100%',
        backgroundColor: '#0A84FF',
        borderRadius: 1.5,
    },
    homeSyncBarOuter: {
        position: 'absolute',
        left: 0,
        right: 0,
        alignItems: 'center',
        paddingHorizontal: 16,
        zIndex: 9999,
        elevation: 10,
    },
    homeSyncBarCard: {
        width: '100%',
        maxWidth: SCREEN_WIDTH - 24,
        borderRadius: 20,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.18)',
        backgroundColor: Platform.OS === 'android' ? 'rgba(18, 18, 22, 0.95)' : 'transparent',
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.5,
        shadowRadius: 12,
        elevation: 10,
    },
    homeSyncBarInner: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 10,
        paddingHorizontal: 14,
    },
    homeSyncIconWrap: {
        width: 32,
        height: 32,
        borderRadius: 16,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 10,
    },
    homeSyncInfo: {
        flex: 1,
        marginRight: 8,
    },
    homeSyncTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 2,
    },
    homeSyncTitle: {
        color: '#ffffff',
        fontSize: 13,
        fontWeight: '700',
        letterSpacing: -0.2,
        flex: 1,
        marginRight: 6,
    },
    homeSyncPercentText: {
        color: '#0A84FF',
        fontSize: 12,
        fontWeight: '700',
    },
    homeSyncSubtitle: {
        color: '#8E8E93',
        fontSize: 11,
        fontWeight: '500',
        marginBottom: 5,
    },
    homeSyncTrack: {
        width: '100%',
        height: 4,
        backgroundColor: 'rgba(255, 255, 255, 0.15)',
        borderRadius: 2,
        overflow: 'hidden',
    },
    homeSyncFill: {
        height: '100%',
        borderRadius: 2,
    },
    homeSyncChevron: {
        marginLeft: 4,
    },
});
