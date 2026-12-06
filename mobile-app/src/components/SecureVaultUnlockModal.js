import React, { useState, useEffect } from 'react';
import {
    View,
    Text,
    StyleSheet,
    Modal,
    TouchableOpacity,
    TextInput,
    ActivityIndicator,
    Alert,
    KeyboardAvoidingView,
    Platform,
    ScrollView,
    TouchableWithoutFeedback,
    Keyboard,
} from 'react-native';
import { SecurityService } from '../services/securityService';
import SFSymbol from './SFSymbol';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * 100% Offline Local Hidden Sub-Vault Unlock Modal ("Brankas Terkunci").
 * Uses PBKDF2-HMAC-SHA256 PIN stored in Android Hardware Keystore — ZERO server OTP required!
 */
export default function SecureVaultUnlockModal({ visible, onClose, onUnlocked }) {
    const insets = useSafeAreaInsets();
    const [hasPin, setHasPin] = useState(true);
    const [pinInput, setPinInput] = useState('');
    const [confirmPinInput, setConfirmPinInput] = useState('');
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (visible) {
            setPinInput('');
            setConfirmPinInput('');
            SecurityService.hasHiddenVaultPin().then((exists) => {
                setHasPin(exists);
            }).catch(() => setHasPin(false));
        }
    }, [visible]);

    const handleSubmit = async () => {
        if (!pinInput || pinInput.length < 4 || !/^\d{4,6}$/.test(pinInput)) {
            Alert.alert('PIN Tidak Valid', 'Masukkan 4–6 digit angka PIN Brankas Terkunci.');
            return;
        }

        setLoading(true);
        try {
            if (!hasPin) {
                if (pinInput !== confirmPinInput) {
                    Alert.alert('PIN Tidak Cocok', 'Konfirmasi PIN harus sama persis dengan PIN baru.');
                    return;
                }
                const saved = await SecurityService.setHiddenVaultPin(pinInput);
                if (saved) {
                    setPinInput('');
                    setConfirmPinInput('');
                    onUnlocked('local_hidden_vault_unlocked');
                } else {
                    Alert.alert('Gagal', 'Tidak dapat menyimpan PIN Brankas Terkunci.');
                }
                return;
            }

            const ok = await SecurityService.verifyHiddenVaultPin(pinInput);
            if (ok) {
                setPinInput('');
                onUnlocked('local_hidden_vault_unlocked');
            } else {
                Alert.alert('PIN Salah', 'PIN Brankas Terkunci yang Anda masukkan tidak cocok.');
            }
        } catch (err) {
            Alert.alert('Gagal', err?.message || 'Terjadi kesalahan saat memverifikasi PIN.');
        } finally {
            setLoading(false);
        }
    };

    if (!visible) return null;

    return (
        <Modal
            visible={visible}
            transparent
            animationType="fade"
            onRequestClose={onClose}
        >
            <KeyboardAvoidingView
                style={styles.overlay}
                behavior={Platform.OS === 'ios' ? 'padding' : undefined}
            >
                <TouchableWithoutFeedback onPress={Keyboard.dismiss}>
                    <View style={styles.backdrop}>
                        <View style={styles.sheetCard}>
                            <ScrollView
                                showsVerticalScrollIndicator={false}
                                keyboardShouldPersistTaps="handled"
                                contentContainerStyle={[styles.scrollInner, { paddingBottom: Math.max(insets.bottom, 20) + 20 }]}
                            >
                                <View style={styles.iconCircle}>
                                    <SFSymbol name="lock.fill" size={30} color="#FF9F0A" />
                                </View>

                                <Text style={styles.modalTitle}>
                                    {hasPin ? 'Buka Brankas Terkunci' : 'Buat PIN Brankas Terkunci'}
                                </Text>
                                <Text style={styles.modalSubtitle}>
                                    {hasPin
                                        ? 'Masukkan PIN khusus (4–6 digit) untuk mengakses media tersembunyi Anda secara 100% offline.'
                                        : 'Atur PIN khusus (4–6 digit) untuk mengunci media paling rahasia Anda di Android Hardware Keystore.'}
                                </Text>

                                <View style={styles.fieldBlock}>
                                    <Text style={styles.label}>{hasPin ? 'PIN Brankas Terkunci' : 'Buat PIN Baru (4–6 Digit)'}</Text>
                                    <TextInput
                                        style={styles.pinInput}
                                        placeholder="••••••"
                                        placeholderTextColor="#636366"
                                        value={pinInput}
                                        onChangeText={setPinInput}
                                        keyboardType="number-pad"
                                        secureTextEntry
                                        maxLength={6}
                                        autoFocus
                                        onSubmitEditing={hasPin ? handleSubmit : undefined}
                                    />
                                </View>

                                {!hasPin && (
                                    <View style={styles.fieldBlock}>
                                        <Text style={styles.label}>Konfirmasi PIN Baru</Text>
                                        <TextInput
                                            style={styles.pinInput}
                                            placeholder="••••••"
                                            placeholderTextColor="#636366"
                                            value={confirmPinInput}
                                            onChangeText={setConfirmPinInput}
                                            keyboardType="number-pad"
                                            secureTextEntry
                                            maxLength={6}
                                            onSubmitEditing={handleSubmit}
                                        />
                                    </View>
                                )}

                                <TouchableOpacity
                                    style={[styles.unlockBtn, loading && { opacity: 0.6 }]}
                                    onPress={handleSubmit}
                                    disabled={loading}
                                    activeOpacity={0.8}
                                >
                                    {loading ? (
                                        <ActivityIndicator color="#000000" />
                                    ) : (
                                        <Text style={styles.unlockBtnText}>
                                            {hasPin ? 'Buka Brankas' : 'Simpan PIN & Buka'}
                                        </Text>
                                    )}
                                </TouchableOpacity>

                                <TouchableOpacity
                                    style={styles.cancelBtn}
                                    onPress={onClose}
                                    disabled={loading}
                                    activeOpacity={0.7}
                                >
                                    <Text style={styles.cancelBtnText}>Batal</Text>
                                </TouchableOpacity>
                            </ScrollView>
                        </View>
                    </View>
                </TouchableWithoutFeedback>
            </KeyboardAvoidingView>
        </Modal>
    );
}

