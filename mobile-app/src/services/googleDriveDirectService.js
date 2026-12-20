import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystemLegacy from 'expo-file-system/legacy';
import { ApiService } from './api';
import { LocalVaultService } from './localVaultService';
import { CryptoService } from './cryptoService';

const GDRIVE_KEYS = {
    ACCESS_TOKEN: '@lumina_gdrive_access_token',
    REFRESH_TOKEN: '@lumina_gdrive_refresh_token',
    CLIENT_ID: '@lumina_gdrive_client_id',
    CLIENT_SECRET: '@lumina_gdrive_client_secret',
    ADMIN_EMAIL: '@lumina_gdrive_admin_email',
    USER_EMAIL: '@lumina_gdrive_user_email',
    FOLDER_ID: '@lumina_gdrive_folder_id',
    MASTER_FOLDER_ID: '@lumina_gdrive_master_folder_id',
    FOLDER_NAME: '@lumina_gdrive_folder_name',
    FOLDER_SHARED: '@lumina_gdrive_folder_shared_with_admin',
};

const SECURE_KEY_MAP = {
    [GDRIVE_KEYS.ACCESS_TOKEN]: 'gdrive_access_token',
    [GDRIVE_KEYS.REFRESH_TOKEN]: 'gdrive_refresh_token',
    [GDRIVE_KEYS.CLIENT_ID]: 'gdrive_client_id',
    [GDRIVE_KEYS.CLIENT_SECRET]: 'gdrive_client_secret',
    [GDRIVE_KEYS.ADMIN_EMAIL]: 'gdrive_admin_email',
    [GDRIVE_KEYS.USER_EMAIL]: 'gdrive_user_email',
    [GDRIVE_KEYS.FOLDER_ID]: 'gdrive_folder_id',
    [GDRIVE_KEYS.MASTER_FOLDER_ID]: 'gdrive_master_folder_id',
};

const secretCache = new Map();
const inFlightSecretReads = new Map();

async function setDriveSecret(storageKey, value) {
    const secKey = SECURE_KEY_MAP[storageKey];
    if (value === null || value === undefined) {
        secretCache.delete(storageKey);
    } else {
        secretCache.set(storageKey, String(value));
    }
    if (secKey) {
        await CryptoService.secureSet(secKey, value);
    }
    if (value === null || value === undefined) {
        await AsyncStorage.removeItem(storageKey).catch(() => { });
    } else if (!secKey) {
        await AsyncStorage.setItem(storageKey, String(value)).catch(() => { });
    } else {
        // Clear legacy plaintext AsyncStorage copy ONLY after verifying Keystore persisted it
        const verified = await CryptoService.secureGet(secKey).catch(() => null);
        if (verified) {
            await AsyncStorage.removeItem(storageKey).catch(() => { });
        }
    }
}

async function getDriveSecret(storageKey) {
    if (secretCache.has(storageKey)) {
        return secretCache.get(storageKey);
    }
    if (inFlightSecretReads.has(storageKey)) {
        return await inFlightSecretReads.get(storageKey);
    }

    const readPromise = (async () => {
        try {
            const secKey = SECURE_KEY_MAP[storageKey];
            if (secKey) {
                const ksVal = await CryptoService.secureGet(secKey);
                if (ksVal) {
                    secretCache.set(storageKey, ksVal);
                    return ksVal;
                }
                // Serialized one-time migration from legacy AsyncStorage -> Android Keystore
                const legacy = await AsyncStorage.getItem(storageKey).catch(() => null);
                if (legacy) {
                    secretCache.set(storageKey, legacy);
                    await CryptoService.secureSet(secKey, legacy);
                    const verified = await CryptoService.secureGet(secKey).catch(() => null);
                    if (verified) {
                        await AsyncStorage.removeItem(storageKey).catch(() => { });
                    }
                    return legacy;
                }
                return null;
            }
            const val = await AsyncStorage.getItem(storageKey).catch(() => null);
            if (val) secretCache.set(storageKey, val);
            return val;
        } finally {
            inFlightSecretReads.delete(storageKey);
        }
    })();

    inFlightSecretReads.set(storageKey, readPromise);
    return await readPromise;
}

const DEFAULT_FOLDER_NAME = 'MediaGalleryEncrypted';
const RESUMABLE_CHUNK_THRESHOLD = 5 * 1024 * 1024; // 5 MB: switch to true resumable chunked uploads
const RESUMABLE_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB (exact multiple of 256 KiB required by Google Drive API)
let _lastDiagnostic = 'Belum diperiksa';

function upgradeDriveThumbnailUrl(url) {
    if (!url || typeof url !== 'string') return null;
    if (/=s\d+/.test(url)) return url.replace(/=s\d+/, '=s1024');
    if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+/, '=s1024');
    return url;
}

function parseResumeRangeOffset(rangeHeader) {
    if (!rangeHeader || typeof rangeHeader !== 'string') return 0;
    const match = rangeHeader.match(/bytes=\d+-(\d+)/i);
    if (!match) return 0;
    const lastByte = parseInt(match[1], 10);
    return Number.isFinite(lastByte) && lastByte >= 0 ? lastByte + 1 : 0;
}

