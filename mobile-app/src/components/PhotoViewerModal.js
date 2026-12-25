import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
    View,
    Text,
    StyleSheet,
    Modal,
    TouchableOpacity,
    Image,
    Dimensions,
    Alert,
    Share,
    StatusBar,
    PanResponder,
    Platform,
    Animated,
    Pressable,
    LayoutAnimation,
    TextInput,
    KeyboardAvoidingView,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { THEME } from '../constants/theme';
import Filmstrip from './Filmstrip';
import AppleDock from './AppleDock';
import InfoSheet from './InfoSheet';
import { ApiService } from '../services/api';
import SecureImage from './SecureImage';
import VideoPlayerView from './VideoPlayerView';
import AlbumPickerModal from './AlbumPickerModal';

import SFSymbol from './SFSymbol';
import { BlurView } from 'expo-blur';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { MediaUrlHelper } from '../services/mediaUrl';
import { LocalVaultService } from '../services/localVaultService';
import { DeviceGalleryService } from '../services/deviceGalleryService';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('screen');

class VideoErrorBoundary extends React.Component {
    constructor(props) {
        super(props);
        this.state = { hasError: false, error: null };
    }
    static getDerivedStateFromError(error) {
        return { hasError: true, error };
    }
    componentDidCatch(err, info) {
        console.warn('VideoPlayer error caught:', err, info);
    }
    componentDidUpdate(prevProps) {
        if (prevProps.mediaId !== this.props.mediaId && this.state.hasError) {
            this.setState({ hasError: false, error: null });
        }
    }
    handleRetry = () => {
        this.setState({ hasError: false, error: null });
    };
    render() {
        if (this.state.hasError) {
            return (
                <View style={{ flex: 1, width: '100%', height: '100%', justifyContent: 'center', alignItems: 'center' }}>
                    {this.props.fallback || null}
                    <TouchableOpacity
                        onPress={this.handleRetry}
                        activeOpacity={0.8}
                        style={{
                            position: 'absolute',
                            backgroundColor: 'rgba(20, 20, 24, 0.88)',
                            paddingHorizontal: 20,
                            paddingVertical: 12,
                            borderRadius: 24,
                            flexDirection: 'row',
                            alignItems: 'center',
                            borderWidth: 1,
                            borderColor: 'rgba(255, 255, 255, 0.25)',
                            shadowColor: '#000000',
                            shadowOffset: { width: 0, height: 4 },
                            shadowOpacity: 0.5,
                            shadowRadius: 8,
                            elevation: 8,
                        }}
                    >
                        <SFSymbol name="arrow.clockwise" size={16} color="#0A84FF" style={{ marginRight: 8 }} />
                        <Text style={{ color: '#ffffff', fontWeight: '600', fontSize: 14 }}>Muat Ulang Video</Text>
                    </TouchableOpacity>
                </View>
            );
        }
        return this.props.children;
    }
}

