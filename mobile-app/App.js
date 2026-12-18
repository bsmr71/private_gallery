import React, { useState, useEffect } from 'react';
import { View, StyleSheet, StatusBar, ActivityIndicator, Platform, LogBox, AppState, Text, Alert, Image } from 'react-native';
import { NavigationContainer, DarkTheme } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { BlurView } from 'expo-blur';
import { THEME } from './src/constants/theme';
import { StorageService } from './src/services/storage';
import { SecurityService } from './src/services/securityService';
import { ApiService } from './src/services/api';
import * as ScreenCapture from 'expo-screen-capture';
import AppLockOverlay from './src/components/AppLockOverlay';
import SFSymbol from './src/components/SFSymbol';
import { LocalVaultService } from './src/services/localVaultService';
import { BackgroundSyncService } from './src/services/backgroundSyncService';
import { SyncService } from './src/services/syncService';
import { GoogleDriveDirectService } from './src/services/googleDriveDirectService';
import SyncStatusBar from './src/components/SyncStatusBar';
import PremiumSplashScreen from './src/components/PremiumSplashScreen';

// Suppress harmless development connection warnings so user screen remains clean
LogBox.ignoreLogs([
    'Cannot connect to Expo CLI',
    'Unsupported FormDataPart',
    'Background Fetch',
    '`Background Fetch`',
]);

import LibraryScreen from './src/screens/LibraryScreen';
import AlbumsScreen from './src/screens/AlbumsScreen';
import UploadScreen from './src/screens/UploadScreen';
import FavoritesScreen from './src/screens/FavoritesScreen';
import SearchScreen from './src/screens/SearchScreen';
import LoginScreen from './src/screens/LoginScreen';

const Tab = createBottomTabNavigator();

const appTheme = {
    ...DarkTheme,
    colors: {
        ...DarkTheme.colors,
        primary: '#0A84FF',
        background: '#000000',
        card: '#121214',
        text: '#ffffff',
        border: 'rgba(255, 255, 255, 0.08)',
        notification: '#FF375F',
    },
};

function MainTabs({ onLogout }) {
    const insets = useSafeAreaInsets();
    const isAndroid = Platform.OS === 'android';
    // Provide safe, comfortable clearance above Android system navigation bar (3-button nav ~48dp or gesture bar ~24dp)
    const bottomPadding = isAndroid
        ? Math.max(insets.bottom, 28) + 8
        : Math.max(insets.bottom, 12);
    const tabBarHeight = (isAndroid ? 54 : 50) + bottomPadding;

    return (
        <Tab.Navigator
            screenOptions={({ route }) => ({
                headerShown: false,
                tabBarActiveTintColor: '#0A84FF',
                tabBarInactiveTintColor: '#8E8E93',
                tabBarStyle: {
                    position: 'absolute',
                    bottom: 0,
                    left: 0,
                    right: 0,
                    backgroundColor: isAndroid ? '#121216' : 'transparent',
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: 'rgba(255, 255, 255, 0.14)',
                    height: tabBarHeight,
                    paddingBottom: bottomPadding,
                    paddingTop: 6,
                    elevation: 12,
                },
                tabBarBackground: Platform.OS === 'ios' ? () => (
                    <BlurView
                        tint="dark"
                        intensity={90}
                        style={StyleSheet.absoluteFill}
                    />
                ) : undefined,
                tabBarLabelStyle: {
                    fontSize: 10,
                    fontWeight: '500',
                    letterSpacing: -0.24,
                    marginTop: 4,
                    marginBottom: isAndroid ? 2 : 0,
                },
                tabBarIcon: ({ focused, color }) => {
                    let symbolName = 'photos';
                    if (route.name === 'Library') symbolName = 'photos';
                    else if (route.name === 'Albums') symbolName = 'albums';
                    else if (route.name === 'Upload') symbolName = 'cloud.arrow.up';
                    else if (route.name === 'Favorites') symbolName = 'heart';
                    else if (route.name === 'Search') symbolName = 'search';

                    return (
                        <SFSymbol
                            name={symbolName}
                            size={24}
                            color={color}
                            focused={focused}
                        />
                    );
                },
            })}
        >
            <Tab.Screen
                name="Library"
                component={LibraryScreen}
                options={{ tabBarLabel: 'Perpustakaan' }}
            />
            <Tab.Screen
                name="Albums"
                component={AlbumsScreen}
                options={{ tabBarLabel: 'Album' }}
            />
            <Tab.Screen
                name="Upload"
                component={UploadScreen}
                options={{ tabBarLabel: 'Unggah' }}
            />
            <Tab.Screen
                name="Favorites"
                component={FavoritesScreen}
                options={{ tabBarLabel: 'Favorit' }}
            />
            <Tab.Screen
                name="Search"
                options={{ tabBarLabel: 'Cari' }}
            >
                {(props) => (
                    <SearchScreen {...props} onLogout={onLogout} />
                )}
            </Tab.Screen>
        </Tab.Navigator>
    );
}

