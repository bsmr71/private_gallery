import React, { useState, useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { CryptoService } from './cryptoService';

const LEGACY_KEYS = {
    ENABLED: '@sec_app_lock_enabled',
    MASTER_PIN: '@sec_master_pin',
    DECOY_PIN: '@sec_decoy_pin',
    BIOMETRICS: '@sec_biometrics_enabled',
    TIMEOUT: '@sec_auto_lock_timeout',
};

const SECURE_KEYS = {
    MASTER_PIN_HASH: 'master_pin_hash',
    DECOY_PIN_HASH: 'decoy_pin_hash',
    HIDDEN_VAULT_PIN_HASH: 'hidden_vault_pin_hash',
};

// In-memory runtime states (resets on app kill/lock)
let runtimeDecoyMode = false;
let runtimeIsLocked = false;
let lastBackgroundTime = 0;
let suppressAutoLockUntil = 0;

// In-memory synchronous config cache (0ms lookup, zero async latency)
let cachedLockEnabled = false;
let cachedTimeout = 'immediately';

const listeners = new Set();

function notifyListeners() {
    listeners.forEach((listener) => {
        try {
            listener({
                isDecoy: runtimeDecoyMode,
                isLocked: runtimeIsLocked,
            });
        } catch (e) {
            console.warn('SecurityService listener error:', e);
        }
    });
}

function triggerCacheWipeIfLocked() {
    try {
        const { LocalVaultService } = require('./localVaultService');
        if (LocalVaultService && typeof LocalVaultService.wipeTransientDecryptedCache === 'function') {
            LocalVaultService.wipeTransientDecryptedCache().catch(() => { });
        }
    } catch (e) { }
}

export const SecurityService = {
    /**
     * Initialize security state and automatically migrate legacy plaintext PINs from AsyncStorage
     * into PBKDF2-HMAC-SHA256 hashes inside Android Hardware Keystore.
     */
    async init() {
        try {
            const enabled = await AsyncStorage.getItem(LEGACY_KEYS.ENABLED);
            const timeout = await AsyncStorage.getItem(LEGACY_KEYS.TIMEOUT);

            // Auto-migrate legacy plaintext Master PIN -> PBKDF2 hash in Hardware Keystore
            let masterHash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
            const legacyMaster = await AsyncStorage.getItem(LEGACY_KEYS.MASTER_PIN);
            if (!masterHash && legacyMaster) {
                masterHash = await CryptoService.hashPin(legacyMaster);
                await CryptoService.secureSet(SECURE_KEYS.MASTER_PIN_HASH, masterHash);
                await AsyncStorage.removeItem(LEGACY_KEYS.MASTER_PIN).catch(() => { });
            } else if (masterHash && legacyMaster) {
                await AsyncStorage.removeItem(LEGACY_KEYS.MASTER_PIN).catch(() => { });
            }

            // Auto-migrate legacy plaintext Decoy PIN -> PBKDF2 hash in Hardware Keystore
            let decoyHash = await CryptoService.secureGet(SECURE_KEYS.DECOY_PIN_HASH);
            const legacyDecoy = await AsyncStorage.getItem(LEGACY_KEYS.DECOY_PIN);
            if (!decoyHash && legacyDecoy) {
                decoyHash = await CryptoService.hashPin(legacyDecoy);
                await CryptoService.secureSet(SECURE_KEYS.DECOY_PIN_HASH, decoyHash);
                await AsyncStorage.removeItem(LEGACY_KEYS.DECOY_PIN).catch(() => { });
            } else if (decoyHash && legacyDecoy) {
                await AsyncStorage.removeItem(LEGACY_KEYS.DECOY_PIN).catch(() => { });
            }

            // Ensure vault master key is also persisted into Hardware Keystore for native WorkManager
            await CryptoService.getVaultKey();

            cachedLockEnabled = enabled === 'true' && Boolean(masterHash);
            cachedTimeout = timeout || 'immediately';
        } catch (e) {
            cachedLockEnabled = false;
            cachedTimeout = 'immediately';
        }
    },

    isLockEnabledSync() {
        return cachedLockEnabled;
    },

    getAutoLockTimeoutSync() {
        return cachedTimeout;
    },

    // --- Configuration State ---
    async isLockEnabled() {
        try {
            const enabled = await AsyncStorage.getItem(LEGACY_KEYS.ENABLED);
            const masterHash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
            const res = enabled === 'true' && Boolean(masterHash);
            cachedLockEnabled = res;
            return res;
        } catch (e) {
            return false;
        }
    },

    async setLockEnabled(boolVal) {
        try {
            cachedLockEnabled = !!boolVal;
            await AsyncStorage.setItem(LEGACY_KEYS.ENABLED, boolVal ? 'true' : 'false');
        } catch (e) { }
    },

    async resetPinToDefaults() {
        try {
            await CryptoService.secureRemove(SECURE_KEYS.MASTER_PIN_HASH);
            await CryptoService.secureRemove(SECURE_KEYS.DECOY_PIN_HASH);
            await AsyncStorage.removeItem(LEGACY_KEYS.MASTER_PIN).catch(() => { });
            await AsyncStorage.removeItem(LEGACY_KEYS.DECOY_PIN).catch(() => { });
            await AsyncStorage.setItem(LEGACY_KEYS.ENABLED, 'false');
            cachedLockEnabled = false;
            runtimeIsLocked = false;
            runtimeDecoyMode = false;
            notifyListeners();
            return true;
        } catch (e) {
            console.warn('Failed to reset PIN to defaults:', e);
            return false;
        }
    },

    async hasMasterPin() {
        try {
            const hash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
            return Boolean(hash);
        } catch (e) {
            return false;
        }
    },

    async setMasterPin(pin) {
        try {
            const hash = await CryptoService.hashPin(String(pin));
            await CryptoService.secureSet(SECURE_KEYS.MASTER_PIN_HASH, hash);
            await AsyncStorage.removeItem(LEGACY_KEYS.MASTER_PIN).catch(() => { });
            cachedLockEnabled = true;
            await this.setLockEnabled(true);
        } catch (e) { }
    },

    async isSameAsMasterPin(candidatePin) {
        try {
            const masterHash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
            if (!masterHash) return false;
            return await CryptoService.verifyPinHash(String(candidatePin), masterHash);
        } catch (e) {
            return false;
        }
    },

    async hasDecoyPin() {
        try {
            const hash = await CryptoService.secureGet(SECURE_KEYS.DECOY_PIN_HASH);
            return Boolean(hash);
        } catch (e) {
            return false;
        }
    },

    async setDecoyPin(pin) {
        try {
            if (!pin) {
                await CryptoService.secureRemove(SECURE_KEYS.DECOY_PIN_HASH);
            } else {
                const hash = await CryptoService.hashPin(String(pin));
                await CryptoService.secureSet(SECURE_KEYS.DECOY_PIN_HASH, hash);
            }
            await AsyncStorage.removeItem(LEGACY_KEYS.DECOY_PIN).catch(() => { });
        } catch (e) { }
    },

    // --- Offline Hidden Sub-Vault (Brankas Terkunci) PIN Management ---
    async hasHiddenVaultPin() {
        try {
            const hash = await CryptoService.secureGet(SECURE_KEYS.HIDDEN_VAULT_PIN_HASH);
            return Boolean(hash);
        } catch (e) {
            return false;
        }
    },

    async setHiddenVaultPin(pin) {
        if (!pin) return false;
        try {
            const hash = await CryptoService.hashPin(String(pin));
            await CryptoService.secureSet(SECURE_KEYS.HIDDEN_VAULT_PIN_HASH, hash);
            return true;
        } catch (e) {
            return false;
        }
    },

    async verifyHiddenVaultPin(inputPin) {
        try {
            const hash = await CryptoService.secureGet(SECURE_KEYS.HIDDEN_VAULT_PIN_HASH);
            if (!hash) {
                // Fallback: if no dedicated sub-vault PIN yet, allow master PIN if set
                const masterHash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
                if (!masterHash) return false;
                return await CryptoService.verifyPinHash(String(inputPin), masterHash);
            }
            return await CryptoService.verifyPinHash(String(inputPin), hash);
        } catch (e) {
            return false;
        }
    },

    async getAutoLockTimeout() {
        try {
            const val = await AsyncStorage.getItem(LEGACY_KEYS.TIMEOUT);
            cachedTimeout = val || 'immediately';
            return cachedTimeout;
        } catch (e) {
            return 'immediately';
        }
    },

    async setAutoLockTimeout(timeoutVal) {
        try {
            cachedTimeout = timeoutVal;
            await AsyncStorage.setItem(LEGACY_KEYS.TIMEOUT, timeoutVal);
        } catch (e) { }
    },

    // --- PIN Verification (PBKDF2 Constant-Time) ---
    async verifyPin(inputPin) {
        try {
            const masterHash = await CryptoService.secureGet(SECURE_KEYS.MASTER_PIN_HASH);
            const decoyHash = await CryptoService.secureGet(SECURE_KEYS.DECOY_PIN_HASH);

            if (masterHash && (await CryptoService.verifyPinHash(String(inputPin), masterHash))) {
                runtimeDecoyMode = false;
                runtimeIsLocked = false;
                notifyListeners();
                return { success: true, type: 'master' };
            }

            if (decoyHash && (await CryptoService.verifyPinHash(String(inputPin), decoyHash))) {
                runtimeDecoyMode = true; // Activate harmless decoy vault!
                runtimeIsLocked = false;
                notifyListeners();
                return { success: true, type: 'decoy' };
            }

            return { success: false };
        } catch (e) {
            return { success: false };
        }
    },

    // --- Runtime Lock & Decoy State Management ---
    isDecoyMode() {
        return runtimeDecoyMode;
    },

    setDecoyMode(val) {
        runtimeDecoyMode = !!val;
        notifyListeners();
    },

    isAppCurrentlyLocked() {
        return runtimeIsLocked;
    },

    isAppLocked() {
        return runtimeIsLocked;
    },

    setAppLocked(boolVal) {
        runtimeIsLocked = !!boolVal;
        if (boolVal) {
            runtimeDecoyMode = false;
            // ZERO-LEAK INVARIANT: Wipe all transient decrypted photos/videos whenever app locks!
            triggerCacheWipeIfLocked();
        }
        notifyListeners();
    },

    subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    },

    recordBackgroundTime() {
        lastBackgroundTime = Date.now();
    },

    suppressNextAutoLock(durationMs = 15000) {
        suppressAutoLockUntil = Date.now() + durationMs;
    },

    isAutoLockSuppressed() {
        return Date.now() < suppressAutoLockUntil;
    },

    shouldLockOnForeground(timeoutSetting = 'immediately') {
        if (Date.now() < suppressAutoLockUntil) return false;
        if (!lastBackgroundTime) return true;
        const elapsedSeconds = (Date.now() - lastBackgroundTime) / 1000;

        if (timeoutSetting === 'immediately') return true;
        if (timeoutSetting === '1min') return elapsedSeconds >= 60;
        if (timeoutSetting === '5min') return elapsedSeconds >= 300;

        return true;
    },
};

export function useDecoyMode() {
    const [isDecoy, setIsDecoy] = useState(SecurityService.isDecoyMode());

    useEffect(() => {
        setIsDecoy(SecurityService.isDecoyMode());

        const unsubscribe = SecurityService.subscribe(({ isDecoy: nextDecoy }) => {
            setIsDecoy(nextDecoy);
        });
        return unsubscribe;
    }, []);

    return isDecoy;
}

export function useAppLocked() {
    const [isLocked, setIsLocked] = useState(SecurityService.isAppCurrentlyLocked());

    useEffect(() => {
        setIsLocked(SecurityService.isAppCurrentlyLocked());

        const unsubscribe = SecurityService.subscribe(({ isLocked: nextLocked }) => {
            setIsLocked(nextLocked);
        });
        return unsubscribe;
    }, []);

    return isLocked;
}