const styles = StyleSheet.create({
    overlay: { flex: 1 },
    backdrop: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.78)',
        justifyContent: 'center',
        paddingHorizontal: 20,
    },
    sheetCard: {
        backgroundColor: '#1C1C1E',
        borderRadius: 24,
        borderWidth: 1,
        borderColor: 'rgba(255, 159, 10, 0.25)',
        maxHeight: '82%',
        overflow: 'hidden',
    },
    scrollInner: {
        padding: 24,
        alignItems: 'center',
    },
    iconCircle: {
        width: 64,
        height: 64,
        borderRadius: 32,
        backgroundColor: 'rgba(255, 159, 10, 0.14)',
        alignItems: 'center',
        justifyContent: 'center',
        marginBottom: 14,
        borderWidth: 1,
        borderColor: 'rgba(255, 159, 10, 0.35)',
    },
    modalTitle: {
        color: '#FFFFFF',
        fontSize: 20,
        fontWeight: '700',
        textAlign: 'center',
    },
    modalSubtitle: {
        color: '#8E8E93',
        fontSize: 13,
        textAlign: 'center',
        marginTop: 6,
        marginBottom: 20,
        lineHeight: 18,
    },
    fieldBlock: {
        width: '100%',
        marginBottom: 14,
    },
    label: {
        color: '#AEAEB2',
        fontSize: 12,
        fontWeight: '600',
        marginBottom: 6,
    },
    pinInput: {
        width: '100%',
        height: 50,
        backgroundColor: '#2C2C2E',
        borderRadius: 12,
        paddingHorizontal: 16,
        color: '#FFFFFF',
        fontSize: 20,
        letterSpacing: 8,
        textAlign: 'center',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.12)',
    },
    unlockBtn: {
        width: '100%',
        height: 48,
        backgroundColor: '#FF9F0A',
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
        marginTop: 6,
    },
    unlockBtnText: {
        color: '#000000',
        fontSize: 15,
        fontWeight: '700',
    },
    cancelBtn: {
        marginTop: 14,
        paddingVertical: 8,
        paddingHorizontal: 20,
    },
    cancelBtnText: {
        color: '#8E8E93',
        fontSize: 14,
        fontWeight: '600',
    },
});