export default function App() {
    const [isAuthenticated, setIsAuthenticated] = useState(false);
    const [initializing, setInitializing] = useState(true);
    const [splashFinished, setSplashFinished] = useState(false);
    const [isLocked, setIsLocked] = useState(false);
    const [hasUnlockedOnce, setHasUnlockedOnce] = useState(false);
    const [privacyShield, setPrivacyShield] = useState(false);

    useEffect(() => {
        // Enforce OS-level FLAG_SECURE: prevents Android task switcher snapshots and screen recording
        ScreenCapture.preventScreenCaptureAsync().catch(() => { });
        (async () => {
            await checkAuth();
        })();
    }, []);

    const checkAuth = async () => {
        try {
            await SecurityService.init();
            const token = await StorageService.getToken();
            const authenticated = !!token;
            setIsAuthenticated(authenticated);
            if (authenticated) {
                const lockOn = SecurityService.isLockEnabledSync();
                if (lockOn) {
                    setIsLocked(true);
                    setHasUnlockedOnce(false);
                    SecurityService.setAppLocked(true);
                } else {
                    setHasUnlockedOnce(true);
                    LocalVaultService.init().catch(() => { });
                    GoogleDriveDirectService.syncCredentialsFromServer().catch(() => { });
                    BackgroundSyncService.init().catch(() => { });
                }
            }
        } catch (e) {
            setIsAuthenticated(false);
        } finally {
            setInitializing(false);
        }
    };

    // Auto-Lock, Zero-Leak Cache Wipe, Privacy Shield & Native WorkManager Background Handoff
    useEffect(() => {
        if (!isAuthenticated) return;

        const handleAppStateChange = (nextAppState) => {
            if (nextAppState === 'inactive' || nextAppState === 'background') {
                SecurityService.recordBackgroundTime();
                setPrivacyShield(true);

                // Hand off pending folder encryption & Drive backup directly to Native AndroidX WorkManager
                // AND wipe transient decrypted cache files so zero plaintext lingers in background!
                if (nextAppState === 'background') {
                    LocalVaultService.wipeTransientDecryptedCache().catch(() => { });
                    BackgroundSyncService.triggerImmediate().catch(() => { });
                }

                // Lock SYNCHRONOUSLY before app leaves screen so it is ALREADY locked in background!
                // Skip if suppressed for an internal OS permission/picker dialog!
                if (SecurityService.isLockEnabledSync() && !SecurityService.isAutoLockSuppressed()) {
                    const timeout = SecurityService.getAutoLockTimeoutSync();
                    if (timeout === 'immediately') {
                        setIsLocked(true);
                        SecurityService.setAppLocked(true);
                    }
                }
            } else if (nextAppState === 'active') {
                let lockedNow = SecurityService.isAppLocked();
                if (SecurityService.isLockEnabledSync()) {
                    const timeout = SecurityService.getAutoLockTimeoutSync();
                    if (SecurityService.shouldLockOnForeground(timeout)) {
                        setIsLocked(true);
                        SecurityService.setAppLocked(true);
                        lockedNow = true;
                    }
                }

                // NEVER choke JS thread with 5,000-item JSON parsing while user is entering their PIN!
                if (!lockedNow) {
                    LocalVaultService.reloadFromDisk().then(() => {
                        SyncService.triggerAutoSyncIfPending().catch(() => { });
                    }).catch(() => { });
                    BackgroundSyncService.syncNativeConfig().catch(() => { });
                    GoogleDriveDirectService.syncCredentialsFromServer().catch(() => { });
                }

                // Dismiss privacy shield safely after lock state settles
                setTimeout(() => {
                    setPrivacyShield(false);
                }, 60);
            }
        };

        const subscription = AppState.addEventListener('change', handleAppStateChange);
        return () => {
            subscription.remove();
        };
    }, [isAuthenticated]);

    const handleUnlock = ({ type }) => {
        setIsLocked(false);
        setHasUnlockedOnce(true);
        setPrivacyShield(false);
        SecurityService.setAppLocked(false);
        if (type === 'decoy') {
            SecurityService.setDecoyMode(true);
        } else {
            SecurityService.setDecoyMode(false);
            // Defer heavy disk/index reload slightly so unlock transition stays 60 FPS instant!
            setTimeout(() => {
                LocalVaultService.init()
                    .then(() => LocalVaultService.reloadFromDisk())
                    .then(async () => {
                        try {
                            const { NativeSyncService } = require('./src/services/nativeSyncService');
                            const fixed = await NativeSyncService.repairMediaTypes();
                            if (fixed > 0) {
                                await LocalVaultService.reloadFromDisk();
                            }
                        } catch (e) {}
                        SyncService.triggerAutoSyncIfPending().catch(() => { });
                    })
                    .catch(() => { });
                BackgroundSyncService.init().catch(() => { });
                GoogleDriveDirectService.syncCredentialsFromServer().catch(() => { });
            }, 120);
        }
    };

    const handleLogout = async () => {
        try {
            await ApiService.logout().catch(() => { });
        } finally {
            await StorageService.removeToken();
            setIsAuthenticated(false);
            setIsLocked(false);
            SecurityService.setAppLocked(false);
        }
    };

    const handleLoginSuccess = async () => {
        setIsAuthenticated(true);
        // Cache Google Drive credentials & arm Native WorkManager immediately after login
        GoogleDriveDirectService.syncCredentialsFromServer().catch(() => { });
        BackgroundSyncService.init().catch(() => { });
        const lockEn = await SecurityService.isLockEnabled();
        if (lockEn) {
            setIsLocked(true);
            setHasUnlockedOnce(false);
            SecurityService.setAppLocked(true);
        } else {
            setHasUnlockedOnce(true);
        }
    };

    return (
        <SafeAreaProvider>
            <StatusBar barStyle="light-content" backgroundColor="#050810" />
            {!initializing && (
                !isAuthenticated ? (
                    <LoginScreen onLoginSuccess={handleLoginSuccess} />
                ) : (
                    <>
                        {/* Gallery Navigation Tree - Only mounts after first unlock so PIN screen has ZERO background JS lag! */}
                        {hasUnlockedOnce && (
                            <View style={[StyleSheet.absoluteFill, { opacity: isLocked ? 0 : 1 }]}>
                                <NavigationContainer theme={appTheme}>
                                    <StatusBar barStyle="light-content" backgroundColor="#000000" />
                                    <MainTabs onLogout={handleLogout} />
                                </NavigationContainer>
                            </View>
                        )}

                        {/* Global Status Bar Progress Line Docked Above Tab Bar */}
                        {!isLocked && <SyncStatusBar hidePill={true} />}

                        {/* Layer 3: Recent Apps / Multitasking Privacy Shield */}
                        {privacyShield && (
                            <View style={[StyleSheet.absoluteFill, styles.privacyShield]}>
                                {Platform.OS === 'ios' && (
                                    <BlurView tint="dark" intensity={95} style={StyleSheet.absoluteFill} />
                                )}
                                <View style={styles.privacyShieldContent}>
                                    <SFSymbol name="lock.fill" size={48} color="#0A84FF" />
                                    <Text style={styles.privacyShieldTitle}>Brankas Pribadi</Text>
                                    <Text style={styles.privacyShieldSubtitle}>Dilindungi oleh Lumina Vault</Text>
                                </View>
                            </View>
                        )}

                        {/* Layer 1, 2, 4: Passcode & Biometric Lock Overlay */}
                        <AppLockOverlay visible={isLocked} onUnlock={handleUnlock} />
                    </>
                )
            )}

            {/* Flagship 60 FPS Animated Splash Overlay (dissolves cleanly once ready) */}
            {!splashFinished && (
                <PremiumSplashScreen
                    isReady={!initializing}
                    onFinished={() => setSplashFinished(true)}
                />
            )}
        </SafeAreaProvider>
    );
}

