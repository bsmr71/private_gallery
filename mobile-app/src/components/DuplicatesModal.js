import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
    View,
    Text,
    StyleSheet,
    Modal,
    TouchableOpacity,
    FlatList,
    ActivityIndicator,
    Alert,
    Dimensions,
    ScrollView,
    RefreshControl,
} from 'react-native';
import SFSymbol from './SFSymbol';
import SecureImage from './SecureImage';
import { LocalVaultService } from '../services/localVaultService';
import { NativeSyncService } from '../services/nativeSyncService';
import { THEME } from '../constants/theme';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const CARD_ITEM_WIDTH = (SCREEN_WIDTH - 64) / 2;

export default function DuplicatesModal({ visible, onClose, onDuplicatesMerged }) {
    const insets = useSafeAreaInsets();
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [duplicateData, setDuplicateData] = useState({
        duplicate_groups_count: 0,
        total_duplicate_copies: 0,
        formatted_total_wasted: '0 B',
        groups: [],
    });
    const [mergingKey, setMergingKey] = useState(null);
    const [mergingAll, setMergingAll] = useState(false);
    const [mergeProgress, setMergeProgress] = useState({
        active: false,
        current: 0,
        total: 0,
        percentage: 0,
        activeFilename: '',
        label: '',
        canCancel: false,
    });
    const cancelMergeRef = useRef(false);

    const formatBytesLocal = (b) => {
        if (!b || b <= 0) return '0 B';
        if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
        if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
        return `${(b / 1024).toFixed(1)} KB`;
    };

    // Immediately remove a merged group (or a single deleted copy) from UI state without waiting for full rescan
    const removeGroupFromState = useCallback((groupKey) => {
        setDuplicateData((prev) => {
            const nextGroups = (prev.groups || []).filter((g) => g.group_key !== groupKey);
            const nextCopies = nextGroups.reduce((acc, g) => acc + Math.max(0, (g.items?.length || 1) - 1), 0);
            const nextWasted = nextGroups.reduce((acc, g) => acc + (Number(g.wasted_bytes) || 0), 0);
            return {
                ...prev,
                duplicate_groups_count: nextGroups.length,
                total_duplicate_copies: nextCopies,
                total_wasted_bytes: nextWasted,
                formatted_total_wasted: formatBytesLocal(nextWasted),
                groups: nextGroups,
            };
        });
    }, []);

    const removeSingleCopyFromState = useCallback((groupKey, copyId) => {
        setDuplicateData((prev) => {
            const nextGroups = [];
            for (const g of prev.groups || []) {
                if (g.group_key !== groupKey) {
                    nextGroups.push(g);
                    continue;
                }
                const remainingItems = (g.items || []).filter((it) => it.id !== copyId);
                if (remainingItems.length >= 2) {
                    const updatedItems = remainingItems.map((it, idx) => ({
                        ...it,
                        is_keeper: idx === 0,
                    }));
                    const wasted = updatedItems.slice(1).reduce((acc, it) => acc + (Number(it.size) || 0), 0);
                    nextGroups.push({
                        ...g,
                        keeper_id: updatedItems[0].id,
                        copy_count: updatedItems.length,
                        items: updatedItems,
                        wasted_bytes: wasted,
                        formatted_wasted: formatBytesLocal(wasted),
                    });
                }
            }
            const nextCopies = nextGroups.reduce((acc, g) => acc + Math.max(0, (g.items?.length || 1) - 1), 0);
            const nextWasted = nextGroups.reduce((acc, g) => acc + (Number(g.wasted_bytes) || 0), 0);
            return {
                ...prev,
                duplicate_groups_count: nextGroups.length,
                total_duplicate_copies: nextCopies,
                total_wasted_bytes: nextWasted,
                formatted_total_wasted: formatBytesLocal(nextWasted),
                groups: nextGroups,
            };
        });
    }, []);

    const loadDuplicates = useCallback(async (isRefresh = false) => {
        try {
            if (!isRefresh) setLoading(true);
            // 100% Local Offline Duplicate Scan (SHA-256 + size/filename)
            const res = await LocalVaultService.findLocalDuplicates();
            if (res && res.success) {
                setDuplicateData(res);
            }
        } catch (e) {
            console.warn('Load duplicates error:', e);
        } finally {
            setLoading(false);
            setRefreshing(false);
        }
    }, []);

    useEffect(() => {
        if (visible) {
            loadDuplicates();
        }
    }, [visible, loadDuplicates]);

    const handleMergeGroup = (group) => {
        if (mergingAll || mergingKey) return;
        const copyCount = group.items.length;
        const deleteCount = copyCount - 1;

        Alert.alert(
            `Gabungkan ${copyCount} Salinan Tepat?`,
            `1 foto/video primer akan dipertahankan, dan ${deleteCount} salinan ganda akan dihapus permanen dari Google Drive untuk menghemat ruang.`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: `Gabungkan (${group.formatted_wasted} hemat)`,
                    style: 'default',
                    onPress: async () => {
                        setMergingKey(group.group_key);
                        const duplicates = group.items.filter((m) => m.id !== group.keeper_id);
                        setMergeProgress({
                            active: true,
                            current: 0,
                            total: duplicates.length,
                            percentage: 5,
                            activeFilename: group.filename || 'Menghapus salinan ganda...',
                            label: 'Menggabungkan Salinan...',
                            canCancel: false,
                        });
                        try {
                            let done = 0;
                            for (const dup of duplicates) {
                                await LocalVaultService.deleteDuplicateCopy(dup, group);
                                done++;
                                setMergeProgress({
                                    active: true,
                                    current: done,
                                    total: duplicates.length,
                                    percentage: Math.round((done / Math.max(1, duplicates.length)) * 100),
                                    activeFilename: dup.original_filename || dup.title || group.filename,
                                    label: 'Menggabungkan Salinan...',
                                    canCancel: false,
                                });
                            }
                            // Immediately remove merged group card from UI!
                            removeGroupFromState(group.group_key);
                            onDuplicatesMerged && onDuplicatesMerged();
                        } catch (err) {
                            Alert.alert('Gagal Menggabungkan', err.message || 'Terjadi kendala saat menggabungkan salinan');
                        } finally {
                            setMergingKey(null);
                            setMergeProgress((prev) => ({ ...prev, active: false }));
                        }
                    },
                },
            ]
        );
    };

    const handleMergeAll = () => {
        const totalCopies = duplicateData.total_duplicate_copies;
        if (totalCopies === 0 || mergingAll) return;

        Alert.alert(
            `Gabungkan Semua ${duplicateData.duplicate_groups_count} Kelompok Duplikat?`,
            `Sebanyak ${totalCopies} file salinan berlebih akan dibersihkan dari Google Drive. Ruang penyimpanan yang akan dihemat: ${duplicateData.formatted_total_wasted}.`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Gabungkan Semua',
                    style: 'destructive',
                    onPress: async () => {
                        cancelMergeRef.current = false;
                        setMergingAll(true);
                        const groupsSnapshot = [...(duplicateData.groups || [])];
                        const totalToDelete = groupsSnapshot.reduce(
                            (acc, g) => acc + Math.max(0, (g.items?.length || 1) - 1),
                            0
                        );
                        setMergeProgress({
                            active: true,
                            current: 0,
                            total: totalToDelete,
                            percentage: 1,
                            activeFilename: 'Memulai penggabungan duplikat...',
                            label: 'Menggabungkan Semua Duplikat...',
                            canCancel: true,
                        });

                        // Hold Android ForegroundService + PARTIAL_WAKE_LOCK + WifiLock so merge NEVER stops when screen locks!
                        let startedFg = false;
                        try {
                            await NativeSyncService.ensureBackgroundPermissions?.(false);
                            await NativeSyncService.startForegroundSync(
                                'Lumina: Menggabungkan Duplikat',
                                `Menyiapkan pembersihan ${totalToDelete} salinan ganda...`,
                                totalToDelete
                            );
                            startedFg = true;
                        } catch (fgErr) {}

                        let removed = 0;
                        let mergedGroups = 0;
                        let nextIdx = 0;
                        let lastNotifMs = 0;

                        const processWorker = async () => {
                            while (!cancelMergeRef.current) {
                                const myIdx = nextIdx++;
                                if (myIdx >= groupsSnapshot.length) break;
                                const group = groupsSnapshot[myIdx];
                                if (!group) continue;

                                setMergingKey(group.group_key);
                                const duplicates = (group.items || []).filter((m) => m.id !== group.keeper_id);
                                let groupFailed = false;
                                for (const dup of duplicates) {
                                    if (cancelMergeRef.current) break;
                                    try {
                                        await LocalVaultService.deleteDuplicateCopy(dup, group);
                                        removed++;
                                    } catch (e) {
                                        groupFailed = true;
                                    }
                                    const pct = Math.min(100, Math.round((removed / Math.max(1, totalToDelete)) * 100));
                                    const activeName = dup.original_filename || dup.title || group.filename;
                                    setMergeProgress({
                                        active: true,
                                        current: removed,
                                        total: totalToDelete,
                                        percentage: pct,
                                        activeFilename: activeName,
                                        label: 'Menggabungkan Semua Duplikat...',
                                        canCancel: true,
                                    });
                                    const now = Date.now();
                                    if (startedFg && (now - lastNotifMs >= 650 || removed >= totalToDelete)) {
                                        lastNotifMs = now;
                                        NativeSyncService.updateForegroundSync(
                                            `Lumina: Gabung Duplikat (${pct}%)`,
                                            `${removed} / ${totalToDelete} salinan • ${activeName}`,
                                            removed,
                                            totalToDelete
                                        ).catch(() => {});
                                    }
                                }
                                if (!cancelMergeRef.current && !groupFailed) {
                                    // Card vanishes IMMEDIATELY as soon as this group is merged!
                                    removeGroupFromState(group.group_key);
                                    mergedGroups++;
                                }
                            }
                        };

                        try {
                            const workerCount = Math.min(3, Math.max(1, groupsSnapshot.length));
                            await Promise.all(Array.from({ length: workerCount }, () => processWorker()));

                            onDuplicatesMerged && onDuplicatesMerged();
                            if (cancelMergeRef.current) {
                                Alert.alert('Penggabungan Dihentikan', `${removed} salinan ganda dari ${mergedGroups} kelompok sudah berhasil digabungkan.`);
                            } else {
                                Alert.alert('Pembersihan Selesai ⚡', `${removed} file salinan ganda dari ${mergedGroups} kelompok berhasil dibersihkan!`);
                            }
                        } catch (err) {
                            Alert.alert('Gagal', err.message || 'Terjadi kendala saat menggabungkan semua duplikat');
                        } finally {
                            setMergingKey(null);
                            setMergingAll(false);
                            setMergeProgress((prev) => ({ ...prev, active: false }));
                            if (startedFg) {
                                NativeSyncService.stopForegroundSync({
                                    successCount: removed,
                                    failCount: 0,
                                }).catch(() => {});
                            }
                        }
                    },
                },
            ]
        );
    };

    const handleDeleteSingle = (item, group) => {
        if (mergingAll || mergingKey) return;
        Alert.alert(
            'Hapus Salinan Ini?',
            `Hapus salinan "${item.title || item.original_filename}" (${item.source_label || 'Duplikat'})? Foto utama lainnya tetap aman tersimpan.`,
            [
                { text: 'Batal', style: 'cancel' },
                {
                    text: 'Hapus Salinan',
                    style: 'destructive',
                    onPress: async () => {
                        setMergingKey(group.group_key);
                        setMergeProgress({
                            active: true,
                            current: 0,
                            total: 1,
                            percentage: 35,
                            activeFilename: item.original_filename || item.title || 'Menghapus salinan...',
                            label: 'Menghapus Salinan...',
                            canCancel: false,
                        });
                        try {
                            await LocalVaultService.deleteDuplicateCopy(item, group);
                            setMergeProgress({
                                active: true,
                                current: 1,
                                total: 1,
                                percentage: 100,
                                activeFilename: 'Selesai',
                                label: 'Menghapus Salinan...',
                                canCancel: false,
                            });
                            // Immediately remove card (or whole group if only 1 copy remains)!
                            removeSingleCopyFromState(group.group_key, item.id);
                            onDuplicatesMerged && onDuplicatesMerged();
                        } catch (err) {
                            Alert.alert('Gagal', err.message || 'Tidak dapat menghapus salinan');
                        } finally {
                            setMergingKey(null);
                            setMergeProgress((prev) => ({ ...prev, active: false }));
                        }
                    },
                },
            ]
        );
    };

    if (!visible) return null;

    return (
        <Modal
            visible={visible}
            animationType="slide"
            presentationStyle="pageSheet"
            onRequestClose={onClose}
        >
            <View style={[styles.container, { paddingTop: Math.max(insets.top, 14) }]}>
                {/* Header (Apple Photos Style) */}
                <View style={styles.header}>
                    <TouchableOpacity
                        style={styles.closeBtn}
                        onPress={onClose}
                        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    >
                        <SFSymbol name="xmark.circle.fill" size={28} color="#48484A" />
                    </TouchableOpacity>

                    <View style={styles.headerTitleCenter}>
                        <Text style={styles.headerTitle}>Duplikat</Text>
                        {duplicateData.duplicate_groups_count > 0 && (
                            <Text style={styles.headerSubtitle}>
                                {duplicateData.duplicate_groups_count} Kelompok • Hemat {duplicateData.formatted_total_wasted}
                            </Text>
                        )}
                    </View>

                    {duplicateData.duplicate_groups_count > 0 ? (
                        <TouchableOpacity
                            style={styles.mergeAllBtn}
                            onPress={handleMergeAll}
                            disabled={mergingAll}
                            activeOpacity={0.7}
                        >
                            {mergingAll ? (
                                <ActivityIndicator size="small" color="#0A84FF" />
                            ) : (
                                <Text style={styles.mergeAllBtnText}>Gabung Semua</Text>
                            )}
                        </TouchableOpacity>
                    ) : (
                        <View style={{ width: 44 }} />
                    )}
                </View>

                {/* Live Merge Progress Bar Banner */}
                {mergeProgress.active && (
                    <View style={styles.progressBanner}>
                        <View style={styles.progressHeaderRow}>
                            <View style={styles.progressLeft}>
                                <ActivityIndicator size="small" color="#30D158" style={{ marginRight: 8 }} />
                                <Text style={styles.progressTitle} numberOfLines={1}>
                                    {mergeProgress.label || 'Menggabungkan Duplikat...'}
                                </Text>
                            </View>
                            <Text style={styles.progressPercent}>{mergeProgress.percentage}%</Text>
                        </View>

                        <View style={styles.progressBarTrack}>
                            <View
                                style={[
                                    styles.progressBarFill,
                                    { width: `${Math.min(100, Math.max(2, mergeProgress.percentage || 0))}%` },
                                ]}
                            />
                        </View>

                        <View style={styles.progressFooterRow}>
                            <Text style={styles.progressSubText} numberOfLines={1}>
                                {mergeProgress.current} / {mergeProgress.total} salinan • {mergeProgress.activeFilename}
                            </Text>
                            {mergeProgress.canCancel && (
                                <TouchableOpacity
                                    style={styles.cancelMergeBtn}
                                    onPress={() => { cancelMergeRef.current = true; }}
                                    activeOpacity={0.7}
                                >
                                    <Text style={styles.cancelMergeBtnText}>Hentikan</Text>
                                </TouchableOpacity>
                            )}
                        </View>
                    </View>
                )}

                {loading ? (
                    <View style={styles.centerContainer}>
                        <ActivityIndicator size="large" color="#0A84FF" />
                        <Text style={styles.loadingText}>Memindai foto &amp; video duplikat...</Text>
                    </View>
                ) : duplicateData.duplicate_groups_count === 0 ? (
                    <View style={styles.emptyContainer}>
                        <View style={styles.emptyIconCircle}>
                            <SFSymbol name="square.on.square" size={46} color="#30D158" />
                        </View>
                        <Text style={styles.emptyTitle}>Tidak Ada Duplikat</Text>
                        <Text style={styles.emptyDesc}>
                            Semua foto dan video di galeri Anda unik. Ketika ada file yang terunggah ganda, file tersebut akan otomatis terdeteksi di sini.
                        </Text>
                    </View>
                ) : (
                    <FlatList
                        data={duplicateData.groups}
                        keyExtractor={(item) => item.group_key}
                        contentContainerStyle={[
                            styles.listContent,
                            { paddingBottom: Math.max(insets.bottom, 20) + 32 },
                        ]}
                        refreshControl={
                            <RefreshControl
                                refreshing={refreshing}
                                onRefresh={() => loadDuplicates(true)}
                                tintColor="#0A84FF"
                            />
                        }
                        renderItem={({ item: group }) => {
                            const isThisMerging = mergingKey === group.group_key;
                            return (
                                <View style={styles.groupCard}>
                                    {/* Group Header */}
                                    <View style={styles.groupHeaderRow}>
                                        <View style={{ flex: 1, marginRight: 10 }}>
                                            <Text style={styles.groupFilename} numberOfLines={1}>
                                                {group.filename}
                                            </Text>
                                            <Text style={styles.groupMeta}>
                                                {group.copy_count} Salinan • {group.formatted_size} per file • Hemat {group.formatted_wasted}
                                            </Text>
                                        </View>

                                        <TouchableOpacity
                                            style={styles.mergeGroupBtn}
                                            onPress={() => handleMergeGroup(group)}
                                            disabled={isThisMerging}
                                            activeOpacity={0.7}
                                        >
                                            {isThisMerging ? (
                                                <ActivityIndicator size="small" color="#0A84FF" />
                                            ) : (
                                                <Text style={styles.mergeGroupBtnText}>Gabungkan</Text>
                                            )}
                                        </TouchableOpacity>
                                    </View>

                                    {/* Horizontal Comparison of Copies */}
                                    <ScrollView
                                        horizontal
                                        showsHorizontalScrollIndicator={false}
                                        contentContainerStyle={styles.copiesRow}
                                    >
                                        {group.items.map((copyItem) => (
                                            <View key={copyItem.id} style={styles.copyCard}>
                                                <View style={styles.thumbWrapper}>
                                                    <SecureImage
                                                        source={copyItem.thumbnail_url || copyItem.stream_url}
                                                        mediaId={copyItem.parent_item || copyItem}
                                                        style={styles.copyThumb}
                                                        resizeMode="cover"
                                                    />

                                                    {copyItem.is_keeper && (
                                                        <View style={styles.keeperBadge}>
                                                            <SFSymbol name="star.fill" size={10} color="#FFD60A" style={{ marginRight: 4 }} />
                                                            <Text style={styles.keeperBadgeText}>Dipertahankan</Text>
                                                        </View>
                                                    )}

                                                    {copyItem.type === 'video' && (
                                                        <View style={styles.videoBadge}>
                                                            <SFSymbol name="play.fill" size={8} color="#ffffff" />
                                                        </View>
                                                    )}
                                                </View>

                                                <View style={styles.copyDetails}>
                                                    <Text style={styles.copyDate} numberOfLines={1}>
                                                        {copyItem.formatted_date || copyItem.created_at?.slice(0, 10)}
                                                    </Text>
                                                    {copyItem.album_name ? (
                                                        <Text style={styles.copyAlbum} numberOfLines={1}>
                                                            📁 {copyItem.album_name}
                                                        </Text>
                                                    ) : (
                                                        <Text style={styles.copyAlbum} numberOfLines={1}>
                                                            Semua Foto
                                                        </Text>
                                                    )}

                                                    {copyItem.source_label ? (
                                                        <Text style={[styles.copyAlbum, { color: copyItem.is_keeper ? '#30D158' : '#FF9F0A' }]} numberOfLines={1}>
                                                            {copyItem.source_label}
                                                        </Text>
                                                    ) : null}

                                                    {group.items.length > 1 && (
                                                        <TouchableOpacity
                                                            style={styles.deleteSingleBtn}
                                                            onPress={() => handleDeleteSingle(copyItem, group)}
                                                            activeOpacity={0.7}
                                                        >
                                                            <SFSymbol name="trash" size={12} color="#FF453A" style={{ marginRight: 4 }} />
                                                            <Text style={styles.deleteSingleBtnText}>Hapus</Text>
                                                        </TouchableOpacity>
                                                    )}
                                                </View>
                                            </View>
                                        ))}
                                    </ScrollView>
                                </View>
                            );
                        }}
                    />
                )}
            </View>
        </Modal>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#000000',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingBottom: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: 'rgba(255, 255, 255, 0.12)',
    },
    closeBtn: {
        padding: 4,
    },
    headerTitleCenter: {
        alignItems: 'center',
    },
    headerTitle: {
        color: '#ffffff',
        fontSize: 17,
        fontWeight: '700',
        letterSpacing: -0.4,
    },
    headerSubtitle: {
        color: '#8E8E93',
        fontSize: 11,
        fontWeight: '500',
        marginTop: 2,
    },
    mergeAllBtn: {
        backgroundColor: 'rgba(10, 132, 255, 0.15)',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
    },
    mergeAllBtnText: {
        color: '#0A84FF',
        fontSize: 13,
        fontWeight: '600',
    },
    progressBanner: {
        backgroundColor: '#161618',
        marginHorizontal: 16,
        marginTop: 12,
        padding: 14,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: 'rgba(48, 209, 88, 0.35)',
    },
    progressHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 8,
    },
    progressLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flex: 1,
        marginRight: 8,
    },
    progressTitle: {
        color: '#ffffff',
        fontSize: 13,
        fontWeight: '600',
        flex: 1,
    },
    progressPercent: {
        color: '#30D158',
        fontSize: 13,
        fontWeight: '700',
    },
    progressBarTrack: {
        height: 6,
        backgroundColor: 'rgba(255, 255, 255, 0.12)',
        borderRadius: 3,
        overflow: 'hidden',
        marginBottom: 8,
    },
    progressBarFill: {
        height: '100%',
        backgroundColor: '#30D158',
        borderRadius: 3,
    },
    progressFooterRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    progressSubText: {
        color: '#8E8E93',
        fontSize: 11,
        flex: 1,
        marginRight: 8,
    },
    cancelMergeBtn: {
        backgroundColor: 'rgba(255, 69, 58, 0.18)',
        paddingHorizontal: 10,
        paddingVertical: 4,
        borderRadius: 10,
    },
    cancelMergeBtnText: {
        color: '#FF453A',
        fontSize: 11,
        fontWeight: '600',
    },
    centerContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
    },
    loadingText: {
        color: '#8E8E93',
        fontSize: 13,
        marginTop: 14,
    },
    emptyContainer: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 36,
    },
    emptyIconCircle: {
        width: 84,
        height: 84,
        borderRadius: 42,
        backgroundColor: 'rgba(48, 209, 88, 0.12)',
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 18,
    },
    emptyTitle: {
        color: '#ffffff',
        fontSize: 20,
        fontWeight: '700',
        letterSpacing: -0.4,
        marginBottom: 8,
    },
    emptyDesc: {
        color: '#8E8E93',
        fontSize: 14,
        lineHeight: 20,
        textAlign: 'center',
    },
    listContent: {
        padding: 16,
    },
    groupCard: {
        backgroundColor: '#161618',
        borderRadius: 16,
        padding: 14,
        marginBottom: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 255, 255, 0.1)',
    },
    groupHeaderRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 12,
    },
    groupFilename: {
        color: '#ffffff',
        fontSize: 14,
        fontWeight: '600',
    },
    groupMeta: {
        color: '#8E8E93',
        fontSize: 11,
        marginTop: 2,
    },
    mergeGroupBtn: {
        backgroundColor: 'rgba(10, 132, 255, 0.2)',
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(10, 132, 255, 0.4)',
    },
    mergeGroupBtnText: {
        color: '#0A84FF',
        fontSize: 12,
        fontWeight: '600',
    },
    copiesRow: {
        paddingTop: 2,
    },
    copyCard: {
        width: CARD_ITEM_WIDTH,
        marginRight: 12,
        backgroundColor: '#1F1F23',
        borderRadius: 12,
        overflow: 'hidden',
    },
    thumbWrapper: {
        width: '100%',
        height: CARD_ITEM_WIDTH,
        position: 'relative',
    },
    copyThumb: {
        width: '100%',
        height: '100%',
    },
    keeperBadge: {
        position: 'absolute',
        top: 6,
        left: 6,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 6,
        flexDirection: 'row',
        alignItems: 'center',
    },
    keeperBadgeText: {
        color: '#ffffff',
        fontSize: 9,
        fontWeight: '700',
    },
    videoBadge: {
        position: 'absolute',
        bottom: 6,
        right: 6,
        backgroundColor: 'rgba(0, 0, 0, 0.65)',
        width: 18,
        height: 18,
        borderRadius: 9,
        alignItems: 'center',
        justifyContent: 'center',
    },
    copyDetails: {
        padding: 8,
    },
    copyDate: {
        color: '#ffffff',
        fontSize: 11,
        fontWeight: '500',
    },
    copyAlbum: {
        color: '#8E8E93',
        fontSize: 10,
        marginTop: 2,
    },
    deleteSingleBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(255, 69, 58, 0.12)',
        paddingVertical: 4,
        borderRadius: 6,
        marginTop: 8,
    },
    deleteSingleBtnText: {
        color: '#FF453A',
        fontSize: 10,
        fontWeight: '600',
    },
});
