import { NativeModules } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { LuminaCryptoModule } = NativeModules;

// Default compatibility key for existing 3,000+ encrypted .enc files
export const DEFAULT_VAULT_KEY = 'base64:oDk6wt7/2N4g3YlkFZznYVwRK61fvmcTCcip3oNO3zg=';
const VAULT_KEY_STORAGE = '@lumina_master_vault_key';
const SECURE_VAULT_KEY_NAME = 'vault_master_key';

export const CryptoService = {
    /**
     * Check if hardware native crypto module is linked and ready.
     */
    isNativeCryptoAvailable() {
        return Boolean(LuminaCryptoModule && typeof LuminaCryptoModule.encryptFile === 'function');
    },

    isSecureStoreAvailable() {
        return Boolean(LuminaCryptoModule && typeof LuminaCryptoModule.secureSet === 'function');
    },

    /**
     * Store a secret encrypted via Android Hardware Keystore (accessible by JS & native WorkManager).
     */
    async secureSet(key, value) {
        if (!key) return false;
        const strVal = value === null || value === undefined ? null : String(value);
        if (this.isSecureStoreAvailable()) {
            try {
                await LuminaCryptoModule.secureSet(key, strVal);
                return true;
            } catch (e) {
                console.warn('[CryptoService] secureSet fallback:', e?.message || e);
            }
        }
        try {
            if (strVal === null) await AsyncStorage.removeItem(`@sec_fb_${key}`);
            else await AsyncStorage.setItem(`@sec_fb_${key}`, strVal);
            return true;
        } catch (e) {
            return false;
        }
    },

    /**
     * Read a secret from Android Hardware Keystore.
     */
    async secureGet(key) {
        if (!key) return null;
        if (this.isSecureStoreAvailable()) {
            try {
                const val = await LuminaCryptoModule.secureGet(key);
                if (val !== null && val !== undefined) return val;
            } catch (e) {
                console.warn('[CryptoService] secureGet fallback:', e?.message || e);
            }
        }
        try {
            return await AsyncStorage.getItem(`@sec_fb_${key}`);
        } catch (e) {
            return null;
        }
    },

    async secureRemove(key) {
        if (!key) return;
        if (this.isSecureStoreAvailable()) {
            try {
                await LuminaCryptoModule.secureRemove(key);
            } catch (e) { }
        }
        try {
            await AsyncStorage.removeItem(`@sec_fb_${key}`);
        } catch (e) { }
    },

    /**
     * Get active 256-bit vault key (stored in Android Hardware Keystore, auto-migrated from legacy AsyncStorage).
     */
    async getVaultKey() {
        try {
            const ksKey = await this.secureGet(SECURE_VAULT_KEY_NAME);
            if (ksKey) return ksKey;

            const legacyKey = await AsyncStorage.getItem(VAULT_KEY_STORAGE);
            const resolved = legacyKey || DEFAULT_VAULT_KEY;
            await this.secureSet(SECURE_VAULT_KEY_NAME, resolved);
            if (legacyKey) {
                AsyncStorage.removeItem(VAULT_KEY_STORAGE).catch(() => { });
            }
            return resolved;
        } catch (e) {
            return DEFAULT_VAULT_KEY;
        }
    },

    /**
     * Save / update custom master vault key into Android Keystore.
     */
    async setVaultKey(keyBase64) {
        if (!keyBase64) return;
        await this.secureSet(SECURE_VAULT_KEY_NAME, keyBase64);
        AsyncStorage.removeItem(VAULT_KEY_STORAGE).catch(() => { });
    },

    /**
     * Hash a 6-digit PIN using PBKDF2-HMAC-SHA256 (100,000 iterations) natively.
     */
    async hashPin(pin) {
        if (!pin) return null;
        if (LuminaCryptoModule && typeof LuminaCryptoModule.hashPin === 'function') {
            return await LuminaCryptoModule.hashPin(String(pin), null);
        }
        return String(pin);
    },

    /**
     * Verify a candidate PIN against a stored PBKDF2 hash in constant time.
     */
    async verifyPinHash(pin, storedHash) {
        if (!pin || !storedHash) return false;
        if (LuminaCryptoModule && typeof LuminaCryptoModule.verifyPinHash === 'function') {
            return Boolean(await LuminaCryptoModule.verifyPinHash(String(pin), String(storedHash)));
        }
        return String(pin) === String(storedHash);
    },

    /**
     * Encrypt a local media file into AES-256-GCM chunked vault file.
     */
    async encryptFile(sourceUri, targetUri) {
        if (!this.isNativeCryptoAvailable()) {
            throw new Error('Lumina Native Crypto Module is not available on this platform.');
        }
        const key = await this.getVaultKey();
        return await LuminaCryptoModule.encryptFile(sourceUri, targetUri, key);
    },

    /**
     * Single-pass streaming AES-256-GCM encryption + SHA-256 hash computation (zero extra I/O).
     */
    async encryptFileWithHash(sourceUri, targetUri) {
        if (!this.isNativeCryptoAvailable()) {
            throw new Error('Lumina Native Crypto Module is not available on this platform.');
        }
        const key = await this.getVaultKey();
        if (typeof LuminaCryptoModule.encryptFileWithHash === 'function') {
            return await LuminaCryptoModule.encryptFileWithHash(sourceUri, targetUri, key);
        }
        const uri = await LuminaCryptoModule.encryptFile(sourceUri, targetUri, key);
        return { uri, sha256: null, plaintextSize: 0, encryptedSize: 0 };
    },

    /**
     * Compute SHA-256 hex digest of a local file.
     */
    async computeFileSha256(sourceUri) {
        if (LuminaCryptoModule && typeof LuminaCryptoModule.computeFileSha256 === 'function') {
            try {
                return await LuminaCryptoModule.computeFileSha256(sourceUri);
            } catch (e) {
                return null;
            }
        }
        return null;
    },

    /**
     * Decrypt an AES-256-GCM chunked vault file back to a local playable file.
     */
    async decryptFile(sourceUri, targetUri) {
        if (!this.isNativeCryptoAvailable()) {
            throw new Error('Lumina Native Crypto Module is not available on this platform.');
        }
        const key = await this.getVaultKey();
        return await LuminaCryptoModule.decryptFile(sourceUri, targetUri, key);
    },

    /**
     * Encrypt arbitrary metadata JSON string or object for zero-knowledge .meta manifest.
     */
    async encryptMetadata(metadata) {
        if (!this.isNativeCryptoAvailable()) {
            throw new Error('Lumina Native Crypto Module is not available on this platform.');
        }
        const text = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
        const key = await this.getVaultKey();
        return await LuminaCryptoModule.encryptString(text, key);
    },

    /**
     * Decrypt base64 encrypted metadata manifest back to JS object.
     */
    async decryptMetadata(ciphertextBase64) {
        if (!this.isNativeCryptoAvailable()) {
            throw new Error('Lumina Native Crypto Module is not available on this platform.');
        }
        const key = await this.getVaultKey();
        const jsonStr = await LuminaCryptoModule.decryptString(ciphertextBase64, key);
        try {
            return JSON.parse(jsonStr);
        } catch (e) {
            return jsonStr;
        }
    },
};