export default function PhotoViewerModal({
    visible,
    items,
    initialIndex,
    onClose,
    onMediaUpdated,
    onMediaDeleted,
}) {
    const insets = useSafeAreaInsets();
    const [currentIndex, setCurrentIndex] = useState(initialIndex || 0);
    const [chromeVisible, setChromeVisible] = useState(true);
    const [infoVisible, setInfoVisible] = useState(false);
    const [albumModalVisible, setAlbumModalVisible] = useState(false);
    const [renameModalVisible, setRenameModalVisible] = useState(false);
    const [renameInput, setRenameInput] = useState('');
    const [downloading, setDownloading] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [videoMenuVisible, setVideoMenuVisible] = useState(false);
    const [saveMenuVisible, setSaveMenuVisible] = useState(false);
    const [filmstripMinimized, setFilmstripMinimized] = useState(false);

    const toggleChrome = useCallback(() => {
        setChromeVisible((prev) => !prev);
    }, []);

    // Video-mode action sheet (cross-platform Modal so all 6 actions work on Android — Android Alert only shows 3 buttons!)
    const handleVideoActions = useCallback(() => {
        setVideoMenuVisible(true);
    }, []);

    // Animated 2D vector for smooth swipe gestures (slide X to browse, slide Y to dismiss)
    const pan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;

    // Smooth Pinch-to-Zoom (1x–5x) & Double-Tap Zoom (1x ↔ 2.5x) state
    const zoomScale = useRef(new Animated.Value(1)).current;
    const zoomPan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
    const zoomScaleValRef = useRef(1);
    const zoomPanValRef = useRef({ x: 0, y: 0 });
    const isPinchingRef = useRef(false);
    const initialPinchDistRef = useRef(0);
    const initialPinchScaleRef = useRef(1);
    const panStartOffsetRef = useRef({ x: 0, y: 0 });
    const lastTapTimeRef = useRef(0);
    const singleTapTimerRef = useRef(null);

    const resetZoom = useCallback((animated = false) => {
        zoomScaleValRef.current = 1;
        zoomPanValRef.current = { x: 0, y: 0 };
        isPinchingRef.current = false;
        if (animated) {
            Animated.parallel([
                Animated.spring(zoomScale, { toValue: 1, friction: 8, tension: 70, useNativeDriver: true }),
                Animated.spring(zoomPan, { toValue: { x: 0, y: 0 }, friction: 8, tension: 70, useNativeDriver: true }),
            ]).start();
        } else {
            zoomScale.setValue(1);
            zoomPan.setValue({ x: 0, y: 0 });
        }
    }, [zoomScale, zoomPan]);

    const toggleDoubleTapZoom = useCallback(() => {
        if (isCurrentVideoRef.current) return;
        if (zoomScaleValRef.current > 1.15) {
            resetZoom(true);
        } else {
            zoomScaleValRef.current = 2.5;
            zoomPanValRef.current = { x: 0, y: 0 };
            Animated.parallel([
                Animated.spring(zoomScale, { toValue: 2.5, friction: 8, tension: 70, useNativeDriver: true }),
                Animated.spring(zoomPan, { toValue: { x: 0, y: 0 }, friction: 8, tension: 70, useNativeDriver: true }),
            ]).start();
        }
    }, [resetZoom, zoomScale, zoomPan]);

    // Stable references to prevent stale closures inside PanResponder
    const currentIndexRef = useRef(currentIndex);
    const itemsRef = useRef(items);
    const onCloseRef = useRef(onClose);

    useEffect(() => {
        currentIndexRef.current = currentIndex;
        resetZoom(false);
    }, [currentIndex, resetZoom]);

    useEffect(() => {
        itemsRef.current = items;
    }, [items]);

    useEffect(() => {
        onCloseRef.current = onClose;
    }, [onClose]);

    useEffect(() => {
        if (visible) {
            setCurrentIndex(initialIndex || 0);
            setChromeVisible(true);
            setInfoVisible(false);
            setAlbumModalVisible(false);
            setDownloading(false);
            pan.setOffset({ x: 0, y: 0 });
            pan.setValue({ x: 0, y: 0 });
        }
    }, [visible, initialIndex]);

    // Keep currentIndex pinned to the same media item if items array refreshes during background backup
    const activeItemIdRef = useRef(null);
    useEffect(() => {
        const cur = items && items[currentIndex];
        if (cur) {
            activeItemIdRef.current = cur.local_media_id || cur.id;
        }
    }, [currentIndex, items]);

    useEffect(() => {
        if (!visible || !activeItemIdRef.current || !Array.isArray(items) || items.length === 0) return;
        const cur = items[currentIndex];
        const curKey = cur ? (cur.local_media_id || cur.id) : null;
        if (curKey !== activeItemIdRef.current) {
            const foundIdx = items.findIndex((it) => (it.local_media_id || it.id) === activeItemIdRef.current || String(it.id) === String(activeItemIdRef.current));
            if (foundIdx >= 0 && foundIdx !== currentIndex) {
                setCurrentIndex(foundIdx);
            }
        }
    }, [items, visible]);

    const activeItem = items && items[currentIndex] ? items[currentIndex] : null;
    const isCurrentVideo = Boolean(
        activeItem &&
        (activeItem.type === 'video' ||
            (activeItem.mime_type && activeItem.mime_type.toLowerCase().includes('video')) ||
            (typeof activeItem.filename === 'string' && /\.(mp4|mov|m4v|webm|3gp|mkv)$/i.test(activeItem.filename)) ||
            (typeof activeItem.title === 'string' && /\.(mp4|mov|m4v|webm|3gp|mkv)$/i.test(activeItem.title)) ||
            (typeof activeItem.stream_url === 'string' && /\.(mp4|mov|m4v|webm|3gp|mkv)($|\?)/i.test(activeItem.stream_url)))
    );

    const isCurrentVideoRef = useRef(isCurrentVideo);
    useEffect(() => {
        isCurrentVideoRef.current = isCurrentVideo;
    }, [isCurrentVideo]);

    const hasActiveLocalVault = activeItem ? LocalVaultService.hasLocalMedia(activeItem) : false;
    const activeLocalThumbUri = activeItem ? (LocalVaultService.getLocalThumbUri(activeItem) || activeItem.thumbnail_url || null) : null;

    // Auto-cache full photo to local vault in background when viewing a cloud-only Drive item
    useEffect(() => {
        if (visible && activeItem && !hasActiveLocalVault && !isCurrentVideo) {
            LocalVaultService.cacheMediaFromCloud(activeItem);
        }
    }, [visible, activeItem, hasActiveLocalVault, isCurrentVideo]);

    // PanResponder for smooth sliding gestures:
    // - Slide Left / Right: Navigate to Next / Prev item (for photos)
    // - Slide Up / Down: Dismiss / Exit viewer (for both photos and videos)
    const panResponder = useRef(
        PanResponder.create({
            onStartShouldSetPanResponder: () => false,
            onStartShouldSetPanResponderCapture: () => false,
            onMoveShouldSetPanResponder: (evt, gestureState) => {
                const touches = evt?.nativeEvent?.touches || [];
                // Always capture 2-finger pinch-to-zoom on photos
                if (!isCurrentVideoRef.current && touches.length >= 2) {
                    return true;
                }
                const { dx, dy } = gestureState;
                // When zoomed in, capture 1-finger panning immediately
                if (!isCurrentVideoRef.current && zoomScaleValRef.current > 1.05) {
                    return Math.abs(dx) > 4 || Math.abs(dy) > 4;
                }
                const pageY = evt?.nativeEvent?.pageY || 0;
                if (isCurrentVideoRef.current && pageY > SCREEN_HEIGHT - 220) {
                    return Math.abs(dy) > 28 && Math.abs(dy) > Math.abs(dx) * 1.8;
                }
                const isHorizontal = Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 0.8;
                const isVertical = Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx) * 0.8;
                return isHorizontal || isVertical;
            },
            onMoveShouldSetPanResponderCapture: (evt, gestureState) => {
                const touches = evt?.nativeEvent?.touches || [];
                if (!isCurrentVideoRef.current && touches.length >= 2) {
                    return true;
                }
                const { dx, dy } = gestureState;
                if (!isCurrentVideoRef.current && zoomScaleValRef.current > 1.05) {
                    return Math.abs(dx) > 6 || Math.abs(dy) > 6;
                }
                const pageY = evt?.nativeEvent?.pageY || 0;
                if (isCurrentVideoRef.current && pageY > SCREEN_HEIGHT - 220) {
                    return Math.abs(dy) > 28 && Math.abs(dy) > Math.abs(dx) * 1.8;
                }
                const isHorizontal = Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 0.8;
                const isVertical = Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx) * 0.8;
                return isHorizontal || isVertical;
            },
            onPanResponderGrant: (evt) => {
                const touches = evt?.nativeEvent?.touches || [];
                if (!isCurrentVideoRef.current && touches.length >= 2) {
                    const [t1, t2] = touches;
                    initialPinchDistRef.current = Math.hypot(t1.pageX - t2.pageX, t1.pageY - t2.pageY) || 1;
                    initialPinchScaleRef.current = zoomScaleValRef.current;
                    isPinchingRef.current = true;
                } else {
                    isPinchingRef.current = false;
                    panStartOffsetRef.current = { ...zoomPanValRef.current };
                    pan.setOffset({ x: 0, y: 0 });
                    pan.setValue({ x: 0, y: 0 });
                }
            },
            onPanResponderMove: (evt, gestureState) => {
                const touches = evt?.nativeEvent?.touches || [];
                // 1. Two-finger Pinch-to-Zoom (1x -> 5x)
                if (!isCurrentVideoRef.current && touches.length >= 2) {
                    const [t1, t2] = touches;
                    const dist = Math.hypot(t1.pageX - t2.pageX, t1.pageY - t2.pageY);
                    if (!isPinchingRef.current || initialPinchDistRef.current <= 0) {
                        isPinchingRef.current = true;
                        initialPinchDistRef.current = dist || 1;
                        initialPinchScaleRef.current = zoomScaleValRef.current;
                        return;
                    }
                    const nextScale = Math.max(1, Math.min(5, initialPinchScaleRef.current * (dist / initialPinchDistRef.current)));
                    zoomScaleValRef.current = nextScale;
                    zoomScale.setValue(nextScale);
                    return;
                }

                // 2. Single-finger pan while zoomed in
                if (!isCurrentVideoRef.current && zoomScaleValRef.current > 1.05) {
                    const scale = zoomScaleValRef.current;
                    const maxX = (SCREEN_WIDTH * (scale - 1)) / 2;
                    const maxY = (SCREEN_HEIGHT * (scale - 1)) / 2;
                    const nextX = Math.max(-maxX, Math.min(maxX, panStartOffsetRef.current.x + gestureState.dx));
                    const nextY = Math.max(-maxY, Math.min(maxY, panStartOffsetRef.current.y + gestureState.dy));
                    zoomPanValRef.current = { x: nextX, y: nextY };
                    zoomPan.setValue({ x: nextX, y: nextY });
                    return;
                }

                // 3. Normal 1x swipe browse / vertical dismiss
                const { dx, dy } = gestureState;
                if (Math.abs(dy) > Math.abs(dx) * 0.9) {
                    pan.setValue({ x: 0, y: dy });
                } else {
                    pan.setValue({ x: dx * 0.8, y: 0 });
                }
            },
            onPanResponderRelease: (evt, gestureState) => {
                if (isPinchingRef.current) {
                    isPinchingRef.current = false;
                    if (zoomScaleValRef.current < 1.08) {
                        resetZoom(true);
                    }
                    return;
                }

                if (!isCurrentVideoRef.current && zoomScaleValRef.current > 1.05) {
                    // Stay zoomed in — do not swipe-dismiss or navigate while examining zoomed details
                    return;
                }

                pan.flattenOffset();
                const { dx, dy, vx, vy } = gestureState;
                const curIdx = currentIndexRef.current;
                const allItems = itemsRef.current || [];

                // 1. Vertical Swipe: Slide UP or DOWN to dismiss
                const isVerticalSwipe =
                    (Math.abs(dy) > 50 || Math.abs(vy) > 0.35) &&
                    Math.abs(dy) > Math.abs(dx) * 0.9;

                if (isVerticalSwipe) {
                    Animated.timing(pan, {
                        toValue: { x: 0, y: dy > 0 ? SCREEN_HEIGHT : -SCREEN_HEIGHT },
                        duration: 160,
                        useNativeDriver: true,
                    }).start(() => {
                        pan.setOffset({ x: 0, y: 0 });
                        pan.setValue({ x: 0, y: 0 });
                        onCloseRef.current && onCloseRef.current();
                    });
                    return;
                }

                // 2. Horizontal Swipe: Slide LEFT (Next) or RIGHT (Prev)
                const isHorizontalSwipe =
                    (Math.abs(dx) > 30 || Math.abs(vx) > 0.3) &&
                    Math.abs(dx) > Math.abs(dy) * 0.9;

                if (isHorizontalSwipe) {
                    if (dx < 0 && curIdx < allItems.length - 1) {
                        Animated.timing(pan, {
                            toValue: { x: -SCREEN_WIDTH * 0.4, y: 0 },
                            duration: 100,
                            useNativeDriver: true,
                        }).start(() => {
                            setCurrentIndex(curIdx + 1);
                            pan.setValue({ x: SCREEN_WIDTH * 0.4, y: 0 });
                            Animated.spring(pan, {
                                toValue: { x: 0, y: 0 },
                                friction: 8,
                                tension: 65,
                                useNativeDriver: true,
                            }).start();
                        });
                        return;
                    } else if (dx > 0 && curIdx > 0) {
                        Animated.timing(pan, {
                            toValue: { x: SCREEN_WIDTH * 0.4, y: 0 },
                            duration: 100,
                            useNativeDriver: true,
                        }).start(() => {
                            setCurrentIndex(curIdx - 1);
                            pan.setValue({ x: -SCREEN_WIDTH * 0.4, y: 0 });
                            Animated.spring(pan, {
                                toValue: { x: 0, y: 0 },
                                friction: 8,
                                tension: 65,
                                useNativeDriver: true,
                            }).start();
                        });
                        return;
                    }
                }

                // 3. Fallback: Snap smoothly back to center
                Animated.spring(pan, {
                    toValue: { x: 0, y: 0 },
                    friction: 7,
                    tension: 50,
                    useNativeDriver: true,
                }).start();

                // 4. Tap handling (single tap = toggle chrome, double tap = 2.5x zoom)
                if (Math.abs(dx) < 8 && Math.abs(dy) < 8) {
                    toggleChrome();
                }
            },
            onPanResponderTerminate: () => {
                pan.flattenOffset();
                Animated.spring(pan, {
                    toValue: { x: 0, y: 0 },
                    friction: 7,
                    tension: 50,
                    useNativeDriver: true,
                }).start();
            },
        })
    ).current;

    const handleToggleFavorite = async () => {
        if (!activeItem) return;
        try {
            // 100% Offline-First Local Favorite + background Drive .meta sync
            const res = await LocalVaultService.toggleFavoriteLocal(activeItem);
            if (res.success) {
                activeItem.is_favorite = res.is_favorite;
                onMediaUpdated && onMediaUpdated({ ...activeItem, is_favorite: res.is_favorite });
            }
        } catch (e) {
            Alert.alert('Error', 'Gagal mengubah status favorit');
        }
    };

    const handleShareFile = async () => {
        if (!activeItem || downloading) return;
        setDownloading(true);
        try {
            let shareTargetUri = await LocalVaultService.getPlayableLocalUri(activeItem);
            if (!shareTargetUri && activeItem.drive_file_id) {
                await LocalVaultService.cacheMediaFromCloud(activeItem);
                shareTargetUri = await LocalVaultService.getPlayableLocalUri(activeItem);
            }
            const isVideo = Boolean(
                activeItem.type === 'video' ||
                (activeItem.mime_type && activeItem.mime_type.includes('video'))
            );
            const rawFilename = String(activeItem.original_filename || activeItem.title || `media_${activeItem.id}`).replace(/\.enc$/i, '');
            const ext = isVideo ? 'mp4' : 'jpg';
            const filename = rawFilename.includes('.') ? rawFilename : `${rawFilename}.${ext}`;
            const safeLocalName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');

            if (!shareTargetUri) {
                const rawUrl = activeItem.download_url || activeItem.stream_url;
                if (rawUrl) {
                    const downloadUrl = MediaUrlHelper.resolve(rawUrl);
                    const tempLocalUri = `${FileSystemLegacy.cacheDirectory}${Date.now()}_${safeLocalName}`;
                    const downloadRes = await FileSystemLegacy.downloadAsync(downloadUrl, tempLocalUri);
                    shareTargetUri = downloadRes.uri;
                } else {
                    throw new Error('Berkas belum tersedia secara lokal. Hubungkan ke Google Drive terlebih dahulu.');
                }
            }

            const isSharingAvailable = await Sharing.isAvailableAsync();
            if (isSharingAvailable) {
                await Sharing.shareAsync(shareTargetUri, {
                    mimeType: activeItem.mime_type || (isVideo ? 'video/mp4' : 'image/jpeg'),
                    dialogTitle: `Bagikan ${filename}`,
                    UTI: isVideo ? 'public.movie' : 'public.image',
                });
            }
        } catch (err) {
            Alert.alert('Gagal Membagikan', err?.message || 'Terjadi kesalahan saat membagikan berkas.');
        } finally {
            setDownloading(false);
        }
    };

    const handleShare = () => {
        handleShareFile();
    };

    const handleSaveToPublicGallery = async () => {
        if (!activeItem || downloading) return;
        setDownloading(true);
        try {
            const res = await DeviceGalleryService.saveToDeviceGallery(activeItem);
            if (res.success) {
                if (res.method === 'mediaLibrary') {
                    Alert.alert(
                        'Tersimpan di Galeri HP 🎉',
                        res.message || 'Foto/video berhasil disimpan ke Galeri HP Anda (Album: Lumina).'
                    );
                }
            } else {
                Alert.alert('Gagal Menyimpan', res.message || 'Tidak dapat menyimpan ke galeri HP.');
            }
        } catch (err) {
            Alert.alert('Gagal', err?.message || 'Terjadi kesalahan.');
        } finally {
            setDownloading(false);
        }
    };

    const handleSaveToAppCache = async () => {
        if (!activeItem || downloading) return;
        setDownloading(true);
        try {
            await LocalVaultService.cacheMediaFromCloud(activeItem);
            Alert.alert(
                'Tersimpan di Cache App ⚡',
                'Berkas berhasil disimpan ke memori internal aplikasi ini agar terbuka seketika tanpa loading. Berkas TIDAK akan muncul di Galeri umum HP Anda (tetap privat).'
            );
        } catch (err) {
            Alert.alert('Gagal', 'Terjadi kesalahan saat menyimpan cache.');
        } finally {
            setDownloading(false);
        }
    };

    const handleDownload = () => {
        if (!activeItem || downloading) return;
        setSaveMenuVisible(true);
    };

    const handleDelete = () => {
        if (!activeItem || deleting) return;

        const targetItem = activeItem;
        const doDelete = async (deleteFromDrive) => {
            setDeleting(true);
            try {
                await LocalVaultService.deleteLocalMedia(targetItem, { deleteFromDrive });
                onMediaDeleted && onMediaDeleted(targetItem.id);
                if (items.length <= 1) {
                    onClose();
                } else if (currentIndex >= items.length - 1) {
                    setCurrentIndex((prev) => Math.max(0, prev - 1));
                }
            } catch (e) {
                Alert.alert('Gagal', e?.message || 'Tidak dapat menghapus media');
            } finally {
                setDeleting(false);
            }
        };

        Alert.alert(
            'Hapus Media?',
            `Pilih tindakan untuk "${targetItem.title || targetItem.original_filename || 'media ini'}":`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Hapus di HP Saja',
                    onPress: () => doDelete(false),
                },
                {
                    text: 'Hapus Permanen (HP & Drive)',
                    style: 'destructive',
                    onPress: () => doDelete(true),
                },
            ]
        );
    };

    // Cross-platform Rename Prompt (works on BOTH Android & iOS!)
    const handleRenamePrompt = () => {
        if (!activeItem) return;
        setRenameInput(activeItem.title || '');
        setRenameModalVisible(true);
    };

    const handleSaveRename = async () => {
        if (!activeItem || !renameInput.trim()) return;
        const nextTitle = renameInput.trim();
        try {
            const res = await LocalVaultService.renameMediaLocal(activeItem, nextTitle);
            if (res.success) {
                activeItem.title = nextTitle;
                onMediaUpdated && onMediaUpdated({ ...activeItem, title: nextTitle });
                setRenameModalVisible(false);
            }
        } catch (e) {
            Alert.alert('Gagal', 'Tidak dapat mengganti nama media');
        }
    };

    const handlePhotoTap = () => {
        const now = Date.now();
        if (now - lastTapTimeRef.current < 280) {
            if (singleTapTimerRef.current) {
                clearTimeout(singleTapTimerRef.current);
                singleTapTimerRef.current = null;
            }
            lastTapTimeRef.current = 0;
            toggleDoubleTapZoom();
        } else {
            lastTapTimeRef.current = now;
            singleTapTimerRef.current = setTimeout(() => {
                singleTapTimerRef.current = null;
                toggleChrome();
            }, 260);
        }
    };

    const handleNavigatePrev = () => {
        if (currentIndex > 0) {
            pan.setValue({ x: 0, y: 0 });
            setCurrentIndex((prev) => Math.max(0, prev - 1));
        }
    };

    const handleNavigateNext = () => {
        if (items && currentIndex < items.length - 1) {
            pan.setValue({ x: 0, y: 0 });
            setCurrentIndex((prev) => Math.min(items.length - 1, prev + 1));
        }
    };

    if (!visible || !activeItem) return null;

    const bgOpacity = pan.y.interpolate({
        inputRange: [-SCREEN_HEIGHT * 0.45, 0, SCREEN_HEIGHT * 0.45],
        outputRange: [0.35, 1, 0.35],
        extrapolate: 'clamp',
    });

    return (
        <Modal
            visible={visible}
            animationType="fade"
            transparent={false}
            statusBarTranslucent
            onRequestClose={onClose}
        >
            <StatusBar barStyle="light-content" backgroundColor="#000000" />
            <Animated.View style={[styles.container, { opacity: bgOpacity }]}>
                {/* 1. Center Image / Video Viewport with Smooth Gesture Translation (Rendered FIRST as background) */}
                <Animated.View
                    style={[
                        styles.viewport,
                        {
                            transform: pan.getTranslateTransform(),
                        },
                    ]}
                    {...panResponder.panHandlers}
                >
                    {isCurrentVideo ? (
                        <VideoErrorBoundary
                            mediaId={activeItem.id}
                            fallback={
                                <SecureImage
                                    source={activeItem.thumbnail_url || activeItem.stream_url}
                                    style={styles.mainImage}
                                    resizeMode="contain"
                                />
                            }
                        >
                            <VideoPlayerView
                                key={activeItem.id}
                                item={activeItem}
                                isVisible={visible}
                                chromeVisible={chromeVisible}
                                insets={insets}
                                onToggleControls={toggleChrome}
                                onHideControls={() => setChromeVisible(false)}
                                onShowControls={() => setChromeVisible(true)}
                                onMoreActions={handleVideoActions}
                            />
                        </VideoErrorBoundary>
                    ) : (
                        <Pressable
                            style={styles.viewportPressable}
                            onPress={handlePhotoTap}
                        >
                            <Animated.View
                                style={[
                                    styles.viewportPressable,
                                    {
                                        transform: [
                                            { translateX: zoomPan.x },
                                            { translateY: zoomPan.y },
                                            { scale: zoomScale },
                                        ],
                                    },
                                ]}
                            >
                                {/* Base Layer: Instant 720px local/cloud thumbnail (0ms, eliminates black blank screen) */}
                                {Boolean(activeLocalThumbUri) && (
                                    <SecureImage
                                        key={`thumb-${activeItem.id}`}
                                        source={activeLocalThumbUri}
                                        mediaId={null}
                                        style={[styles.mainImage, styles.layerAbsolute]}
                                        resizeMode="contain"
                                        showLoader={false}
                                        preferFullResolution={false}
                                    />
                                )}

                                {/* Top Layer: 100% Full-resolution decrypted original image (razor-sharp up to 5x Pinch-to-Zoom!) */}
                                <SecureImage
                                    key={`full-${activeItem.local_media_id || activeItem.id}`}
                                    source={activeItem.stream_url || activeLocalThumbUri}
                                    fallbackSource={activeLocalThumbUri}
                                    placeholderSource={activeLocalThumbUri}
                                    mediaId={activeItem}
                                    style={[
                                        styles.mainImage,
                                        styles.layerAbsolute,
                                        { backgroundColor: 'transparent' },
                                    ]}
                                    resizeMode="contain"
                                    showLoader={!activeLocalThumbUri}
                                    preferFullResolution={true}
                                />
                            </Animated.View>
                        </Pressable>
                    )}
                </Animated.View>

                {/* 2. Top Bar (Apple Photos Header, Rendered on TOP) */}
                {chromeVisible && (
                    <View style={[styles.topBar, { paddingTop: Math.max(insets.top, Platform.OS === 'ios' ? 48 : 36) }]}>
                        <BlurView tint="dark" intensity={70} style={StyleSheet.absoluteFill} />
                        <TouchableOpacity
                            style={styles.backButton}
                            onPress={onClose}
                            activeOpacity={0.7}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                        >
                            <SFSymbol name="chevron.left" size={18} color="#0A84FF" />
                            <Text style={styles.backText}>Semua Foto</Text>
                        </TouchableOpacity>

                        <View style={styles.centerInfo}>
                            <Text style={styles.headerTitle} numberOfLines={1}>
                                {activeItem.title}
                            </Text>
                            <Text style={styles.headerDate}>
                                {activeItem.formatted_date || 'Foto'}
                            </Text>
                        </View>

                        <View style={styles.topBarRight}>
                            <View style={styles.counterBadge}>
                                <Text style={styles.counterText}>
                                    {currentIndex + 1} / {items.length}
                                </Text>
                            </View>
                            {/* Direct Delete button always visible for BOTH Photos & Videos! */}
                            <TouchableOpacity
                                style={[styles.minimizeHeaderBtn, { backgroundColor: 'rgba(255, 69, 58, 0.2)', borderColor: 'rgba(255, 69, 58, 0.45)' }]}
                                onPress={handleDelete}
                                disabled={deleting}
                                activeOpacity={0.7}
                                hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                                accessibilityLabel="Hapus media"
                            >
                                {deleting ? (
                                    <ActivityIndicator size="small" color="#FF453A" />
                                ) : (
                                    <SFSymbol name="trash" size={14} color="#FF453A" />
                                )}
                            </TouchableOpacity>
                            {isCurrentVideo && (
                                <TouchableOpacity
                                    style={styles.minimizeHeaderBtn}
                                    onPress={handleVideoActions}
                                    activeOpacity={0.7}
                                    hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                                    accessibilityLabel="Opsi video"
                                >
                                    <SFSymbol name="ellipsis" size={14} color="#ffffff" />
                                </TouchableOpacity>
                            )}
                            <TouchableOpacity
                                style={styles.minimizeHeaderBtn}
                                onPress={toggleChrome}
                                activeOpacity={0.7}
                                hitSlop={{ top: 8, bottom: 8, left: 6, right: 8 }}
                                accessibilityLabel="Minimalkan menu"
                            >
                                <SFSymbol name="arrow.down.right.and.arrow.up.left" size={13} color="#cbd5e1" />
                            </TouchableOpacity>
                        </View>
                    </View>
                )}

                {/* 3. Floating Restore Pill when chrome is minimized */}
                {!chromeVisible && (
                    <TouchableOpacity
                        style={[
                            styles.floatingRestoreBtn,
                            { top: Math.max(insets.top, Platform.OS === 'ios' ? 48 : 36) },
                        ]}
                        onPress={toggleChrome}
                        activeOpacity={0.7}
                        hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                        accessibilityLabel="Tampilkan menu"
                    >
                        <SFSymbol name="arrow.up.left.and.arrow.down.right" size={15} color="#ffffff" />
                    </TouchableOpacity>
                )}

                {/* 4. Floating Left / Right Navigation Chevrons */}
                {chromeVisible && currentIndex > 0 && (
                    <TouchableOpacity
                        style={styles.floatingNavLeft}
                        onPress={handleNavigatePrev}
                        activeOpacity={0.7}
                        hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                        accessibilityLabel="Media sebelumnya"
                    >
                        <SFSymbol name="chevron.left" size={20} color="#ffffff" weight="bold" />
                    </TouchableOpacity>
                )}
                {chromeVisible && currentIndex < items.length - 1 && (
                    <TouchableOpacity
                        style={styles.floatingNavRight}
                        onPress={handleNavigateNext}
                        activeOpacity={0.7}
                        hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                        accessibilityLabel="Media selanjutnya"
                    >
                        <SFSymbol name="chevron.right" size={20} color="#ffffff" weight="bold" />
                    </TouchableOpacity>
                )}

                {/* Bottom Section (Filmstrip + Dock) */}
                {chromeVisible && !isCurrentVideo && (
                    <View style={[styles.bottomSection, { paddingBottom: Platform.OS === 'android' ? Math.max(insets.bottom, 28) + 10 : Math.max(insets.bottom, 12) + 8 }]}>
                        {items && items.length > 1 && !isCurrentVideo && (
                            filmstripMinimized ? (
                                <TouchableOpacity
                                    style={styles.restoreFilmstripPill}
                                    onPress={() => setFilmstripMinimized(false)}
                                    activeOpacity={0.8}
                                >
                                    <SFSymbol name="photo.on.rectangle" size={13} color="#0A84FF" />
                                    <Text style={styles.restoreFilmstripText}>Pratinjau Foto ({currentIndex + 1}/{items.length})</Text>
                                    <SFSymbol name="chevron.up" size={11} color="#8E8E93" />
                                </TouchableOpacity>
                            ) : (
                                <Filmstrip
                                    items={items}
                                    activeIndex={currentIndex}
                                    onSelectIndex={(idx) => setCurrentIndex(idx)}
                                    onMinimize={() => setFilmstripMinimized(true)}
                                />
                            )
                        )}

                        <AppleDock
                            item={activeItem}
                            onFavorite={handleToggleFavorite}
                            onInfo={() => setInfoVisible(true)}
                            onShare={handleShare}
                            onDownload={handleDownload}
                            downloading={downloading}
                            onMove={() => setAlbumModalVisible(true)}
                            onDelete={handleDelete}
                        />
                    </View>
                )}

                {/* Info Sheet Modal */}
                <InfoSheet
                    visible={infoVisible}
                    item={activeItem}
                    onClose={() => setInfoVisible(false)}
                    onRename={handleRenamePrompt}
                />

                {/* Album Picker Modal (Move / Copy) */}
                <AlbumPickerModal
                    visible={albumModalVisible}
                    mediaIds={activeItem ? [activeItem.id] : []}
                    onClose={() => setAlbumModalVisible(false)}
                    onSuccess={(res) => {
                        if (activeItem && res?.targetAlbumId !== undefined) {
                            activeItem.album_id = res.targetAlbumId;
                            activeItem.album_name = res.targetAlbumName;
                            onMediaUpdated && onMediaUpdated({ ...activeItem, album_id: res.targetAlbumId, album_name: res.targetAlbumName });
                        }
                    }}
                />

                {/* Cross-Platform Save & Export Action Sheet Modal (All 4 options work cleanly on Android & iOS!) */}
                <Modal
                    visible={saveMenuVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={() => setSaveMenuVisible(false)}
                >
                    <Pressable
                        style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end', paddingHorizontal: 14, paddingBottom: Math.max(insets.bottom, 18) + 8 }}
                        onPress={() => setSaveMenuVisible(false)}
                    >
                        <View style={{ backgroundColor: '#1C1C1E', borderRadius: 20, overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)' }}>
                            <View style={{ paddingVertical: 12, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(255,255,255,0.1)' }}>
                                <Text style={{ color: '#8E8E93', fontSize: 12, fontWeight: '600', textAlign: 'center' }} numberOfLines={1}>
                                    Simpan &amp; Ekspor Media
                                </Text>
                            </View>
                            {[
                                { label: 'Simpan ke Galeri HP (Album: Lumina)', icon: 'photo.on.rectangle', color: '#0A84FF', onPress: () => { setSaveMenuVisible(false); handleSaveToPublicGallery(); } },
                                { label: 'Simpan ke Cache App (Anti-Loading)', icon: 'bolt.fill', color: '#30D158', onPress: () => { setSaveMenuVisible(false); handleSaveToAppCache(); } },
                                { label: 'Bagikan Berkas (WhatsApp, dll)', icon: 'square.and.arrow.up', color: '#ffffff', onPress: () => { setSaveMenuVisible(false); handleShareFile(); } },
                            ].map((act, idx) => (
                                <TouchableOpacity
                                    key={act.label}
                                    style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        paddingVertical: 14,
                                        paddingHorizontal: 18,
                                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                                        borderTopColor: 'rgba(255,255,255,0.08)',
                                    }}
                                    onPress={act.onPress}
                                    activeOpacity={0.7}
                                >
                                    <SFSymbol name={act.icon} size={17} color={act.color} style={{ marginRight: 12 }} />
                                    <Text style={{ color: '#ffffff', fontSize: 15, fontWeight: '600' }}>
                                        {act.label}
                                    </Text>
                                </TouchableOpacity>
                            ))}
                        </View>
                        <TouchableOpacity
                            style={{ marginTop: 10, backgroundColor: '#2C2C2E', borderRadius: 16, paddingVertical: 14, alignItems: 'center' }}
                            onPress={() => setSaveMenuVisible(false)}
                            activeOpacity={0.8}
                        >
                            <Text style={{ color: '#0A84FF', fontSize: 15, fontWeight: '700' }}>Batal</Text>
                        </TouchableOpacity>
                    </Pressable>
                </Modal>

                {/* Cross-Platform Video Action Sheet Modal (All 6 options work cleanly on Android & iOS!) */}
                <Modal
                    visible={videoMenuVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={() => setVideoMenuVisible(false)}
                >
                    <Pressable
                        style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end', paddingHorizontal: 14, paddingBottom: Math.max(insets.bottom, 18) + 8 }}
                        onPress={() => setVideoMenuVisible(false)}
                    >
                        <View style={{ backgroundColor: '#1C1C1E', borderRadius: 20, overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)' }}>
                            <View style={{ paddingVertical: 12, paddingHorizontal: 16, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: 'rgba(255,255,255,0.1)' }}>
                                <Text style={{ color: '#8E8E93', fontSize: 12, fontWeight: '600', textAlign: 'center' }} numberOfLines={1}>
                                    {activeItem?.title || 'Opsi Video'}
                                </Text>
                            </View>
                            {[
                                { label: 'Simpan / Bagikan', icon: 'square.and.arrow.up', color: '#0A84FF', onPress: () => { setVideoMenuVisible(false); handleDownload(); } },
                                { label: activeItem?.is_favorite ? 'Hapus dari Favorit' : 'Tambah ke Favorit', icon: 'heart', color: '#FF375F', onPress: () => { setVideoMenuVisible(false); handleToggleFavorite(); } },
                                { label: 'Pindah / Salin ke Album', icon: 'folder', color: '#0A84FF', onPress: () => { setVideoMenuVisible(false); setAlbumModalVisible(true); } },
                                { label: 'Info & Ubah Nama', icon: 'info.circle', color: '#ffffff', onPress: () => { setVideoMenuVisible(false); setInfoVisible(true); } },
                                { label: 'Hapus Video', icon: 'trash', color: '#FF453A', onPress: () => { setVideoMenuVisible(false); handleDelete(); } },
                            ].map((act, idx) => (
                                <TouchableOpacity
                                    key={act.label}
                                    style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        paddingVertical: 14,
                                        paddingHorizontal: 18,
                                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                                        borderTopColor: 'rgba(255,255,255,0.08)',
                                    }}
                                    onPress={act.onPress}
                                    activeOpacity={0.7}
                                >
                                    <SFSymbol name={act.icon} size={17} color={act.color} style={{ marginRight: 12 }} />
                                    <Text style={{ color: act.color === '#FF453A' ? '#FF453A' : '#ffffff', fontSize: 15, fontWeight: '600' }}>
                                        {act.label}
                                    </Text>
                                </TouchableOpacity>
                            ))}
                        </View>
                        <TouchableOpacity
                            style={{ marginTop: 10, backgroundColor: '#2C2C2E', borderRadius: 16, paddingVertical: 14, alignItems: 'center' }}
                            onPress={() => setVideoMenuVisible(false)}
                            activeOpacity={0.8}
                        >
                            <Text style={{ color: '#0A84FF', fontSize: 15, fontWeight: '700' }}>Batal</Text>
                        </TouchableOpacity>
                    </Pressable>
                </Modal>

                {/* Cross-Platform Rename Modal (works on Android & iOS) */}
                <Modal
                    visible={renameModalVisible}
                    transparent
                    animationType="fade"
                    onRequestClose={() => setRenameModalVisible(false)}
                >
                    <KeyboardAvoidingView
                        style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', justifyContent: 'center', paddingHorizontal: 24 }}
                        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                    >
                        <View style={{ backgroundColor: '#1C1C1E', borderRadius: 20, padding: 20, borderWidth: 1, borderColor: 'rgba(255,255,255,0.14)' }}>
                            <Text style={{ color: '#FFFFFF', fontSize: 17, fontWeight: '700', marginBottom: 6 }}>Ubah Judul Media</Text>
                            <Text style={{ color: '#8E8E93', fontSize: 12.5, marginBottom: 14 }}>
                                Nama baru langsung tersimpan offline di brankas HP &amp; disinkronkan ke Google Drive.
                            </Text>
                            <TextInput
                                style={{
                                    backgroundColor: '#2C2C2E',
                                    color: '#FFFFFF',
                                    borderRadius: 12,
                                    paddingHorizontal: 14,
                                    paddingVertical: 11,
                                    fontSize: 15,
                                    borderWidth: 1,
                                    borderColor: 'rgba(255,255,255,0.12)',
                                    marginBottom: 16,
                                }}
                                value={renameInput}
                                onChangeText={setRenameInput}
                                placeholder="Masukkan judul baru..."
                                placeholderTextColor="#636366"
                                autoFocus
                                returnKeyType="done"
                                onSubmitEditing={handleSaveRename}
                            />
                            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 10 }}>
                                <TouchableOpacity
                                    style={{ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10, backgroundColor: '#2C2C2E' }}
                                    onPress={() => setRenameModalVisible(false)}
                                >
                                    <Text style={{ color: '#8E8E93', fontWeight: '600' }}>Batal</Text>
                                </TouchableOpacity>
                                <TouchableOpacity
                                    style={{ paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10, backgroundColor: '#0A84FF' }}
                                    onPress={handleSaveRename}
                                >
                                    <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Simpan</Text>
                                </TouchableOpacity>
                            </View>
                        </View>
                    </KeyboardAvoidingView>
                </Modal>
            </Animated.View>
        </Modal>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        width: SCREEN_WIDTH,
        height: SCREEN_HEIGHT,
        backgroundColor: '#000000',
    },
    topBar: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 100,
        elevation: 10,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 48,
        paddingBottom: 12,
        paddingHorizontal: 16,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: 'rgba(255, 255, 255, 0.12)',
        overflow: 'hidden',
    },
    backButton: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingVertical: 4,
    },
    backText: {
        color: '#0A84FF',
        fontSize: 16,
        fontWeight: '400',
        marginLeft: 4,
    },
    centerInfo: {
        alignItems: 'center',
        maxWidth: '50%',
    },
    headerTitle: {
        color: '#ffffff',
        fontSize: 14,
        fontWeight: '600',
    },
    headerDate: {
        color: '#98989f',
        fontSize: 11,
        marginTop: 2,
    },
    counterBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 12,
    },
    counterText: {
        color: '#cbd5e1',
        fontSize: 11,
        fontWeight: '600',
    },
    topBarRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    minimizeHeaderBtn: {
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    floatingRestoreBtn: {
        position: 'absolute',
        right: 16,
        zIndex: 100,
        elevation: 10,
        backgroundColor: 'rgba(28, 28, 30, 0.75)',
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 255, 255, 0.25)',
    },
    viewportPressable: {
        width: SCREEN_WIDTH,
        height: SCREEN_HEIGHT,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#000000',
    },
    viewport: {
        flex: 1,
        width: SCREEN_WIDTH,
        height: SCREEN_HEIGHT,
        backgroundColor: '#000000',
        justifyContent: 'center',
        alignItems: 'center',
    },
    mainImage: {
        width: SCREEN_WIDTH,
        height: SCREEN_HEIGHT,
        backgroundColor: 'transparent',
    },
    layerAbsolute: {
        position: 'absolute',
        top: 0,
        left: 0,
        width: SCREEN_WIDTH,
        height: SCREEN_HEIGHT,
    },
    videoPlayOverlay: {
        ...StyleSheet.absoluteFillObject,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(0, 0, 0, 0.25)',
    },
    playCircle: {
        width: 60,
        height: 60,
        borderRadius: 30,
        backgroundColor: 'rgba(0, 0, 0, 0.65)',
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 2,
        borderColor: '#ffffff',
    },
    playTriangle: {
        color: '#ffffff',
        fontSize: 22,
        marginLeft: 4,
    },
    bottomSection: {
        position: 'absolute',
        bottom: 0,
        left: 0,
        right: 0,
        zIndex: 100,
        elevation: 10,
        alignItems: 'center',
        paddingBottom: 15,
    },
    restoreFilmstripPill: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(20, 20, 26, 0.88)',
        borderRadius: 20,
        paddingHorizontal: 14,
        paddingVertical: 7,
        marginBottom: 8,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.16)',
        gap: 6,
    },
    restoreFilmstripText: {
        color: '#ffffff',
        fontSize: 12,
        fontWeight: '500',
    },
    floatingNavLeft: {
        position: 'absolute',
        left: 14,
        top: '48%',
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: 'rgba(28, 28, 32, 0.78)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.22)',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 99,
        elevation: 10,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.4,
        shadowRadius: 6,
    },
    floatingNavRight: {
        position: 'absolute',
        right: 14,
        top: '48%',
        width: 44,
        height: 44,
        borderRadius: 22,
        backgroundColor: 'rgba(28, 28, 32, 0.78)',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.22)',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 99,
        elevation: 10,
        shadowColor: '#000000',
        shadowOffset: { width: 0, height: 3 },
        shadowOpacity: 0.4,
        shadowRadius: 6,
    },
});
