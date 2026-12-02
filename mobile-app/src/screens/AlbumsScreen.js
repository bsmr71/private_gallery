import React, { useState, useEffect, useCallback } from 'react';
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
    Modal,
    TextInput,
    KeyboardAvoidingView,
    Platform,
} from 'react-native';
import { THEME } from '../constants/theme';
import { ApiService } from '../services/api';
import SecureImage from '../components/SecureImage';
import SFSymbol from '../components/SFSymbol';
import { SecurityService, useDecoyMode, useAppLocked } from '../services/securityService';
import { LocalVaultService } from '../services/localVaultService';
import SecureVaultUnlockModal from '../components/SecureVaultUnlockModal';
import SecureVaultScreen from './SecureVaultScreen';
import DuplicatesModal from '../components/DuplicatesModal';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const ALBUM_CARD_WIDTH = (SCREEN_WIDTH - 48) / 2;

export default function AlbumsScreen({ navigation }) {
    const insets = useSafeAreaInsets();
    const isDecoy = useDecoyMode();
    const isLocked = useAppLocked();
    const [albums, setAlbums] = useState([]);
    const [loading, setLoading] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [modalVisible, setModalVisible] = useState(false);
    const [newAlbumName, setNewAlbumName] = useState('');
    const [creating, setCreating] = useState(false);

    // Secure Vault (Brankas Terkunci)
    const [vaultModalVisible, setVaultModalVisible] = useState(false);
    const [vaultScreenVisible, setVaultScreenVisible] = useState(false);
    const [activeVaultToken, setActiveVaultToken] = useState(null);

    // Duplicates Utility
    const [duplicatesModalVisible, setDuplicatesModalVisible] = useState(false);
    const [duplicateCount, setDuplicateCount] = useState(0);
    const [downloadingAlbumId, setDownloadingAlbumId] = useState(null);

    const loadLocalAlbums = useCallback(async () => {
        if (SecurityService.isDecoyMode()) return [];
        try {
            const localItems = await LocalVaultService.getOfflineMediaCatalog();
            const map = new Map();
            for (const item of localItems) {
                const name = (item.album_name || '').trim();
                if (!name) continue;
                const key = item.album_id ? String(item.album_id) : `local_${name.toLowerCase()}`;
                if (!map.has(key)) {
                    map.set(key, {
                        id: item.album_id || key,
                        name,
                        media_count: 1,
                        cover_url: LocalVaultService.getLocalThumbUri(item) || item.thumbnail_url || null,
                        cover_media_id: item.id,
                    });
                } else {
                    map.get(key).media_count += 1;
                }
            }
            return Array.from(map.values());
        } catch (e) {
            return [];
        }
    }, []);

    const fetchAlbums = useCallback(async () => {
        if (SecurityService.isDecoyMode()) {
            setAlbums([]);
            setLoading(false);
            setRefreshing(false);
            return;
        }

        // 1. Local-first: display local vault albums instantly (< 30ms) with zero spinner
        const localAlbums = await loadLocalAlbums();
        if (localAlbums.length > 0) {
            setAlbums((prev) => (prev.length === 0 ? localAlbums : prev));
        }

        // 2. Refresh from server silently in background
        try {
            const res = await ApiService.getAlbums();
            if (res && res.success && Array.isArray(res.data)) {
                setAlbums(res.data);
            }
        } catch (e) {
            // Offline: keep local albums
            if (localAlbums.length > 0) {
                setAlbums(localAlbums);
            }
            console.warn('Fetch albums offline fallback:', e?.message || e);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, [loadLocalAlbums]);

    const fetchDuplicateCount = useCallback(async () => {
        if (SecurityService.isDecoyMode()) return;
        try {
            const res = await ApiService.getDuplicates();
            if (res && res.success) {
                setDuplicateCount(res.total_duplicate_copies || 0);
            }
        } catch (e) {}
    }, []);

    useEffect(() => {
        if (!isDecoy) {
            fetchAlbums();
            fetchDuplicateCount();
        } else {
            setAlbums([]);
            setModalVisible(false);
            setDuplicateCount(0);
        }
    }, [isDecoy, fetchAlbums, fetchDuplicateCount]);

    const onRefresh = () => {
        setRefreshing(true);
        fetchAlbums();
        fetchDuplicateCount();
    };

    const displayedAlbums = (isDecoy || isLocked) ? [] : albums;

    const handleCreateAlbum = async () => {
        if (!newAlbumName.trim()) return;
        setCreating(true);
        try {
            const res = await ApiService.createAlbum(newAlbumName.trim());
            if (res.success) {
                setNewAlbumName('');
                setModalVisible(false);
                fetchAlbums();
            }
        } catch (err) {
            Alert.alert('Gagal', err.message || 'Tidak dapat membuat album');
        } finally {
            setCreating(false);
        }
    };

    const handleDownloadAlbum = (album) => {
        if (!album || downloadingAlbumId) return;
        if (!album.media_count || album.media_count === 0) {
            Alert.alert('Album Kosong', 'Tidak ada foto atau video dalam album ini untuk diunduh.');
            return;
        }

        Alert.alert(
            'Unduh Album (.zip)',
            `Unduh seluruh ${album.media_count} foto & video dalam album "${album.name}" sebagai file ZIP?`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Unduh',
                    onPress: async () => {
                        setDownloadingAlbumId(album.id);
                        try {
                            const downloadUrl = album.download_url || (await ApiService.getAlbumDownloadUrl(album.id));
                            const safeAlbumName = album.name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'album';
                            const targetZipUri = `${FileSystemLegacy.cacheDirectory}${Date.now()}_${safeAlbumName}.zip`;

                            const res = await FileSystemLegacy.downloadAsync(downloadUrl, targetZipUri);

                            if (res.status !== 200) {
                                throw new Error(`Gagal mengunduh: status server ${res.status}`);
                            }

                            const isSharingAvailable = await Sharing.isAvailableAsync();
                            if (isSharingAvailable) {
                                await Sharing.shareAsync(res.uri, {
                                    mimeType: 'application/zip',
                                    dialogTitle: `Simpan Album ${album.name}`,
                                    UTI: 'public.zip-archive',
                                });
                            } else {
                                Alert.alert('Unduhan Selesai', `File ZIP album tersimpan:\n${res.uri}`);
                            }
                        } catch (err) {
                            console.error('Album download error:', err);
                            Alert.alert('Gagal Mengunduh Album', err?.message || 'Terjadi kesalahan.');
                        } finally {
                            setDownloadingAlbumId(null);
                        }
                    },
                },
            ]
        );
    };

    const renderHeader = () => (
        <View style={styles.headerArea}>
            <View style={styles.headerTop}>
                <Text style={styles.screenTitle}>Album</Text>
                {!isDecoy && (
                    <TouchableOpacity
                        style={styles.addBtn}
                        onPress={() => setModalVisible(true)}
                        activeOpacity={0.7}
                    >
                        <SFSymbol name="plus" size={17} color="#0A84FF" weight="semibold" />
                        <Text style={styles.addBtnText}>Album</Text>
                    </TouchableOpacity>
                )}
            </View>
            <Text style={styles.subHeading}>Album Saya</Text>
        </View>
    );

    const renderFooter = () => (
        <View style={styles.footerArea}>
            <Text style={styles.subHeading}>Jenis Media</Text>
            <View style={styles.mediaTypesCard}>
                <TouchableOpacity
                    style={styles.typeRow}
                    activeOpacity={0.7}
                    onPress={() => navigation.navigate('Library', { filterType: 'image' })}
                >
                    <View style={styles.typeLeft}>
                        <View style={[styles.typeIconBubble, { backgroundColor: 'rgba(10, 132, 255, 0.15)' }]}>
                            <SFSymbol name="photos" size={17} color="#0A84FF" />
                        </View>
                        <Text style={styles.typeLabel}>Foto</Text>
                    </View>
                    <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                </TouchableOpacity>

                <View style={styles.divider} />

                <TouchableOpacity
                    style={styles.typeRow}
                    activeOpacity={0.7}
                    onPress={() => navigation.navigate('Library', { filterType: 'video' })}
                >
                    <View style={styles.typeLeft}>
                        <View style={[styles.typeIconBubble, { backgroundColor: 'rgba(175, 82, 222, 0.15)' }]}>
                            <SFSymbol name="play" size={15} color="#AF52DE" />
                        </View>
                        <Text style={styles.typeLabel}>Video</Text>
                    </View>
                    <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                </TouchableOpacity>

                <View style={styles.divider} />

                <TouchableOpacity
                    style={styles.typeRow}
                    activeOpacity={0.7}
                    onPress={() => navigation.navigate('Favorites')}
                >
                    <View style={styles.typeLeft}>
                        <View style={[styles.typeIconBubble, { backgroundColor: 'rgba(255, 55, 95, 0.15)' }]}>
                            <SFSymbol name="heart" size={16} color="#FF375F" focused />
                        </View>
                        <Text style={styles.typeLabel}>Favorit</Text>
                    </View>
                    <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                </TouchableOpacity>

                {!isDecoy && (
                    <>
                        <View style={styles.divider} />

                        <TouchableOpacity
                            style={styles.typeRow}
                            activeOpacity={0.7}
                            onPress={() => setVaultModalVisible(true)}
                        >
                            <View style={styles.typeLeft}>
                                <View style={[styles.typeIconBubble, { backgroundColor: 'rgba(255, 159, 10, 0.18)' }]}>
                                    <SFSymbol name="lock.fill" size={16} color="#FF9F0A" />
                                </View>
                                <Text style={styles.typeLabel}>Brankas Terkunci</Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                <SFSymbol name="lock" size={12} color="#8E8E93" style={{ marginRight: 6 }} />
                                <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                            </View>
                        </TouchableOpacity>
                    </>
                )}
            </View>

            {/* Utilitas Section (Apple Photos Style) */}
            {!isDecoy && (
                <>
                    <Text style={[styles.subHeading, { marginTop: 24 }]}>Utilitas</Text>
                    <View style={styles.mediaTypesCard}>
                        <TouchableOpacity
                            style={styles.typeRow}
                            activeOpacity={0.7}
                            onPress={() => setDuplicatesModalVisible(true)}
                        >
                            <View style={styles.typeLeft}>
                                <View style={[styles.typeIconBubble, { backgroundColor: 'rgba(10, 132, 255, 0.15)' }]}>
                                    <SFSymbol name="square.on.square" size={16} color="#0A84FF" />
                                </View>
                                <Text style={styles.typeLabel}>Duplikat</Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                {duplicateCount > 0 && (
                                    <View style={styles.duplicateBadge}>
                                        <Text style={styles.duplicateBadgeText}>{duplicateCount}</Text>
                                    </View>
                                )}
                                <SFSymbol name="chevron.right" size={13} color="#8E8E93" />
                            </View>
                        </TouchableOpacity>
                    </View>
                </>
            )}
        </View>
    );

    if (isLocked) {
        return (
            <View style={styles.container}>
                <View style={[StyleSheet.absoluteFill, { backgroundColor: '#000000' }]} />
            </View>
        );
    }

    return (
        <View style={styles.container}>
            {loading ? (
                <View style={styles.centerLoader}>
                    <ActivityIndicator size="large" color={THEME.colors.accent} />
                </View>
            ) : (
                <FlatList
                    data={displayedAlbums}
                    keyExtractor={(item) => String(item.id)}
                    numColumns={2}
                    ListHeaderComponent={renderHeader}
                    ListFooterComponent={renderFooter}
                    contentContainerStyle={styles.listContainer}
                    refreshControl={
                        <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={THEME.colors.accent} />
                    }
                    renderItem={({ item }) => (
                        <TouchableOpacity
                            style={styles.albumCard}
                            activeOpacity={0.8}
                            onPress={() => navigation.navigate('Library', { albumId: item.id, albumName: item.name })}
                            onLongPress={() => handleDownloadAlbum(item)}
                        >
                            <View style={styles.coverWrapper}>
                                {item.cover_url ? (
                                    <SecureImage source={item.cover_url} style={styles.coverImage} resizeMode="cover" showLoader={false} />
                                ) : (
                                    <View style={styles.emptyCover}>
                                        <SFSymbol name="folder" size={38} color="#8E8E93" />
                                    </View>
                                )}
                                <View style={styles.badgeCount}>
                                    <Text style={styles.badgeText}>{item.media_count}</Text>
                                </View>

                                {item.media_count > 0 && (
                                    <TouchableOpacity
                                        style={styles.cardDownloadBtn}
                                        onPress={() => handleDownloadAlbum(item)}
                                        disabled={downloadingAlbumId === item.id}
                                        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                                        accessibilityLabel={`Unduh Album ${item.name}`}
                                    >
                                        {downloadingAlbumId === item.id ? (
                                            <ActivityIndicator size="small" color="#ffffff" />
                                        ) : (
                                            <SFSymbol name="arrow.down.circle" size={17} color="#ffffff" />
                                        )}
                                    </TouchableOpacity>
                                )}
                            </View>
                            <Text style={styles.albumTitle} numberOfLines={1}>
                                {item.name}
                            </Text>
                            <Text style={styles.albumCount}>
                                {item.media_count} foto &amp; video
                            </Text>
                        </TouchableOpacity>
                    )}
                />
            )}

            {/* Create Album Modal */}
            <Modal visible={modalVisible} transparent animationType="fade">
                <KeyboardAvoidingView
                    style={styles.modalBackdrop}
                    behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                >
                    <View style={styles.modalBox}>
                        <Text style={styles.modalTitle}>Buat Album Baru</Text>
                        <Text style={styles.modalSub}>Masukkan nama untuk album baru ini:</Text>
                        <TextInput
                            style={styles.modalInput}
                            placeholder="Nama Album"
                            placeholderTextColor="#8e8e93"
                            value={newAlbumName}
                            onChangeText={setNewAlbumName}
                            autoFocus
                        />
                        <View style={styles.modalButtons}>
                            <TouchableOpacity
                                style={[styles.mBtn, styles.mBtnCancel]}
                                onPress={() => setModalVisible(false)}
                            >
                                <Text style={styles.mBtnCancelText}>Batal</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[styles.mBtn, styles.mBtnSave]}
                                onPress={handleCreateAlbum}
                                disabled={creating}
                            >
                                {creating ? (
                                    <ActivityIndicator size="small" color="#ffffff" />
                                ) : (
                                    <Text style={styles.mBtnSaveText}>Simpan</Text>
                                )}
                            </TouchableOpacity>
                        </View>
                    </View>
                </KeyboardAvoidingView>
            </Modal>

            {/* Secure Vault Unlock Challenge Modal (Password + OTP) */}
            <SecureVaultUnlockModal
                visible={vaultModalVisible}
                onClose={() => setVaultModalVisible(false)}
                onUnlocked={(token) => {
                    setVaultModalVisible(false);
                    setActiveVaultToken(token);
                    setVaultScreenVisible(true);
                }}
            />

            {/* Secure Vault Fullscreen Gallery */}
            <SecureVaultScreen
                visible={vaultScreenVisible}
                vaultToken={activeVaultToken}
                onClose={() => {
                    setVaultScreenVisible(false);
                    setActiveVaultToken(null);
                    fetchAlbums();
                }}
            />

            {/* Apple Photos Style Duplicates Manager Modal */}
            <DuplicatesModal
                visible={duplicatesModalVisible}
                onClose={() => setDuplicatesModalVisible(false)}
                onDuplicatesMerged={() => {
                    fetchAlbums();
                    fetchDuplicateCount();
                }}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: THEME.colors.background,
    },
    listContainer: {
        paddingHorizontal: 16,
        paddingTop: Platform.OS === 'ios' ? 52 : 46,
        paddingBottom: 130,
    },
    headerArea: {
        marginBottom: 16,
    },
    headerTop: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 20,
    },
    screenTitle: {
        fontSize: 32,
        fontWeight: '700',
        color: '#ffffff',
        letterSpacing: -0.6,
    },
    addBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 16,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
    },
    addBtnText: {
        color: '#0A84FF',
        fontSize: 14,
        fontWeight: '600',
    },
    subHeading: {
        fontSize: 20,
        fontWeight: '700',
        color: '#ffffff',
        letterSpacing: -0.4,
        marginBottom: 14,
    },
    albumCard: {
        width: ALBUM_CARD_WIDTH,
        marginRight: 16,
        marginBottom: 20,
    },
    coverWrapper: {
        width: '100%',
        aspectRatio: 1,
        borderRadius: 16,
        overflow: 'hidden',
        backgroundColor: '#1c1c1e',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.08)',
        position: 'relative',
    },
    coverImage: {
        width: '100%',
        height: '100%',
    },
    emptyCover: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    emptyFolderEmoji: {
        fontSize: 40,
        opacity: 0.5,
    },
    badgeCount: {
        position: 'absolute',
        bottom: 8,
        right: 8,
        backgroundColor: 'rgba(0, 0, 0, 0.65)',
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 10,
    },
    cardDownloadBtn: {
        position: 'absolute',
        top: 8,
        right: 8,
        width: 28,
        height: 28,
        borderRadius: 14,
        backgroundColor: 'rgba(0, 0, 0, 0.55)',
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.18)',
    },
    badgeText: {
        color: '#ffffff',
        fontSize: 11,
        fontWeight: '600',
    },
    albumTitle: {
        color: '#ffffff',
        fontSize: 14,
        fontWeight: '600',
        marginTop: 6,
    },
    albumCount: {
        color: THEME.colors.textSecondary,
        fontSize: 12,
        marginTop: 2,
    },
    footerArea: {
        marginTop: 20,
    },
    mediaTypesCard: {
        backgroundColor: '#1c1c1e',
        borderRadius: 14,
        overflow: 'hidden',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.08)',
    },
    typeRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 12,
        paddingHorizontal: 16,
    },
    typeLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
    },
    typeIconBubble: {
        width: 32,
        height: 32,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconEmoji: {
        fontSize: 16,
    },
    typeLabel: {
        color: '#ffffff',
        fontSize: 15,
        fontWeight: '500',
    },
    typeChevron: {
        color: '#636366',
        fontSize: 20,
        fontWeight: '400',
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: 'rgba(255, 255, 255, 0.08)',
        marginLeft: 60,
    },
    centerLoader: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    modalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.7)',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
    },
    modalBox: {
        backgroundColor: '#1c1c1e',
        borderRadius: 18,
        padding: 20,
        width: '100%',
        maxWidth: 320,
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.12)',
    },
    modalTitle: {
        color: '#ffffff',
        fontSize: 17,
        fontWeight: '700',
        textAlign: 'center',
        marginBottom: 6,
    },
    modalSub: {
        color: '#8e8e93',
        fontSize: 13,
        textAlign: 'center',
        marginBottom: 16,
    },
    modalInput: {
        backgroundColor: '#2c2c2e',
        color: '#ffffff',
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 10,
        fontSize: 15,
        marginBottom: 18,
    },
    modalButtons: {
        flexDirection: 'row',
        gap: 10,
    },
    mBtn: {
        flex: 1,
        paddingVertical: 10,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
    },
    mBtnCancel: {
        backgroundColor: 'rgba(255,255,255,0.1)',
    },
    mBtnCancelText: {
        color: '#ffffff',
        fontWeight: '600',
    },
    mBtnSave: {
        backgroundColor: THEME.colors.accent,
    },
    mBtnSaveText: {
        color: '#ffffff',
        fontWeight: '600',
    },
    duplicateBadge: {
        backgroundColor: '#0A84FF',
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 10,
        marginRight: 8,
    },
    duplicateBadgeText: {
        color: '#ffffff',
        fontSize: 11,
        fontWeight: '700',
    },
});
