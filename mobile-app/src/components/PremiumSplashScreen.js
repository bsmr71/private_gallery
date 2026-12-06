import React, { useEffect, useRef, useState } from 'react';
import {
    View,
    Text,
    StyleSheet,
    Image,
    Animated,
    Easing,
    StatusBar,
    Dimensions,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Circle, Defs, LinearGradient as SvgGradient, Stop } from 'react-native-svg';
import SFSymbol from './SFSymbol';

const { width: SCREEN_WIDTH } = Dimensions.get('window');

/**
 * Flagship 60 FPS Animated Splash Screen Overlay for Lumina Vault.
 * - Seamlessly continues from the #050810 native Android splash (zero white flash, zero jump-cut)
 * - Counter-rotating precision sapphire SVG rings + breathing ambient obsidian aurora glow
 * - Staggered brand typography reveal + sleek neon security readiness progress bar
 * - Cinematic scale-up & fade-out dissolve once vault initialization completes
 */
export default function PremiumSplashScreen({ isReady = false, onFinished }) {
    const [statusLabel, setStatusLabel] = useState('Memverifikasi Kunci AES-256...');
    const [mounted, setMounted] = useState(true);

    // Entrance & choreography animated values (all GPU native driver except bar scaleX)
    const emblemScale = useRef(new Animated.Value(0.78)).current;
    const emblemOpacity = useRef(new Animated.Value(0)).current;
    const titleTranslateY = useRef(new Animated.Value(18)).current;
    const titleOpacity = useRef(new Animated.Value(0)).current;
    const subOpacity = useRef(new Animated.Value(0)).current;
    const footerOpacity = useRef(new Animated.Value(0)).current;

    // Continuous ambient animations
    const outerSpin = useRef(new Animated.Value(0)).current;
    const innerSpin = useRef(new Animated.Value(0)).current;
    const glowPulse = useRef(new Animated.Value(0)).current;
    const progressFill = useRef(new Animated.Value(0.08)).current;

    // Exit dissolve animations
    const exitOpacity = useRef(new Animated.Value(1)).current;
    const exitScale = useRef(new Animated.Value(1)).current;

    const minCadenceMetRef = useRef(false);
    const readyRef = useRef(isReady);
    const hasExitedRef = useRef(false);

    useEffect(() => {
        readyRef.current = isReady;
        if (isReady) {
            setStatusLabel('Brankas Terenkripsi Siap');
            Animated.timing(progressFill, {
                toValue: 1,
                duration: 280,
                easing: Easing.out(Easing.cubic),
                useNativeDriver: true,
            }).start();
            if (minCadenceMetRef.current) {
                triggerExit();
            }
        }
    }, [isReady]);

    const triggerExit = () => {
        if (hasExitedRef.current) return;
        hasExitedRef.current = true;
        setStatusLabel('Brankas Terenkripsi Siap');

        Animated.parallel([
            Animated.timing(exitOpacity, {
                toValue: 0,
                duration: 340,
                easing: Easing.out(Easing.cubic),
                useNativeDriver: true,
            }),
            Animated.timing(exitScale, {
                toValue: 1.07,
                duration: 360,
                easing: Easing.out(Easing.cubic),
                useNativeDriver: true,
            }),
        ]).start(() => {
            setMounted(false);
            onFinished && onFinished();
        });
    };

    useEffect(() => {
        // 1. Staggered flagship entrance sequence
        Animated.sequence([
            Animated.parallel([
                Animated.spring(emblemScale, {
                    toValue: 1,
                    friction: 7,
                    tension: 55,
                    useNativeDriver: true,
                }),
                Animated.timing(emblemOpacity, {
                    toValue: 1,
                    duration: 420,
                    easing: Easing.out(Easing.cubic),
                    useNativeDriver: true,
                }),
            ]),
            Animated.parallel([
                Animated.timing(titleTranslateY, {
                    toValue: 0,
                    duration: 360,
                    easing: Easing.out(Easing.cubic),
                    useNativeDriver: true,
                }),
                Animated.timing(titleOpacity, {
                    toValue: 1,
                    duration: 360,
                    useNativeDriver: true,
                }),
                Animated.timing(subOpacity, {
                    toValue: 1,
                    duration: 420,
                    delay: 80,
                    useNativeDriver: true,
                }),
                Animated.timing(footerOpacity, {
                    toValue: 1,
                    duration: 380,
                    delay: 120,
                    useNativeDriver: true,
                }),
            ]),
        ]).start();

        // 2. Smooth initial progress bar glide up to 82% while vault index loads
        Animated.timing(progressFill, {
            toValue: 0.82,
            duration: 950,
            easing: Easing.out(Easing.quad),
            useNativeDriver: true,
        }).start();

        // 3. Continuous counter-rotating SVG precision rings & breathing aurora halo
        const outerLoop = Animated.loop(
            Animated.timing(outerSpin, {
                toValue: 1,
                duration: 18000,
                easing: Easing.linear,
                useNativeDriver: true,
            })
        );
        const innerLoop = Animated.loop(
            Animated.timing(innerSpin, {
                toValue: 1,
                duration: 12000,
                easing: Easing.linear,
                useNativeDriver: true,
            })
        );
        const pulseLoop = Animated.loop(
            Animated.sequence([
                Animated.timing(glowPulse, {
                    toValue: 1,
                    duration: 1600,
                    easing: Easing.inOut(Easing.sin),
                    useNativeDriver: true,
                }),
                Animated.timing(glowPulse, {
                    toValue: 0,
                    duration: 1600,
                    easing: Easing.inOut(Easing.sin),
                    useNativeDriver: true,
                }),
            ])
        );

        outerLoop.start();
        innerLoop.start();
        pulseLoop.start();

        // 4. Guarantee smooth flagship cadence (~1.15s) before dissolving cleanly
        const cadenceTimer = setTimeout(() => {
            minCadenceMetRef.current = true;
            if (readyRef.current) {
                triggerExit();
            }
        }, 1150);

        // Safety fallback so splash can NEVER hang
        const safetyTimer = setTimeout(() => {
            triggerExit();
        }, 4200);

        return () => {
            clearTimeout(cadenceTimer);
            clearTimeout(safetyTimer);
            outerLoop.stop();
            innerLoop.stop();
            pulseLoop.stop();
        };
    }, []);

    if (!mounted) return null;

    const outerRotate = outerSpin.interpolate({
        inputRange: [0, 1],
        outputRange: ['0deg', '360deg'],
    });
    const innerRotate = innerSpin.interpolate({
        inputRange: [0, 1],
        outputRange: ['360deg', '0deg'],
    });
    const haloScale = glowPulse.interpolate({
        inputRange: [0, 1],
        outputRange: [0.92, 1.12],
    });
    const haloOpacity = glowPulse.interpolate({
        inputRange: [0, 1],
        outputRange: [0.32, 0.62],
    });

    return (
        <Animated.View
            style={[
                styles.rootOverlay,
                {
                    opacity: exitOpacity,
                    transform: [{ scale: exitScale }],
                },
            ]}
            pointerEvents="auto"
        >
            <StatusBar barStyle="light-content" backgroundColor="#050810" translucent />

            {/* Deep Obsidian Aurora Gradient Canvas */}
            <LinearGradient
                colors={['#03060E', '#07142B', '#040915', '#020409']}
                locations={[0, 0.42, 0.78, 1]}
                style={StyleSheet.absoluteFill}
            />

            {/* Subtle Top Ambient Horizon Glow */}
            <View style={styles.topHorizonGlow} />

            {/* Center Brand Stage */}
            <View style={styles.centerStage}>
                {/* Breathing Sapphire Halo */}
                <Animated.View
                    style={[
                        styles.ambientHalo,
                        {
                            opacity: haloOpacity,
                            transform: [{ scale: haloScale }],
                        },
                    ]}
                />

                {/* Animated Emblem + Concentric Precision Vault Rings */}
                <Animated.View
                    style={[
                        styles.emblemAssembly,
                        {
                            opacity: emblemOpacity,
                            transform: [{ scale: emblemScale }],
                        },
                    ]}
                >
                    {/* Outer Rotating Precision Ring */}
                    <Animated.View style={[styles.ringLayer, { transform: [{ rotate: outerRotate }] }]}>
                        <Svg width={206} height={206} viewBox="0 0 206 206">
                            <Defs>
                                <SvgGradient id="outerRingGrad" x1="0" y1="0" x2="1" y2="1">
                                    <Stop offset="0%" stopColor="#38BDF8" stopOpacity="0.85" />
                                    <Stop offset="50%" stopColor="#0A84FF" stopOpacity="0.15" />
                                    <Stop offset="100%" stopColor="#60A5FA" stopOpacity="0.7" />
                                </SvgGradient>
                            </Defs>
                            <Circle
                                cx="103"
                                cy="103"
                                r="98"
                                stroke="url(#outerRingGrad)"
                                strokeWidth="1.4"
                                strokeDasharray="36 14 8 14"
                                fill="none"
                            />
                        </Svg>
                    </Animated.View>

                    {/* Inner Counter-Rotating Energy Arc */}
                    <Animated.View style={[styles.ringLayer, { transform: [{ rotate: innerRotate }] }]}>
                        <Svg width={166} height={166} viewBox="0 0 166 166">
                            <Defs>
                                <SvgGradient id="innerRingGrad" x1="1" y1="0" x2="0" y2="1">
                                    <Stop offset="0%" stopColor="#67E8F9" stopOpacity="0.9" />
                                    <Stop offset="60%" stopColor="#0A84FF" stopOpacity="0.08" />
                                    <Stop offset="100%" stopColor="#38BDF8" stopOpacity="0.65" />
                                </SvgGradient>
                            </Defs>
                            <Circle
                                cx="83"
                                cy="83"
                                r="78"
                                stroke="url(#innerRingGrad)"
                                strokeWidth="1.6"
                                strokeDasharray="58 28"
                                fill="none"
                            />
                        </Svg>
                    </Animated.View>

                    {/* Flagship Squircle Glass Icon Card */}
                    <View style={styles.emblemGlassCard}>
                        <Image
                            source={require('../../assets/splash-icon.png')}
                            style={styles.emblemImage}
                            resizeMode="cover"
                        />
                    </View>
                </Animated.View>

                {/* Staggered Display Brand Title */}
                <Animated.View
                    style={[
                        styles.brandTextBlock,
                        {
                            opacity: titleOpacity,
                            transform: [{ translateY: titleTranslateY }],
                        },
                    ]}
                >
                    <Text style={styles.brandTitle}>LUMINA</Text>
                    <Animated.Text style={[styles.brandSubtitle, { opacity: subOpacity }]}>
                        ENCRYPTED MEDIA VAULT
                    </Animated.Text>
                </Animated.View>
            </View>

            {/* Bottom Security Readiness Bar & Badge */}
            <Animated.View style={[styles.footerStage, { opacity: footerOpacity }]}>
                <View style={styles.progressTrack}>
                    <Animated.View
                        style={[
                            styles.progressFillWrap,
                            {
                                transform: [{ scaleX: progressFill }],
                            },
                        ]}
                    >
                        <LinearGradient
                            colors={['#0A84FF', '#38BDF8', '#67E8F9']}
                            start={{ x: 0, y: 0 }}
                            end={{ x: 1, y: 0 }}
                            style={StyleSheet.absoluteFill}
                        />
                    </Animated.View>
                </View>

                <View style={styles.securityPill}>
                    <SFSymbol name="lock.fill" size={11} color="#30D158" style={{ marginRight: 6 }} />
                    <Text style={styles.securityPillText}>{statusLabel}</Text>
                </View>

                <Text style={styles.versionTag}>AES-256-GCM • Hardware Keystore</Text>
            </Animated.View>
        </Animated.View>
    );
}

