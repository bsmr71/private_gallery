import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_CONFIG } from '../constants/config';

const KEYS = {
    TOKEN: '@gallery_auth_token',
    USER: '@gallery_user',
    API_URL: '@gallery_api_url',
};

export const StorageService = {
    async getToken() {
        try {
            return await AsyncStorage.getItem(KEYS.TOKEN);
        } catch (e) {
            return null;
        }
    },

    async setToken(token) {
        try {
            await AsyncStorage.setItem(KEYS.TOKEN, token);
            const { MediaUrlHelper } = require('./mediaUrl');
            MediaUrlHelper.setToken(token);
        } catch (e) {}
    },

    async removeToken() {
        try {
            await AsyncStorage.removeItem(KEYS.TOKEN);
            const { MediaUrlHelper } = require('./mediaUrl');
            MediaUrlHelper.setToken(null);
        } catch (e) {}
    },

    async getUser() {
        try {
            const raw = await AsyncStorage.getItem(KEYS.USER);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    },

    async setUser(user) {
        try {
            await AsyncStorage.setItem(KEYS.USER, JSON.stringify(user));
        } catch (e) {}
    },

    async removeUser() {
        try {
            await AsyncStorage.removeItem(KEYS.USER);
        } catch (e) {}
    },

    async getApiUrl() {
        try {
            const custom = await AsyncStorage.getItem(KEYS.API_URL);
            return custom || DEFAULT_CONFIG.apiBaseUrl;
        } catch (e) {
            return DEFAULT_CONFIG.apiBaseUrl;
        }
    },

    async setApiUrl(url) {
        try {
            await AsyncStorage.setItem(KEYS.API_URL, url);
            const { MediaUrlHelper } = require('./mediaUrl');
            MediaUrlHelper.setApiUrl(url);
        } catch (e) {}
    },

    async clearAll() {
        try {
            await AsyncStorage.multiRemove([KEYS.TOKEN, KEYS.USER]);
            const { MediaUrlHelper } = require('./mediaUrl');
            MediaUrlHelper.setToken(null);
        } catch (e) {}
    },

    // Vault Sync Settings
    async getVaultFolderName() {
        try {
            const name = await AsyncStorage.getItem('@vault_folder_name');
            return name || 'PrivateVault';
        } catch (e) {
            return 'PrivateVault';
        }
    },

    async setVaultFolderName(name) {
        try {
            await AsyncStorage.setItem('@vault_folder_name', name || 'PrivateVault');
        } catch (e) {}
    },

    async getVaultDirectoryUri() {
        try {
            return await AsyncStorage.getItem('@vault_directory_uri');
        } catch (e) {
            return null;
        }
    },

    async setVaultDirectoryUri(uri) {
        try {
            const { CryptoService } = require('./cryptoService');
            if (uri) {
                await AsyncStorage.setItem('@vault_directory_uri', uri);
                await CryptoService.secureSet('vault_folder_uri', uri);
            } else {
                await AsyncStorage.removeItem('@vault_directory_uri');
                await CryptoService.secureRemove('vault_folder_uri');
            }
        } catch (e) {}
    },

    async getAutoDeleteLocal() {
        try {
            const val = await AsyncStorage.getItem('@vault_auto_delete_local');
            return val !== null ? val === 'true' : true; // Default true (zero footprint)
        } catch (e) {
            return true;
        }
    },

    async setAutoDeleteLocal(boolVal) {
        try {
            await AsyncStorage.setItem('@vault_auto_delete_local', boolVal ? 'true' : 'false');
            const { CryptoService } = require('./cryptoService');
            await CryptoService.secureSet('auto_delete_local', boolVal ? 'true' : 'false');
        } catch (e) {}
    },

    async getWifiOnlyBackup() {
        try {
            const val = await AsyncStorage.getItem('@vault_wifi_only_backup');
            return val === 'true'; // Default false (Wi-Fi + Cellular)
        } catch (e) {
            return false;
        }
    },

    async setWifiOnlyBackup(boolVal) {
        try {
            await AsyncStorage.setItem('@vault_wifi_only_backup', boolVal ? 'true' : 'false');
            const { CryptoService } = require('./cryptoService');
            await CryptoService.secureSet('wifi_only_backup', boolVal ? 'true' : 'false');
        } catch (e) {}
    },

    async getAutoSyncOnOpen() {
        try {
            const val = await AsyncStorage.getItem('@vault_auto_sync_on_open');
            return val !== 'false'; // Default true for seamless experience
        } catch (e) {
            return true;
        }
    },

    async setAutoSyncOnOpen(boolVal) {
        try {
            await AsyncStorage.setItem('@vault_auto_sync_on_open', boolVal ? 'true' : 'false');
        } catch (e) {}
    },

    async getAutoSyncEnabled() {
        return this.getAutoSyncOnOpen();
    },

    async setAutoSyncEnabled(boolVal) {
        return this.setAutoSyncOnOpen(boolVal);
    },

    async getSyncedAssetIds() {
        try {
            const raw = await AsyncStorage.getItem('@vault_synced_asset_ids');
            return raw ? JSON.parse(raw) : [];
        } catch (e) {
            return [];
        }
    },

    async addSyncedAssetIds(newIds) {
        try {
            const current = await this.getSyncedAssetIds();
            const set = new Set([...current, ...newIds]);
            await AsyncStorage.setItem('@vault_synced_asset_ids', JSON.stringify(Array.from(set)));
        } catch (e) {}
    },

    async clearSyncedAssetIds() {
        try {
            await AsyncStorage.removeItem('@vault_synced_asset_ids');
        } catch (e) {}
    },

    // Local Vault Offline Cache Setting (Default true: instant playback from local private sandbox)
    async getKeepLocalVault() {
        try {
            const val = await AsyncStorage.getItem('@vault_keep_local_vault');
            return val !== 'false'; // Default true for instant 0.05s playback
        } catch (e) {
            return true;
        }
    },

    async setKeepLocalVault(boolVal) {
        try {
            await AsyncStorage.setItem('@vault_keep_local_vault', boolVal ? 'true' : 'false');
        } catch (e) {}
    },

    // Background Sync setting (Allows syncing when app is closed / minimized)
    async getBackgroundSyncEnabled() {
        try {
            const val = await AsyncStorage.getItem('@vault_background_sync_enabled');
            return val !== 'false'; // Default enabled
        } catch (e) {
            return true;
        }
    },

    async setBackgroundSyncEnabled(boolVal) {
        try {
            await AsyncStorage.setItem('@vault_background_sync_enabled', boolVal ? 'true' : 'false');
            const { CryptoService } = require('./cryptoService');
            await CryptoService.secureSet('background_sync_enabled', boolVal ? 'true' : 'false');
        } catch (e) {}
    },

    // Download Wi-Fi Only setting (Default false: allow downloading on BOTH Cellular Data & Wi-Fi!)
    async getWifiOnlyDownload() {
        try {
            const val = await AsyncStorage.getItem('@vault_wifi_only_download');
            return val === 'true'; // Default false (Wi-Fi & Cellular Data allowed)
        } catch (e) {
            return false;
        }
    },

    async setWifiOnlyDownload(boolVal) {
        try {
            const str = boolVal ? 'true' : 'false';
            await AsyncStorage.setItem('@vault_wifi_only_download', str);
            const { CryptoService } = require('./cryptoService');
            await CryptoService.secureSet('wifi_only_download', str);
        } catch (e) {}
    },

    // Active Chunk Upload Session Persistence (for resuming interrupted large uploads)
    async getActiveChunkSession(fileUri) {
        try {
            const raw = await AsyncStorage.getItem(`@chunk_session_${encodeURIComponent(fileUri)}`);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    },

    async setActiveChunkSession(fileUri, sessionData) {
        try {
            await AsyncStorage.setItem(
                `@chunk_session_${encodeURIComponent(fileUri)}`,
                JSON.stringify(sessionData)
            );
        } catch (e) {}
    },

    async clearActiveChunkSession(fileUri) {
        try {
            await AsyncStorage.removeItem(`@chunk_session_${encodeURIComponent(fileUri)}`);
        } catch (e) {}
    },
};