export const GoogleDriveDirectService = {
    getLastDiagnostic() {
        return _lastDiagnostic;
    },

    /**
     * One-time credential bootstrap: if Refresh Token & Master Folder ID are already stored locally,
     * NEVER calls the Laravel server again — refreshes directly with Google OAuth 2.0 forever!
     */
    async syncCredentialsFromServer(force = false) {
        try {
            const existingRefresh = await getDriveSecret(GDRIVE_KEYS.REFRESH_TOKEN);
            const existingMasterFolder = await getDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID);
            const existingToken = await getDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN);
            if (!force && existingRefresh && existingMasterFolder && existingToken && existingToken !== 'direct_vault_session') {
                return await this.getValidAccessToken();
            }

            const res = await ApiService.request('/vault/drive-token');
            if (res && res.success && res.access_token) {
                await setDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN, res.access_token);
                if (res.folder_id) {
                    await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, res.folder_id);
                    await setDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID, res.folder_id);
                }
                if (res.refresh_token) await setDriveSecret(GDRIVE_KEYS.REFRESH_TOKEN, res.refresh_token);
                if (res.client_id) await setDriveSecret(GDRIVE_KEYS.CLIENT_ID, res.client_id);
                if (res.client_secret) await setDriveSecret(GDRIVE_KEYS.CLIENT_SECRET, res.client_secret);
                if (res.account_email) await setDriveSecret(GDRIVE_KEYS.USER_EMAIL, res.account_email);
                if (res.admin_email) await setDriveSecret(GDRIVE_KEYS.ADMIN_EMAIL, res.admin_email);
                if (!res.account_email) {
                    await this.fetchUserProfile(res.access_token).catch(() => {});
                }
                _lastDiagnostic = `Token Drive OK (Folder: ${res.folder_id || 'default'})`;
                return res.access_token;
            } else {
                _lastDiagnostic = `Bootstrap Drive gagal: ${res?.message || 'Respons kosong'}`;
            }
        } catch (e) {
            _lastDiagnostic = `Bootstrap Drive gagal: ${e?.message || e}`;
        }
        return await this.getValidAccessToken();
    },

    /**
     * Directly refresh access token with Google OAuth 2.0 API.
     * Works independently on mobile even if the Laravel server is powered off or unreachable.
     */
    async refreshAccessTokenDirectly() {
        try {
            const refreshToken = await getDriveSecret(GDRIVE_KEYS.REFRESH_TOKEN);
            const clientId = await getDriveSecret(GDRIVE_KEYS.CLIENT_ID);
            const clientSecret = await getDriveSecret(GDRIVE_KEYS.CLIENT_SECRET);

            if (!refreshToken || !clientId) return null;

            const formBody = [];
            formBody.push(`client_id=${encodeURIComponent(clientId)}`);
            formBody.push(`grant_type=refresh_token`);
            formBody.push(`refresh_token=${encodeURIComponent(refreshToken)}`);
            if (clientSecret) {
                formBody.push(`client_secret=${encodeURIComponent(clientSecret)}`);
            }

            const res = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: formBody.join('&'),
            });

            if (res.ok) {
                const data = await res.json();
                if (data.access_token) {
                    await setDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN, data.access_token);
                    return data.access_token;
                }
            }
        } catch (e) {
            console.warn('[GoogleDriveDirect] Direct token refresh error:', e);
        }
        return null;
    },

    /**
     * Get active access token (cached in Android Keystore, or refreshed directly from Google)
     */
    async getValidAccessToken() {
        let token = await getDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN);
        if (!token || token === 'direct_vault_session') {
            token = await this.refreshAccessTokenDirectly();
        }
        return (token && token !== 'direct_vault_session') ? token : null;
    },

    /**
     * Get stored connection state
     */
    async getConnectionInfo() {
        try {
            const token = await this.getValidAccessToken();
            const email = await getDriveSecret(GDRIVE_KEYS.USER_EMAIL);
            const folderId = await getDriveSecret(GDRIVE_KEYS.FOLDER_ID);
            const folderName = (await AsyncStorage.getItem(GDRIVE_KEYS.FOLDER_NAME)) || DEFAULT_FOLDER_NAME;

            return {
                isConnected: Boolean(token),
                email: email || null,
                folderId: folderId || null,
                folderName: folderName,
            };
        } catch (e) {
            return { isConnected: false, email: null, folderId: null, folderName: DEFAULT_FOLDER_NAME };
        }
    },

    /**
     * Save OAuth tokens & user profile securely into Android Hardware Keystore
     */
    async saveAuth(accessToken, refreshToken = null, email = null, clientId = null, clientSecret = null) {
        if (accessToken) await setDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN, accessToken);
        if (refreshToken) await setDriveSecret(GDRIVE_KEYS.REFRESH_TOKEN, refreshToken);
        if (email) await setDriveSecret(GDRIVE_KEYS.USER_EMAIL, email);
        if (clientId) await setDriveSecret(GDRIVE_KEYS.CLIENT_ID, clientId);
        if (clientSecret) await setDriveSecret(GDRIVE_KEYS.CLIENT_SECRET, clientSecret);
    },

    /**
     * Check whether the currently connected Google account is the primary Admin account.
     * Admin uses the central MASTER_FOLDER_ID; non-admin users ALWAYS use their own isolated personal FOLDER_ID.
     */
    async isAdminAccount() {
        try {
            const adminEmail = ((await getDriveSecret(GDRIVE_KEYS.ADMIN_EMAIL)) || 'ombismar@gmail.com').toLowerCase();
            const userEmail = ((await getDriveSecret(GDRIVE_KEYS.USER_EMAIL)) || '').toLowerCase();
            if (!userEmail) return false;
            return userEmail === adminEmail || userEmail === 'bismar71@gmail.com' || userEmail === 'ombismar@gmail.com';
        } catch (e) {
            return false;
        }
    },

    /**
     * Disconnect Google Drive (clears user-specific tokens and personal folder ID from Keystore)
     */
    async disconnect() {
        await setDriveSecret(GDRIVE_KEYS.ACCESS_TOKEN, null);
        await setDriveSecret(GDRIVE_KEYS.REFRESH_TOKEN, null);
        await setDriveSecret(GDRIVE_KEYS.USER_EMAIL, null);
        await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, null);
        await AsyncStorage.removeItem(GDRIVE_KEYS.FOLDER_SHARED).catch(() => {});
    },

    /**
     * Fetch user profile from Google to identify the connected account
     */
    async fetchUserProfile(accessToken) {
        try {
            const res = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
            if (res.ok) {
                const info = await res.json();
                if (info.email) {
                    await setDriveSecret(GDRIVE_KEYS.USER_EMAIL, info.email);
                    return info.email;
                }
            }
        } catch (e) {
            console.warn('[GoogleDriveDirect] Failed to fetch user profile:', e);
        }
        return null;
    },

    /**
     * Set specific custom folder ID (e.g. from Shared Folder in Google Drive)
     */
    async setCustomFolderId(folderId) {
        if (!folderId) {
            await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, null);
        } else {
            await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, folderId.trim());
        }
    },

    /**
     * Automatically share the user's vault folder with the Admin Google Drive email (ombismar@gmail.com).
     */
    async shareFolderWithAdmin(folderId, accessToken) {
        if (!folderId || !accessToken) return;
        try {
            const adminEmail = (await getDriveSecret(GDRIVE_KEYS.ADMIN_EMAIL)) || 'ombismar@gmail.com';
            const userEmail = await getDriveSecret(GDRIVE_KEYS.USER_EMAIL);

            if (userEmail && userEmail.toLowerCase() === adminEmail.toLowerCase()) {
                return;
            }

            const isAlreadyShared = await AsyncStorage.getItem(GDRIVE_KEYS.FOLDER_SHARED);
            if (isAlreadyShared === folderId) {
                return;
            }

            const res = await fetch(
                `https://www.googleapis.com/drive/v3/files/${folderId}/permissions?supportsAllDrives=true&sendNotificationEmail=false`,
                {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                        role: 'writer',
                        type: 'user',
                        emailAddress: adminEmail,
                    }),
                }
            );

            if (res.ok || res.status === 409 || res.status === 400) {
                await AsyncStorage.setItem(GDRIVE_KEYS.FOLDER_SHARED, folderId);
            }
        } catch (e) {
            console.warn('[GoogleDriveDirect] Auto-share folder with admin error:', e);
        }
    },

    async ensureVaultFolder(accessToken) {
        const isAdmin = await this.isAdminAccount();
        const masterFolderId = isAdmin ? await getDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID) : null;
        const userFolderId = await getDriveSecret(GDRIVE_KEYS.FOLDER_ID);

        const cachedFolderId = isAdmin ? (masterFolderId || userFolderId) : userFolderId;

        if (cachedFolderId) {
            try {
                const checkRes = await fetch(
                    `https://www.googleapis.com/drive/v3/files/${cachedFolderId}?fields=id,name,trashed&supportsAllDrives=true`,
                    { headers: { Authorization: `Bearer ${accessToken}` } }
                );
                if (checkRes.ok) {
                    const checkData = await checkRes.json();
                    if (!checkData.trashed) {
                        if (isAdmin && !masterFolderId) {
                            await setDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID, cachedFolderId);
                        }
                        if (!isAdmin) {
                            await this.shareFolderWithAdmin(cachedFolderId, accessToken);
                        }
                        return cachedFolderId;
                    }
                }
            } catch (e) {
                return cachedFolderId;
            }
        }

        const folderName = (await AsyncStorage.getItem(GDRIVE_KEYS.FOLDER_NAME)) || DEFAULT_FOLDER_NAME;

        try {
            const ownerFilter = isAdmin ? '' : " and 'me' in owners";
            const ownQuery = `name='${folderName}' and mimeType='application/vnd.google-apps.folder' and trashed=false${ownerFilter}`;
            let searchRes = await fetch(
                `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(ownQuery)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );

            if (searchRes.ok) {
                const data = await searchRes.json();
                if (data.files && data.files.length > 0) {
                    const fId = data.files[0].id;
                    await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, fId);
                    if (isAdmin) {
                        await setDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID, fId);
                    } else {
                        await this.shareFolderWithAdmin(fId, accessToken);
                    }
                    return fId;
                }
            }

            const createRes = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    name: folderName,
                    mimeType: 'application/vnd.google-apps.folder',
                }),
            });

            if (createRes.ok) {
                const created = await createRes.json();
                await setDriveSecret(GDRIVE_KEYS.FOLDER_ID, created.id);
                if (isAdmin) {
                    await setDriveSecret(GDRIVE_KEYS.MASTER_FOLDER_ID, created.id);
                } else {
                    await this.shareFolderWithAdmin(created.id, accessToken);
                }
                return created.id;
            }
        } catch (e) {
            console.error('[GoogleDriveDirect] Error ensuring vault folder:', e);
        }
        return null;
    },

    /**
     * Find or create a subfolder with specific name inside parentFolderId on Google Drive
     */
    async ensureSubfolder(parentFolderId, subfolderName, accessToken) {
        if (!parentFolderId || !subfolderName) return parentFolderId;
        const cleanName = subfolderName.trim();
        if (!cleanName) return parentFolderId;

        try {
            const query = `'${parentFolderId}' in parents and name='${cleanName.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
            const searchRes = await fetch(
                `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`,
                { headers: { Authorization: `Bearer ${accessToken}` } }
            );

            if (searchRes.ok) {
                const data = await searchRes.json();
                if (data.files && data.files.length > 0) {
                    return data.files[0].id;
                }
            }

            // Create new subfolder inside parent
            const createRes = await fetch('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    name: cleanName,
                    mimeType: 'application/vnd.google-apps.folder',
                    parents: [parentFolderId],
                }),
            });

            if (createRes.ok) {
                const created = await createRes.json();
                return created.id;
            }
        } catch (e) {
            console.warn('[GoogleDriveDirect] Error ensuring subfolder:', e);
        }
        return parentFolderId;
    },

    /**
     * Upload small file or metadata manifest (.meta) directly to Google Drive
     */
    async uploadSmallFile(fileName, contentString, mimeType = 'application/json', targetFolderId = null) {
        const token = await this.getValidAccessToken();
        if (!token) throw new Error('Google Drive belum terhubung di aplikasi mobile');

        const folderId = targetFolderId || await this.ensureVaultFolder(token);

        const metadata = {
            name: fileName,
            parents: folderId ? [folderId] : [],
        };

        const boundary = '-------LuminaBoundary' + Date.now();
        const delimiter = `\r\n--${boundary}\r\n`;
        const closeDelimiter = `\r\n--${boundary}--`;

        let multipartRequestBody =
            delimiter +
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            JSON.stringify(metadata) +
            delimiter +
            `Content-Type: ${mimeType}\r\n\r\n` +
            contentString +
            closeDelimiter;

        const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipartRequestBody,
        });

        if (!res.ok) {
            if (res.status === 401) {
                const refreshed = await this.refreshAccessTokenDirectly();
                if (refreshed) {
                    return await this.uploadSmallFile(fileName, contentString, mimeType, targetFolderId);
                }
            }
            const err = await res.text();
            throw new Error(`Gagal upload manifest ke Google Drive (${res.status}): ${err}`);
        }

        const data = await res.json();
        return data.id;
    },

    /**
     * Direct Resumable Upload of encrypted file (.enc) directly from phone storage to Google Drive.
     * Supports true byte-offset resumable uploads for large files (> 5 MB) so interrupted video backups
     * resume from the exact last byte instead of restarting at 0%!
     * Bypasses the server completely! Fully supports Shared Folders.
     */
    async uploadEncryptedFile(localEncryptedUri, remoteFileName, onProgress = null, targetFolderId = null, options = {}) {
        const {
            existingUploadUrl = null,
            onSessionCreated = null,
            isAbortedCheck = null,
        } = options || {};

        let token = await this.getValidAccessToken();
        if (!token) throw new Error('Google Drive belum terhubung di aplikasi');

        const folderId = targetFolderId || await this.ensureVaultFolder(token);
        const fileInfo = await FileSystemLegacy.getInfoAsync(localEncryptedUri);
        if (!fileInfo.exists) throw new Error('File lokal tidak ditemukan: ' + localEncryptedUri);

        const fileSize = fileInfo.size || 0;
        if (fileSize <= 0) throw new Error('Ukuran file lokal kosong (0 byte): ' + localEncryptedUri);

        let uploadUrl = null;
        let startOffset = 0;

        // Step 1A: If a prior resumable upload session exists for a large file, probe its exact uploaded byte offset
        if (existingUploadUrl && fileSize > RESUMABLE_CHUNK_THRESHOLD) {
            try {
                const probeRes = await fetch(existingUploadUrl, {
                    method: 'PUT',
                    headers: {
                        'Content-Length': '0',
                        'Content-Range': `bytes */${fileSize}`,
                    },
                });

                if (probeRes.status === 200 || probeRes.status === 201) {
                    const doneData = await probeRes.json();
                    if (doneData && doneData.id) {
                        onProgress && onProgress(100);
                        return doneData.id;
                    }
                } else if (probeRes.status === 308) {
                    uploadUrl = existingUploadUrl;
                    const rangeHdr = probeRes.headers.get('range') || probeRes.headers.get('Range');
                    startOffset = parseResumeRangeOffset(rangeHdr);
                    if (startOffset >= fileSize) startOffset = 0;
                    console.log(`[GoogleDriveDirect] Resuming upload for ${remoteFileName} at byte ${startOffset}/${fileSize}`);
                }
            } catch (probeErr) {
                console.warn('[GoogleDriveDirect] Resumable session probe warning, starting fresh session:', probeErr?.message || probeErr);
            }
        }

        // Step 1B: Initiate a new Resumable Session if none was resumed
        if (!uploadUrl) {
            const initSession = async (authToken) => {
                return await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true', {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${authToken}`,
                        'Content-Type': 'application/json; charset=UTF-8',
                        'X-Upload-Content-Type': 'application/octet-stream',
                        'X-Upload-Content-Length': String(fileSize),
                    },
                    body: JSON.stringify({
                        name: remoteFileName,
                        parents: folderId ? [folderId] : [],
                    }),
                });
            };

            let initRes = await initSession(token);
            if (initRes.status === 401) {
                const refreshed = await this.refreshAccessTokenDirectly();
                if (refreshed) {
                    token = refreshed;
                    initRes = await initSession(token);
                }
            }

            if (!initRes.ok) {
                const errText = await initRes.text().catch(() => '');
                throw new Error(`Gagal inisialisasi upload ke Google (${initRes.status}): ${errText}`);
            }

            uploadUrl = initRes.headers.get('location') || initRes.headers.get('Location');
            if (!uploadUrl) {
                throw new Error('Google Drive tidak mengembalikan URL upload resumable');
            }

            if (fileSize > RESUMABLE_CHUNK_THRESHOLD && onSessionCreated) {
                try {
                    await onSessionCreated(uploadUrl);
                } catch (cbErr) { }
            }
        }

        // Step 2A: Fast single-shot upload for normal photos / files <= 5 MB
        if (fileSize <= RESUMABLE_CHUNK_THRESHOLD && startOffset === 0) {
            let uploadResult;
            if (onProgress && FileSystemLegacy.createUploadTask) {
                const task = FileSystemLegacy.createUploadTask(
                    uploadUrl,
                    localEncryptedUri,
                    {
                        httpMethod: 'PUT',
                        uploadType: FileSystemLegacy.FileSystemUploadType.BINARY_CONTENT,
                        headers: {
                            'Content-Length': String(fileSize),
                            'Content-Type': 'application/octet-stream',
                        },
                    },
                    (progressData) => {
                        if (progressData.totalBytesExpectedToSend > 0) {
                            const pct = Math.round((progressData.totalBytesSent / progressData.totalBytesExpectedToSend) * 100);
                            onProgress(pct);
                        }
                    }
                );
                uploadResult = await task.uploadAsync();
            } else {
                uploadResult = await FileSystemLegacy.uploadAsync(uploadUrl, localEncryptedUri, {
                    httpMethod: 'PUT',
                    uploadType: FileSystemLegacy.FileSystemUploadType.BINARY_CONTENT,
                    headers: {
                        'Content-Length': String(fileSize),
                        'Content-Type': 'application/octet-stream',
                    },
                });
            }

            if (uploadResult.status !== 200 && uploadResult.status !== 201) {
                throw new Error(`Upload ke Google Drive gagal dengan status ${uploadResult.status}: ${uploadResult.body}`);
            }

            const parsed = JSON.parse(uploadResult.body);
            return parsed.id;
        }

        // Step 2B: True Resumable Chunked Upload (2 MiB chunks) for large videos/files > 5 MB
        let offset = startOffset;
        if (offset > 0 && onProgress) {
            onProgress(Math.min(99, Math.round((offset / fileSize) * 100)));
        }

        const tempChunkUri = `${FileSystemLegacy.cacheDirectory}gd_chunk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.bin`;
        try {
            while (offset < fileSize) {
                if (isAbortedCheck && isAbortedCheck()) {
                    throw new Error('UPLOAD_ABORTED');
                }

                const chunkLen = Math.min(RESUMABLE_CHUNK_SIZE, fileSize - offset);
                const rangeEnd = offset + chunkLen - 1;

                const base64Slice = await FileSystemLegacy.readAsStringAsync(localEncryptedUri, {
                    encoding: 'base64',
                    position: offset,
                    length: chunkLen,
                });
                await FileSystemLegacy.writeAsStringAsync(tempChunkUri, base64Slice, {
                    encoding: 'base64',
                });

                let chunkRes = null;
                let attempt = 0;
                const maxChunkRetries = 2;

                while (attempt <= maxChunkRetries) {
                    if (isAbortedCheck && isAbortedCheck()) {
                        throw new Error('UPLOAD_ABORTED');
                    }

                    chunkRes = await FileSystemLegacy.uploadAsync(uploadUrl, tempChunkUri, {
                        httpMethod: 'PUT',
                        uploadType: FileSystemLegacy.FileSystemUploadType.BINARY_CONTENT,
                        headers: {
                            'Content-Type': 'application/octet-stream',
                            'Content-Length': String(chunkLen),
                            'Content-Range': `bytes ${offset}-${rangeEnd}/${fileSize}`,
                        },
                    });

                    if (chunkRes.status === 200 || chunkRes.status === 201 || chunkRes.status === 308) {
                        break;
                    }

                    if (chunkRes.status === 404 || chunkRes.status === 410) {
                        const expiredErr = new Error(`SESSION_EXPIRED (${chunkRes.status})`);
                        expiredErr.code = 'SESSION_EXPIRED';
                        throw expiredErr;
                    }

                    if (chunkRes.status >= 500 && chunkRes.status < 600 && attempt < maxChunkRetries) {
                        attempt++;
                        await new Promise((r) => setTimeout(r, attempt * 1500));
                        continue;
                    }

                    throw new Error(`Upload chunk ke Google Drive gagal (${chunkRes.status}): ${chunkRes.body || ''}`);
                }

                if (chunkRes.status === 200 || chunkRes.status === 201) {
                    onProgress && onProgress(100);
                    const parsed = JSON.parse(chunkRes.body);
                    return parsed.id;
                }

                if (chunkRes.status === 308) {
                    const hdrs = chunkRes.headers || {};
                    const rangeHdr = hdrs.range || hdrs.Range || null;
                    const serverNextOffset = parseResumeRangeOffset(rangeHdr);
                    offset = serverNextOffset > offset ? serverNextOffset : (rangeEnd + 1);
                    if (onProgress) {
                        onProgress(Math.min(99, Math.round((offset / fileSize) * 100)));
                    }
                }
            }
        } finally {
            try { await FileSystemLegacy.deleteAsync(tempChunkUri, { idempotent: true }); } catch (e) { }
        }

        throw new Error('Upload resumable selesai tanpa ID berkas dari Google Drive');
    },

    /**
     * Recursively list all files inside the Google Drive vault folder and its subfolders.
     * Supports 3,000+ files quickly (pageSize=1000) and includes Google Drive native thumbnailLink.
     */
    async listVaultFilesRecursive(maxFolders = 200) {
        let token = await this.getValidAccessToken();
        if (!token) {
            token = await this.syncCredentialsFromServer(true);
        }
        if (!token) {
            _lastDiagnostic = 'Token Google Drive kosong / belum terhubung. Silakan logout lalu login ulang dengan akun Anda.';
            return [];
        }

        let rootFolderId = await this.ensureVaultFolder(token);
        if (!rootFolderId) {
            // Retry once after refreshing token
            const refreshed = (await this.refreshAccessTokenDirectly()) || (await this.syncCredentialsFromServer(true));
            if (refreshed) {
                token = refreshed;
                rootFolderId = await this.ensureVaultFolder(token);
            }
        }
        if (!rootFolderId) {
            _lastDiagnostic = 'Folder ID Google Drive tidak ditemukan / tidak bisa diakses (401/403).';
            return [];
        }

        const queue = [{ id: rootFolderId, folderName: '', folderPath: '' }];
        const visited = new Set();
        const allFiles = [];

        while (queue.length > 0 && visited.size < maxFolders) {
            const curr = queue.shift();
            if (visited.has(curr.id)) continue;
            visited.add(curr.id);

            let pageToken = null;
            do {
                const query = `'${curr.id}' in parents and trashed=false`;
                let url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=nextPageToken,files(id,name,size,mimeType,createdTime,thumbnailLink)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true`;
                if (pageToken) {
                    url += `&pageToken=${encodeURIComponent(pageToken)}`;
                }

                let res = await fetch(url, {
                    headers: { Authorization: `Bearer ${token}` },
                });

                if (res.status === 401) {
                    const refreshed = (await this.refreshAccessTokenDirectly()) || (await this.syncCredentialsFromServer(true));
                    if (refreshed) {
                        token = refreshed;
                        res = await fetch(url, {
                            headers: { Authorization: `Bearer ${token}` },
                        });
                    }
                }

                if (!res.ok) {
                    const errBody = await res.text().catch(() => '');
                    _lastDiagnostic = `Google Drive HTTP ${res.status} pada Folder ${curr.id}: ${errBody.slice(0, 120)}`;
                    break;
                }

                const data = await res.json();
                const files = data.files || [];

                for (const f of files) {
                    if (f.mimeType === 'application/vnd.google-apps.folder') {
                        if (!visited.has(f.id)) {
                            const subPath = curr.folderPath ? `${curr.folderPath}/${f.name}` : f.name;
                            queue.push({ id: f.id, folderName: f.name, folderPath: subPath });
                        }
                    } else {
                        allFiles.push({
                            id: f.id,
                            name: f.name,
                            size: Number(f.size || 0),
                            mimeType: f.mimeType || 'application/octet-stream',
                            createdTime: f.createdTime || new Date().toISOString(),
                            thumbnailLink: upgradeDriveThumbnailUrl(f.thumbnailLink),
                            folderId: curr.id,
                            folderName: curr.folderName,
                            folderPath: curr.folderPath,
                        });
                    }
                }

                pageToken = data.nextPageToken || null;
            } while (pageToken);
        }

        _lastDiagnostic = `Terhubung • Folder: ${rootFolderId} • Ditemukan ${allFiles.length} berkas di ${visited.size} folder`;
        return allFiles;
    },

    /**
     * Pure helper: convert raw Drive file list into Lumina gallery catalog items.
     */
    buildMediaCatalogFromFiles(files) {
        if (!Array.isArray(files) || files.length === 0) return [];

        const thumbByBase = new Map();
        for (const f of files) {
            const name = f.name || '';
            const lower = name.toLowerCase();
            if (lower.startsWith('thumb_')) {
                const base = name.replace(/^thumb_/i, '').replace(/\.enc$/i, '').replace(/\.[^.]+$/, '');
                thumbByBase.set(base, f);
            }
        }

        const mediaExts = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'bmp', 'dng', 'mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm', 'avi'];
        const videoExts = ['mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm', 'avi'];
        const catalog = [];

        for (const f of files) {
            const name = f.name || '';
            const lower = name.toLowerCase();
            if (!f.id || !name || lower === '.nomedia' || lower.endsWith('.meta') || lower.startsWith('thumb_')) {
                continue;
            }

            const isEnc = lower.endsWith('.enc');
            const cleanName = isEnc ? name.slice(0, -4) : name;
            const ext = cleanName.includes('.') ? cleanName.split('.').pop().toLowerCase() : '';
            const isMedia = isEnc || mediaExts.includes(ext) ||
                (f.mimeType && (f.mimeType.startsWith('image/') || f.mimeType.startsWith('video/')));
            if (!isMedia) continue;

            const isVideo = videoExts.includes(ext) || (f.mimeType && f.mimeType.startsWith('video/'));
            const base = cleanName.replace(/\.[^.]+$/, '');
            const pairedThumb = thumbByBase.get(base);
            const albumName = f.folderName || null;

            catalog.push({
                id: String(f.id),
                drive_file_id: String(f.id),
                thumb_drive_id: pairedThumb ? String(pairedThumb.id) : null,
                thumb_is_encrypted: Boolean(pairedThumb && String(pairedThumb.name || '').toLowerCase().endsWith('.enc')),
                title: base || name,
                original_filename: name,
                type: isVideo ? 'video' : 'image',
                mime_type: (f.mimeType && f.mimeType !== 'application/octet-stream')
                    ? f.mimeType
                    : (isVideo ? 'video/mp4' : 'image/jpeg'),
                size: f.size || 0,
                thumbnail_url: upgradeDriveThumbnailUrl((pairedThumb && pairedThumb.thumbnailLink) || f.thumbnailLink || null),
                stream_url: null,
                download_url: null,
                is_encrypted: isEnc,
                album_id: albumName ? `local_${albumName.toLowerCase()}` : null,
                album_name: albumName,
                created_at: f.createdTime || new Date().toISOString(),
                is_favorite: false,
            });
        }

        return catalog;
    },

    /**
     * Build a complete gallery catalog directly from Google Drive (no Laravel server needed!).
     * Returns all photos, videos, and encrypted .enc files across root + all subfolders.
     */
    async listMediaCatalogFromDrive() {
        const files = await this.listVaultFilesRecursive();
        if (!files || files.length === 0) return [];

        const catalog = this.buildMediaCatalogFromFiles(files);
        if (catalog.length === 0 && files.length > 0) {
            const sample = files.slice(0, 3).map((f) => f.name).join(', ');
            _lastDiagnostic = `${_lastDiagnostic} • 0 media dikenali (contoh: ${sample})`;
        } else {
            _lastDiagnostic = `${_lastDiagnostic} → ${catalog.length} media siap tampil`;
        }
        return catalog;
    },

    /**
     * Download a text/JSON file (such as .meta manifest) directly from Google Drive.
     */
    async downloadTextDirectly(driveFileId) {
        let token = await this.getValidAccessToken();
        if (!token) return null;

        const url = `https://www.googleapis.com/drive/v3/files/${driveFileId}?alt=media&supportsAllDrives=true`;
        let res = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
        });

        if (res.status === 401) {
            const refreshed = await this.refreshAccessTokenDirectly();
            if (refreshed) {
                token = refreshed;
                res = await fetch(url, {
                    headers: { Authorization: `Bearer ${token}` },
                });
            }
        }

        if (!res.ok) return null;
        return await res.text();
    },

    /**
     * Download a media or encrypted file directly from Google Drive to a local URI.
     */
    async downloadFileDirectly(driveFileId, targetLocalUri) {
        let token = await this.getValidAccessToken();
        if (!token) throw new Error('Google Drive belum terhubung');

        const url = `https://www.googleapis.com/drive/v3/files/${driveFileId}?alt=media&supportsAllDrives=true`;
        let res = await FileSystemLegacy.downloadAsync(url, targetLocalUri, {
            headers: { Authorization: `Bearer ${token}` },
        });

        if (res.status === 401) {
            const refreshed = await this.refreshAccessTokenDirectly();
            if (refreshed) {
                token = refreshed;
                res = await FileSystemLegacy.downloadAsync(url, targetLocalUri, {
                    headers: { Authorization: `Bearer ${token}` },
                });
            }
        }

        if (res.status !== 200) {
            throw new Error(`Gagal mengunduh file dari Google Drive (status ${res.status})`);
        }
        return targetLocalUri;
    },

    /**
     * Check if a deterministic file name already exists in a Drive folder (prevents duplicate cloud uploads on retry!).
     */
    async findExistingFileInFolder(folderId, remoteName, accessToken) {
        if (!folderId || !remoteName || !accessToken) return null;
        try {
            const escaped = String(remoteName).replace(/'/g, "\\'");
            const q = `'${folderId}' in parents and name='${escaped}' and trashed=false`;
            const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`;
            const res = await fetch(url, {
                headers: { Authorization: `Bearer ${accessToken}` },
            });
            if (res.ok) {
                const data = await res.json();
                if (data.files && data.files.length > 0 && data.files[0].id) {
                    return String(data.files[0].id);
                }
            }
        } catch (e) { }
        return null;
    },

    /**
     * Complete direct-to-Google-Drive upload for a single media item.
     * 100% server-less & idempotent: uses deterministic SHA-256 filenames so retries NEVER create duplicates!
     */
    async directUploadMediaItem(fileAsset, {
        albumName = null,
        onProgress = null,
        skipLocalSave = false,
        existingUploadUrl = null,
        remoteBaseName = null,
        onSessionCreated = null,
        isAbortedCheck = null,
    } = {}) {
        const token = await this.getValidAccessToken();
        if (!token) {
            throw new Error('Google Drive belum terhubung. Silakan hubungkan akun Google Anda di pengaturan aplikasi.');
        }

        const isVideo = Boolean(
            fileAsset.type === 'video' ||
            (fileAsset.mimeType && fileAsset.mimeType.includes('video')) ||
            (fileAsset.fileName && fileAsset.fileName.match(/\.(mp4|mov|m4v|3gp|webm)$/i)) ||
            (fileAsset.uri && fileAsset.uri.match(/\.(mp4|mov|m4v|3gp|webm)$/i))
        );

        const ext = isVideo ? 'mp4' : (fileAsset.isWebP ? 'webp' : 'jpg');
        const timestamp = Date.now();
        const randStr = Math.random().toString(36).substring(2, 8);
        const shaPrefix = (fileAsset.sha256 && String(fileAsset.sha256).length >= 24)
            ? `media_${String(fileAsset.sha256).slice(0, 24)}`
            : null;
        const baseName = remoteBaseName || shaPrefix || `media_${timestamp}_${randStr}`;

        // Use already-encrypted local file if provided (Local-First architecture)
        const isAlreadyEnc = Boolean(fileAsset.alreadyEncryptedUri);
        const uploadSourceUri = isAlreadyEnc ? fileAsset.alreadyEncryptedUri : fileAsset.uri;
        const remoteMediaName = isAlreadyEnc ? `${baseName}.enc` : `${baseName}.${ext}`;

        // Resolve destination folder: if albumName is provided, place in subfolder inside vault folder
        const rootFolderId = await this.ensureVaultFolder(token);
        const targetFolderId = albumName ? await this.ensureSubfolder(rootFolderId, albumName, token) : rootFolderId;

        // 1. Idempotency check: if identical deterministic file already exists in Drive folder, reuse its ID!
        onProgress && onProgress(10);
        let driveFileId = shaPrefix
            ? await this.findExistingFileInFolder(targetFolderId, remoteMediaName, token)
            : null;
        if (!driveFileId) {
            driveFileId = await this.uploadEncryptedFile(
                uploadSourceUri,
                remoteMediaName,
                (pct) => {
                    // map upload progress 10% - 85%
                    const mappedPct = Math.round(10 + (pct * 0.75));
                    onProgress && onProgress(mappedPct);
                },
                targetFolderId,
                {
                    existingUploadUrl,
                    onSessionCreated,
                    isAbortedCheck,
                }
            );
        } else {
            onProgress && onProgress(85);
        }

        // 2. Upload ENCRYPTED video thumbnail (Zero-Knowledge Drive: thumb_<base>.enc, idempotent!)
        let thumbDriveId = null;
        let thumbIsEncrypted = false;
        if (isVideo && fileAsset.thumbnailUri) {
            const tempEncThumbUri = `${FileSystemLegacy.cacheDirectory}enc_thumb_${baseName}.enc`;
            try {
                onProgress && onProgress(88);
                if (CryptoService.isNativeCryptoAvailable()) {
                    const existingThumb = shaPrefix
                        ? await this.findExistingFileInFolder(targetFolderId, `thumb_${baseName}.enc`, token)
                        : null;
                    if (existingThumb) {
                        thumbDriveId = existingThumb;
                        thumbIsEncrypted = true;
                    } else {
                        await CryptoService.encryptFile(fileAsset.thumbnailUri, tempEncThumbUri);
                        thumbDriveId = await this.uploadEncryptedFile(tempEncThumbUri, `thumb_${baseName}.enc`, null, targetFolderId);
                        thumbIsEncrypted = true;
                    }
                } else {
                    thumbDriveId = await this.uploadEncryptedFile(fileAsset.thumbnailUri, `thumb_${baseName}.jpg`, null, targetFolderId);
                }
            } catch (tErr) {
                console.warn('[GoogleDriveDirect] Thumbnail upload warning:', tErr);
            } finally {
                try { await FileSystemLegacy.deleteAsync(tempEncThumbUri, { idempotent: true }); } catch (e) {}
            }
        }

        // 3. Upload .meta manifest directly to Google Drive (idempotent)
        onProgress && onProgress(92);
        const originalName = fileAsset.fileName || `${baseName}.${ext}`;
        const cleanTitle = originalName.replace(/\.[^.]+$/, '');
        const mimeType = fileAsset.mimeType || (isVideo ? 'video/mp4' : (fileAsset.isWebP ? 'image/webp' : 'image/jpeg'));
        const fileSize = fileAsset.convertedSize || fileAsset.fileSize || fileAsset.originalSize || 0;

        const manifest = {
            media_file_id: driveFileId,
            thumb_drive_id: thumbDriveId,
            thumb_is_encrypted: thumbIsEncrypted,
            original_filename: originalName,
            title: cleanTitle,
            type: isVideo ? 'video' : 'image',
            mime_type: mimeType,
            size: fileSize,
            sha256: fileAsset.sha256 || null,
            album_name: albumName || null,
            created_at: fileAsset.createdAt || new Date().toISOString(),
            is_favorite: Boolean(fileAsset.isFavorite),
            is_hidden_vault: Boolean(fileAsset.isHiddenVault),
            is_encrypted: isAlreadyEnc,
        };

        let metaPayload = JSON.stringify(manifest);
        if (isAlreadyEnc && CryptoService.isNativeCryptoAvailable()) {
            try {
                metaPayload = await CryptoService.encryptMetadata(manifest);
            } catch (metaEncErr) {
                metaPayload = JSON.stringify(manifest);
            }
        }

        const metaRemoteName = `${baseName}.meta`;
        const metaDriveId = (shaPrefix ? await this.findExistingFileInFolder(targetFolderId, metaRemoteName, token) : null)
            || await this.uploadSmallFile(metaRemoteName, metaPayload, 'application/json', targetFolderId);

        // 4. Save to Local Vault so media is instantly available offline in Lumina mobile
        onProgress && onProgress(96);
        if (!skipLocalSave) {
            try {
                await LocalVaultService.saveSyncedAsset(
                    driveFileId,
                    fileAsset.uri,
                    originalName,
                    mimeType,
                    {
                        driveFileId,
                        thumbDriveId,
                        metaDriveId,
                        filename: originalName,
                        albumName: albumName || null,
                        localThumbUri: fileAsset.thumbnailUri || null,
                        pendingBackup: false,
                        itemData: manifest,
                    }
                );
            } catch (vErr) {
                console.warn('[GoogleDriveDirect] Local vault save warning:', vErr);
            }
        }

        onProgress && onProgress(100);

        return {
            driveFileId,
            thumbDriveId,
            metaDriveId,
            manifest,
        };
    },

    /**
     * Permanently delete a single file ID on Google Drive (handles 401 refresh + 403 trash fallback cleanly).
     */
    async deleteFileOnDrive(fileId) {
        if (!fileId) return false;
        let token = await this.getValidAccessToken();
        if (!token) return false;

        const doDelete = async (authToken) => {
            return await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${authToken}` },
            });
        };

        const doTrash = async (authToken) => {
            return await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?supportsAllDrives=true`, {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${authToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ trashed: true }),
            });
        };

        let res = await doDelete(token);
        if (res.status === 401) {
            const refreshed = await this.refreshAccessTokenDirectly();
            if (refreshed) {
                token = refreshed;
                res = await doDelete(token);
            }
        }
        if (res.ok || res.status === 404) return true;

        // Fallback for shared folder / non-owner files: move to Trash so trashed=false queries never return it again!
        try {
            let trashRes = await doTrash(token);
            if (trashRes.status === 401) {
                const refreshed = await this.refreshAccessTokenDirectly();
                if (refreshed) trashRes = await doTrash(refreshed);
            }
            return trashRes.ok || trashRes.status === 404;
        } catch (e) {
            return false;
        }
    },

    /**
     * Delete a media item's .enc, alias copies, thumbnail, and .meta files directly on Google Drive.
     */
    async deleteMediaFilesOnDrive({ driveFileId, aliasDriveIds = [], thumbDriveId = null, metaDriveId = null } = {}) {
        const targets = Array.from(new Set([
            driveFileId,
            ...(Array.isArray(aliasDriveIds) ? aliasDriveIds : []),
            thumbDriveId,
            metaDriveId,
        ].filter(Boolean).map(String)));
        let ok = true;
        for (const id of targets) {
            try {
                const deleted = await this.deleteFileOnDrive(id);
                if (!deleted) ok = false;
            } catch (e) {
                ok = false;
            }
        }
        return ok;
    },

    /**
     * Move a Google Drive file into a new album subfolder (addParents / removeParents).
     */
    async moveFileToFolder(fileId, newParentFolderId) {
        if (!fileId || !newParentFolderId) return false;
        let token = await this.getValidAccessToken();
        if (!token) return false;

        const getParents = async (authToken) => {
            return await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=parents&supportsAllDrives=true`, {
                headers: { Authorization: `Bearer ${authToken}` },
            });
        };

        let metaRes = await getParents(token);
        if (metaRes.status === 401) {
            const refreshed = await this.refreshAccessTokenDirectly();
            if (refreshed) {
                token = refreshed;
                metaRes = await getParents(token);
            }
        }
        if (!metaRes.ok) return false;

        const metaData = await metaRes.json();
        const prevParents = Array.isArray(metaData.parents) ? metaData.parents.join(',') : '';
        if (prevParents === newParentFolderId) return true;

        const params = new URLSearchParams({
            addParents: newParentFolderId,
            supportsAllDrives: 'true',
        });
        if (prevParents) params.set('removeParents', prevParents);

        const patchRes = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?${params.toString()}`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${token}` },
        });
        return patchRes.ok;
    },

    /**
     * Update an existing .meta file directly on Google Drive (favorite, rename, album, hidden vault).
     */
    async updateSmallFile(fileId, contentString, mimeType = 'application/json') {
        if (!fileId) return false;
        let token = await this.getValidAccessToken();
        if (!token) return false;

        const doPatch = async (authToken) => {
            return await fetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&supportsAllDrives=true`, {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${authToken}`,
                    'Content-Type': mimeType,
                },
                body: contentString,
            });
        };

        let res = await doPatch(token);
        if (res.status === 401) {
            const refreshed = await this.refreshAccessTokenDirectly();
            if (refreshed) res = await doPatch(refreshed);
        }
        return res.ok;
    },
};