const styles = StyleSheet.create({
    rootOverlay: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 9999999,
        elevation: 99999,
        backgroundColor: '#050810',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingTop: 64,
        paddingBottom: 56,
    },
    topHorizonGlow: {
        position: 'absolute',
        top: -120,
        width: SCREEN_WIDTH * 1.1,
        height: 260,
        borderRadius: 180,
        backgroundColor: 'rgba(14, 165, 233, 0.12)',
    },
    centerStage: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
    },
    ambientHalo: {
        position: 'absolute',
        width: 240,
        height: 240,
        borderRadius: 120,
        backgroundColor: 'rgba(10, 132, 255, 0.18)',
        shadowColor: '#38BDF8',
        shadowOffset: { width: 0, height: 0 },
        shadowOpacity: 0.65,
        shadowRadius: 50,
    },
    emblemAssembly: {
        width: 206,
        height: 206,
        alignItems: 'center',
        justifyContent: 'center',
    },
    ringLayer: {
        position: 'absolute',
        alignItems: 'center',
        justifyContent: 'center',
    },
    emblemGlassCard: {
        width: 118,
        height: 118,
        borderRadius: 30,
        overflow: 'hidden',
        backgroundColor: '#050810',
        borderWidth: 1.4,
        borderColor: 'rgba(103, 232, 249, 0.42)',
        shadowColor: '#0A84FF',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: 0.55,
        shadowRadius: 24,
        elevation: 16,
    },
    emblemImage: {
        width: '100%',
        height: '100%',
    },
    brandTextBlock: {
        alignItems: 'center',
        marginTop: 22,
    },
    brandTitle: {
        color: '#FFFFFF',
        fontSize: 33,
        fontWeight: '800',
        letterSpacing: 5.5,
        textShadowColor: 'rgba(56, 189, 248, 0.35)',
        textShadowOffset: { width: 0, height: 2 },
        textShadowRadius: 12,
    },
    brandSubtitle: {
        color: '#7DD3FC',
        fontSize: 11,
        fontWeight: '600',
        letterSpacing: 3.2,
        marginTop: 7,
        opacity: 0.85,
    },
    footerStage: {
        alignItems: 'center',
        width: '100%',
        paddingHorizontal: 32,
    },
    progressTrack: {
        width: 176,
        height: 3,
        borderRadius: 2,
        backgroundColor: 'rgba(255, 255, 255, 0.1)',
        overflow: 'hidden',
        marginBottom: 16,
    },
    progressFillWrap: {
        width: '100%',
        height: '100%',
        borderRadius: 2,
        overflow: 'hidden',
    },
    securityPill: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: 'rgba(255, 255, 255, 0.06)',
        paddingVertical: 7,
        paddingHorizontal: 14,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: 'rgba(103, 232, 249, 0.22)',
    },
    securityPillText: {
        color: '#E2E8F0',
        fontSize: 11.5,
        fontWeight: '600',
        letterSpacing: 0.2,
    },
    versionTag: {
        color: 'rgba(148, 163, 184, 0.6)',
        fontSize: 10,
        fontWeight: '500',
        letterSpacing: 0.8,
        marginTop: 10,
    },
});