const styles = StyleSheet.create({
    splashContainer: {
        flex: 1,
        backgroundColor: '#000000',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 64,
    },
    splashContent: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    splashEmblemGlow: {
        width: 120,
        height: 120,
        borderRadius: 60,
        backgroundColor: 'rgba(10, 132, 255, 0.08)',
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
        borderColor: 'rgba(255, 255, 255, 0.1)',
        marginBottom: 20,
        shadowColor: '#0A84FF',
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.35,
        shadowRadius: 24,
        elevation: 10,
    },
    splashLogo: {
        width: 80,
        height: 80,
    },
    splashTitle: {
        color: '#ffffff',
        fontSize: 32,
        fontWeight: '800',
        letterSpacing: -0.6,
    },
    splashSubtitle: {
        color: '#8E8E93',
        fontSize: 14,
        fontWeight: '500',
        marginTop: 6,
        letterSpacing: -0.2,
    },
    splashFooter: {
        alignItems: 'center',
    },
    splashSecBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(255, 255, 255, 0.06)',
        paddingVertical: 6,
        paddingHorizontal: 14,
        borderRadius: 14,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(255, 255, 255, 0.12)',
    },
    splashSecText: {
        color: '#8E8E93',
        fontSize: 11,
        fontWeight: '600',
        letterSpacing: 0.2,
    },
    privacyShield: {
        zIndex: 999999,
        backgroundColor: '#000000',
        alignItems: 'center',
        justifyContent: 'center',
    },
    privacyShieldContent: {
        alignItems: 'center',
        paddingHorizontal: 24,
    },
    privacyShieldTitle: {
        color: '#ffffff',
        fontSize: 20,
        fontWeight: '700',
        marginTop: 16,
        letterSpacing: -0.4,
    },
    privacyShieldSubtitle: {
        color: '#8E8E93',
        fontSize: 13,
        fontWeight: '500',
        marginTop: 6,
    },
});
