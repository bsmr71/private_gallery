import React from 'react';
import Svg, { Path, Rect, Circle, G } from 'react-native-svg';

/**
 * Pixel-perfect Apple SF Symbols rendered via pure SVG.
 * Guaranteed 100% native iOS look-and-feel without font delays or emoji quirks.
 */
export default function SFSymbol({ name, size = 24, color = '#ffffff', focused = false, weight = 'medium', style }) {
    const strokeWidth = weight === 'bold' ? 2.4 : weight === 'semibold' ? 2.0 : 1.7;

    switch (name) {
        // --- 1. LIBRARY / PHOTOS TAB ---
        case 'photo.on.rectangle':
        case 'photos': {
            if (focused) {
                return (
                    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                        {/* Background Card */}
                        <Rect x="5" y="2.5" width="16" height="14" rx="3" fill={color} opacity={0.4} />
                        {/* Foreground Card */}
                        <Rect x="2.5" y="6.5" width="16" height="14" rx="3" fill={color} />
                        {/* Mountain cutout inside card */}
                        <Path
                            d="M4.5 17.5L8.5 12.5L11.5 15.5L14 12L16.5 17.5H4.5Z"
                            fill="#000000"
                            opacity={0.35}
                        />
                        <Circle cx="7" cy="10.5" r="1.3" fill="#000000" opacity={0.35} />
                    </Svg>
                );
            }
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    {/* Back outline card */}
                    <Path
                        d="M6 3.5H18.5C19.88 3.5 21 4.62 21 6V15"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                    />
                    {/* Front outline card */}
                    <Rect
                        x="3"
                        y="6.5"
                        width="15.5"
                        height="14"
                        rx="2.8"
                        stroke={color}
                        strokeWidth={strokeWidth}
                    />
                    {/* Mountain line */}
                    <Path
                        d="M4.5 17.5L8.2 12.8C8.6 12.3 9.4 12.3 9.8 12.8L11.5 14.8L13.2 12.8C13.6 12.3 14.4 12.3 14.8 12.8L17 15.5"
                        stroke={color}
                        strokeWidth={strokeWidth * 0.85}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <Circle cx="7.2" cy="10.5" r="1.1" fill={color} />
                </Svg>
            );
        }

        // --- 2. ALBUMS TAB ---
        case 'rectangle.stack':
        case 'albums': {
            if (focused) {
                return (
                    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                        <Rect x="6.5" y="2.5" width="11" height="2" rx="1" fill={color} opacity={0.4} />
                        <Rect x="4.5" y="5.5" width="15" height="2" rx="1" fill={color} opacity={0.65} />
                        <Rect x="2.5" y="8.5" width="19" height="13" rx="3" fill={color} />
                    </Svg>
                );
            }
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M7 3.5H17" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" opacity={0.6} />
                    <Path d="M5 6.5H19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" opacity={0.8} />
                    <Rect
                        x="3"
                        y="9.5"
                        width="18"
                        height="11.5"
                        rx="2.8"
                        stroke={color}
                        strokeWidth={strokeWidth}
                    />
                </Svg>
            );
        }

        // --- 3. FAVORITES TAB ---
        case 'heart':
        case 'favorites': {
            if (focused) {
                return (
                    <Svg width={size} height={size} viewBox="0 0 24 24" fill={color} style={style}>
                        <Path d="M12 21.35L10.55 20.03C5.4 15.36 2 12.28 2 8.5C2 5.42 4.42 3 7.5 3C9.24 3 10.91 3.81 12 5.09C13.09 3.81 14.76 3 16.5 3C19.58 3 22 5.42 22 8.5C22 12.28 18.6 15.36 13.45 20.04L12 21.35Z" />
                    </Svg>
                );
            }
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M12 21.35L10.55 20.03C5.4 15.36 2 12.28 2 8.5C2 5.42 4.42 3 7.5 3C9.24 3 10.91 3.81 12 5.09C13.09 3.81 14.76 3 16.5 3C19.58 3 22 5.42 22 8.5C22 12.28 18.6 15.36 13.45 20.04L12 21.35Z"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinejoin="round"
                    />
                </Svg>
            );
        }

        // --- 4. SEARCH TAB ---
        case 'magnifyingglass':
        case 'search': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle
                        cx="10.5"
                        cy="10.5"
                        r="6.8"
                        stroke={color}
                        strokeWidth={focused ? 2.3 : strokeWidth}
                    />
                    <Path
                        d="M15.5 15.5L20.5 20.5"
                        stroke={color}
                        strokeWidth={focused ? 2.5 : strokeWidth}
                        strokeLinecap="round"
                    />
                </Svg>
            );
        }

        // --- 5. PLUS / ADD ---
        case 'plus': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M12 5V19M5 12H19"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                    />
                </Svg>
            );
        }

        // --- 6. ELLIPSIS / MORE ---
        case 'ellipsis.circle': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="9" stroke={color} strokeWidth={strokeWidth} />
                    <Circle cx="8" cy="12" r="1.2" fill={color} />
                    <Circle cx="12" cy="12" r="1.2" fill={color} />
                    <Circle cx="16" cy="12" r="1.2" fill={color} />
                </Svg>
            );
        }

        // --- 7. SHARE (Square & Arrow Up) ---
        case 'square.and.arrow.up':
        case 'share': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M12 3V15M12 3L7.5 7.5M12 3L16.5 7.5"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                    <Path
                        d="M5 12V19C5 20.1 5.9 21 7 21H17C18.1 21 19 20.1 19 19V12"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinecap="round"
                    />
                </Svg>
            );
        }

        // --- 8. INFO (Info Circle) ---
        case 'info.circle':
        case 'info': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth={strokeWidth} />
                    <Circle cx="12" cy="8" r="1.1" fill={color} />
                    <Path d="M12 11V16.5M10.5 16.5H13.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }

        // --- 9. TRASH ---
        case 'trash': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M4 6.5H20M10 3.5H14M6 6.5L7.2 19.3C7.3 20.3 8.1 21 9.1 21H14.9C15.9 21 16.7 20.3 16.8 19.3L18 6.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M10 10.5V16.5M14 10.5V16.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }

        // --- 10. FOLDER / ORGANIZE ---
        case 'folder': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M3 6.5C3 5.4 3.9 4.5 5 4.5H9.5L11.5 7H19C20.1 7 21 7.9 21 9V18C21 19.1 20.1 20 19 20H5C3.9 20 3 19.1 3 18V6.5Z"
                        fill={focused ? color : 'none'}
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinejoin="round"
                    />
                </Svg>
            );
        }

        // --- 11. CHEVRON RIGHT / LEFT / DOWN / UP ---
        case 'chevron.right': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M9 5L16 12L9 19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'chevron.left': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M15 19L8 12L15 5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'chevron.down': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M6 9L12 15L18 9" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'chevron.up': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M6 15L12 9L18 15" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'arrow.down.right.and.arrow.up.left':
        case 'minimize': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M4 14H10V20M10 14L3 21" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M20 10H14V4M14 10L21 3" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'arrow.up.left.and.arrow.down.right':
        case 'maximize': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M10 4H4V10M4 4L11 11" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M14 20H20V14M20 20L13 13" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        // --- 12. CHECKMARK ---
        case 'checkmark': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M5 12.5L9.5 17L19 7.5" stroke={color} strokeWidth={strokeWidth * 1.2} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        // --- 13. LOCK / SECURITY ---
        case 'lock':
        case 'lock.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Rect x="4" y="10" width="16" height="11" rx="3" stroke={color} strokeWidth={strokeWidth} fill={focused ? color : 'none'} />
                    <Path d="M7.5 10V7C7.5 4.51 9.51 2.5 12 2.5C14.49 2.5 16.5 4.51 16.5 7V10" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                    <Circle cx="12" cy="15.5" r="1.4" fill={color} />
                </Svg>
            );
        }
        case 'lock.open':
        case 'lock.open.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Rect x="4" y="10" width="16" height="11" rx="3" stroke={color} strokeWidth={strokeWidth} fill={focused ? color : 'none'} />
                    <Path d="M7.5 7C7.5 4.51 9.51 2.5 12 2.5C14.49 2.5 16.5 4.51 16.5 7V5.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                    <Circle cx="12" cy="15.5" r="1.4" fill={color} />
                </Svg>
            );
        }
        case 'touchid':
        case 'fingerprint': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M12 2C8.69 2 6 4.69 6 8C6 11.23 8.35 15.65 12 21C15.65 15.65 18 11.23 18 8C18 4.69 15.31 2 12 2Z" stroke={color} strokeWidth={strokeWidth * 0.9} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M12 6C10.9 6 10 6.9 10 8C10 9.5 11 11.5 12 13.5C13 11.5 14 9.5 14 8C14 6.9 13.1 6 12 6Z" stroke={color} strokeWidth={strokeWidth * 0.9} strokeLinecap="round" strokeLinejoin="round" />
                    <Circle cx="12" cy="8" r="1" fill={color} />
                </Svg>
            );
        }
        case 'faceid': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M3 8V5C3 3.9 3.9 3 5 3H8M16 3H19C20.1 3 21 3.9 21 5V8M21 16V19C21 20.1 20.1 21 19 21H16M8 21H5C3.9 21 3 20.1 3 19V16" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Circle cx="9" cy="10" r="1.2" fill={color} />
                    <Circle cx="15" cy="10" r="1.2" fill={color} />
                    <Path d="M12 11V14.5M9.5 17C10.2 17.6 11.1 18 12 18C12.9 18 13.8 17.6 14.5 17" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'delete.left':
        case 'backspace': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M8 5L2 12L8 19H20C21.1 19 22 18.1 22 17V7C22 5.9 21.1 5 20 5H8Z" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M12 9L17 14M17 9L12 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        // --- 14. PENCIL / EDIT ---
        case 'pencil':
        case 'edit': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M16.5 3.5C17.3 2.7 18.7 2.7 19.5 3.5C20.3 4.3 20.3 5.7 19.5 6.5L7.5 18.5L3 20L4.5 15.5L16.5 3.5Z" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M14.5 5.5L18.5 9.5" stroke={color} strokeWidth={strokeWidth} />
                </Svg>
            );
        }

        // --- 15. XMARK / CLOSE ---
        case 'xmark': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M18 6L6 18M6 6L18 18" stroke={color} strokeWidth={strokeWidth * 1.1} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'xmark.circle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="10" fill={color} />
                    <Path d="M8.5 8.5L15.5 15.5M15.5 8.5L8.5 15.5" stroke="#1c1c1e" strokeWidth={2} strokeLinecap="round" />
                </Svg>
            );
        }

        // --- 16. PLAY / VIDEO ---
        case 'play.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill={color} style={style}>
                    <Path d="M7.5 5.5C7.5 4.7 8.4 4.2 9.1 4.6L19 11.1C19.7 11.5 19.7 12.5 19.1 12.9L9.1 19.4C8.4 19.8 7.5 19.3 7.5 18.5V5.5Z" />
                </Svg>
            );
        }
        case 'video': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Rect x="2.5" y="6" width="13" height="12" rx="2.8" stroke={color} strokeWidth={strokeWidth} fill={focused ? color : 'none'} />
                    <Path d="M15.5 10L21.5 6.5V17.5L15.5 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        // --- 17. SYNC & CLOUD ---
        case 'arrow.clockwise':
        case 'arrow.triangle.2.circlepath':
        case 'sync': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M20 11A8 8 0 0 0 4.5 8.5M4 4.5V8.5H8" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M4 13A8 8 0 0 0 19.5 15.5M20 19.5V15.5H16" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'icloud':
        case 'cloud': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M17.5 19H6.5C4.01 19 2 16.99 2 14.5C2 12.19 3.73 10.28 6.01 10.03C6.5 6.64 9.4 4 12.9 4C16.5 4 19.46 6.78 19.88 10.3C21.66 10.84 23 12.51 23 14.5C23 16.99 20.99 19 18.5 19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'cloud.arrow.down': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M17.5 19H6.5C4.01 19 2 16.99 2 14.5C2 12.19 3.73 10.28 6.01 10.03C6.5 6.64 9.4 4 12.9 4C16.5 4 19.46 6.78 19.88 10.3C21.66 10.84 23 12.51 23 14.5C23 16.99 20.99 19 18.5 19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M12 10.5V16M12 16L9.5 13.5M12 16L14.5 13.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'cloud.arrow.up': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M17.5 19H6.5C4.01 19 2 16.99 2 14.5C2 12.19 3.73 10.28 6.01 10.03C6.5 6.64 9.4 4 12.9 4C16.5 4 19.46 6.78 19.88 10.3C21.66 10.84 23 12.51 23 14.5C23 16.99 20.99 19 18.5 19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M12 11V16M12 11L9.5 13.5M12 11L14.5 13.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'cloud.checkmark':
        case 'checkmark.cloud.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M17.5 19H6.5C4.01 19 2 16.99 2 14.5C2 12.19 3.73 10.28 6.01 10.03C6.5 6.64 9.4 4 12.9 4C16.5 4 19.46 6.78 19.88 10.3C21.66 10.84 23 12.51 23 14.5C23 16.99 20.99 19 18.5 19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M9 13.5L11.5 16L15.5 11.5" stroke={color} strokeWidth={strokeWidth * 1.1} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'checkmark.circle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="10" fill={color} />
                    <Path d="M7.5 12.5L10.5 15.5L16.5 9" stroke="#000000" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'xmark.circle': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth={strokeWidth} />
                    <Path d="M9 9L15 15M15 9L9 15" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'exclamationmark.triangle':
        case 'exclamationmark.triangle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M10.29 3.86L1.82 18A2 2 0 0 0 3.53 21H20.47A2 2 0 0 0 22.18 18L13.71 3.86A2 2 0 0 0 10.29 3.86Z" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" />
                    <Path d="M12 9V13.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                    <Circle cx="12" cy="17" r="1" fill={color} />
                </Svg>
            );
        }
        case 'clock': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth={strokeWidth} />
                    <Path d="M12 7V12L15.5 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'bolt.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill={color} style={style}>
                    <Path d="M13 2L4 14H11L10 22L20 10H13L13 2Z" />
                </Svg>
            );
        }
        case 'bolt.slash': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M13 2L4 14H11L10 22L20 10H13L13 2Z" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" />
                    <Path d="M3 3L21 21" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }

        // --- 18. DOWNLOAD / SAVE ---
        case 'arrow.down.circle':
        case 'download': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="9" stroke={color} strokeWidth={strokeWidth} />
                    <Path d="M12 7.5V14.5M12 14.5L9 11.5M12 14.5L15 11.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M9 16.5H15" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'square.and.arrow.down': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M12 3.5V14.5M12 14.5L8.5 11M12 14.5L15.5 11" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M4.5 11.5V18.5C4.5 19.6 5.4 20.5 6.5 20.5H17.5C18.6 20.5 19.5 19.6 19.5 18.5V11.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        // --- 19. VIDEO PLAYBACK CONTROLS ---
        case 'play':
        case 'play.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M7 5.2L18.5 12L7 18.8V5.2Z" fill={color} />
                </Svg>
            );
        }
        case 'pause':
        case 'pause.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Rect x="6.5" y="5" width="3.5" height="14" rx="1.5" fill={color} />
                    <Rect x="14" y="5" width="3.5" height="14" rx="1.5" fill={color} />
                </Svg>
            );
        }
        case 'backward.fill':
        case 'gobackward.10': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M11.5 6.5L3.5 12L11.5 17.5V6.5Z" fill={color} />
                    <Path d="M20.5 6.5L12.5 12L20.5 17.5V6.5Z" fill={color} />
                </Svg>
            );
        }
        case 'forward.fill':
        case 'goforward.10': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M3.5 6.5L11.5 12L3.5 17.5V6.5Z" fill={color} />
                    <Path d="M12.5 6.5L20.5 12L12.5 17.5V6.5Z" fill={color} />
                </Svg>
            );
        }
        case 'speaker.wave.2.fill':
        case 'volume': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M11 5L6 9H3C2.45 9 2 9.45 2 10V14C2 14.55 2.45 15 3 15H6L11 19V5Z" fill={color} />
                    <Path d="M15 9C16 10 16.5 11 16.5 12C16.5 13 16 14 15 15" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                    <Path d="M18 6C20 8 21 10 21 12C21 14 20 16 18 18" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'speaker.slash.fill':
        case 'mute': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M11 5L6 9H3C2.45 9 2 9.45 2 10V14C2 14.55 2.45 15 3 15H6L11 19V5Z" fill={color} opacity={0.6} />
                    <Path d="M21 3L3 21" stroke={color} strokeWidth={strokeWidth * 1.2} strokeLinecap="round" />
                    <Path d="M16 10L20 14M20 10L16 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'arrow.up.left.and.arrow.down.right':
        case 'fullscreen': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M15 3H21V9M21 3L14 10M9 21H3V15M3 21L10 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }
        case 'repeat':
        case 'loop': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path d="M17 2L21 6L17 10" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M3 11V9C3 7.34 4.34 6 6 6H21" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M7 22L3 18L7 14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M21 13V15C21 16.66 19.66 18 18 18H3" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        case 'lock.shield':
        case 'lock.shield.fill': {
            const isFilled = name === 'lock.shield.fill' || focused;
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M12 2.5L4.5 5.5V11.2C4.5 16.2 7.7 20.6 12 22C16.3 20.6 19.5 16.2 19.5 11.2V5.5L12 2.5Z"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinejoin="round"
                        fill={isFilled ? color : 'none'}
                        fillOpacity={isFilled ? 0.22 : 0}
                    />
                    <Rect x="8.8" y="11" width="6.4" height="5.2" rx="1.4" stroke={color} strokeWidth={strokeWidth * 0.9} fill={isFilled ? color : 'none'} />
                    <Path d="M10.2 11V9.3C10.2 8.2 11 7.4 12 7.4C13 7.4 13.8 8.2 13.8 9.3V11" stroke={color} strokeWidth={strokeWidth * 0.9} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'square.on.square': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Rect x="8.5" y="8.5" width="12" height="12" rx="2.5" stroke={color} strokeWidth={strokeWidth} />
                    <Path d="M15.5 8.5V6C15.5 4.62 14.38 3.5 13 3.5H6C4.62 3.5 3.5 4.62 3.5 6V13C3.5 14.38 4.62 15.5 6 15.5H8.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'star.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill={color} style={style}>
                    <Path d="M12 2.8L14.85 8.58L21.22 9.5L16.61 14L17.7 20.34L12 17.34L6.3 20.34L7.39 14L2.78 9.5L9.15 8.58L12 2.8Z" />
                </Svg>
            );
        }
        case 'ellipsis': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="6" cy="12" r="1.6" fill={color} />
                    <Circle cx="12" cy="12" r="1.6" fill={color} />
                    <Circle cx="18" cy="12" r="1.6" fill={color} />
                </Svg>
            );
        }
        case 'exclamationmark.circle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="10" fill={color} />
                    <Path d="M12 7V13" stroke="#000000" strokeWidth={2.2} strokeLinecap="round" />
                    <Circle cx="12" cy="16.8" r="1.2" fill="#000000" />
                </Svg>
            );
        }
        case 'heart.slash': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Path
                        d="M12 21.35L10.55 20.03C5.4 15.36 2 12.28 2 8.5C2 5.42 4.42 3 7.5 3C9.24 3 10.91 3.81 12 5.09C13.09 3.81 14.76 3 16.5 3C19.58 3 22 5.42 22 8.5C22 12.28 18.6 15.36 13.45 20.04L12 21.35Z"
                        stroke={color}
                        strokeWidth={strokeWidth}
                        strokeLinejoin="round"
                        opacity={0.7}
                    />
                    <Path d="M3 3L21 21" stroke={color} strokeWidth={strokeWidth * 1.1} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'person.crop.circle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="10" fill={color} opacity={0.22} />
                    <Circle cx="12" cy="12" r="9.5" stroke={color} strokeWidth={strokeWidth * 0.9} />
                    <Circle cx="12" cy="9.2" r="3" fill={color} />
                    <Path d="M6.8 18.4C7.9 15.8 9.8 14.5 12 14.5C14.2 14.5 16.1 15.8 17.2 18.4" stroke={color} strokeWidth={strokeWidth * 1.1} strokeLinecap="round" />
                </Svg>
            );
        }
        case 'arrow.triangle.2.circlepath.circle.fill': {
            return (
                <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
                    <Circle cx="12" cy="12" r="10" fill={color} opacity={0.2} />
                    <Path d="M17.5 11.2A5.5 5.5 0 0 0 7.2 9.5M6.8 6.5V9.5H9.8" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                    <Path d="M6.5 12.8A5.5 5.5 0 0 0 16.8 14.5M17.2 17.5V14.5H14.2" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
                </Svg>
            );
        }

        default:
            return null;
    }
}
