/**
 * Lớp shim nhẹ thay thế `react-native` khi chạy `packages/mobile-app/App.tsx` trong Android Dev Simulator trên trình duyệt.
 * Giúp giữ nguyên mã nguồn React Native thuần mà không cần cài đặt toàn bộ `react-native-web`.
 */
import React from 'react';

type AnyStyle = Record<string, unknown> | false | null | undefined | AnyStyle[];

/**
 * Gộp mảng style lồng nhau của React Native và chuyển đổi các thuộc tính đặc thù
 * (`paddingHorizontal`, `paddingVertical`, `borderWidth`, `flex`...) sang CSS chuẩn cho DOM.
 */
function flattenStyle(input?: AnyStyle): React.CSSProperties {
  if (!input) return {};
  const merged: Record<string, unknown> = {};

  const visit = (item: AnyStyle) => {
    if (!item) return;
    if (Array.isArray(item)) {
      for (const sub of item) visit(sub);
      return;
    }
    Object.assign(merged, item);
  };
  visit(input);

  const css: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === null) continue;
    switch (k) {
      case 'paddingHorizontal':
        css.paddingLeft = v;
        css.paddingRight = v;
        break;
      case 'paddingVertical':
        css.paddingTop = v;
        css.paddingBottom = v;
        break;
      case 'marginHorizontal':
        css.marginLeft = v;
        css.marginRight = v;
        break;
      case 'marginVertical':
        css.marginTop = v;
        css.marginBottom = v;
        break;
      case 'borderWidth':
        css.borderWidth = v;
        css.borderStyle = 'solid';
        break;
      case 'borderBottomWidth':
        css.borderBottomWidth = v;
        css.borderBottomStyle = 'solid';
        break;
      case 'flex':
        // React Native `flex: 1` tương đương `flex: 1 1 0%` để co giãn đúng trong flex container web
        css.flex = typeof v === 'number' ? `${v} ${v} 0%` : v;
        break;
      default:
        css[k] = v;
    }
  }
  return css as React.CSSProperties;
}

/** Shim `StatusBar` cung cấp chiều cao giả lập thanh trạng thái Android. */
export const StatusBar = {
  currentHeight: 28,
};

/** Shim `Platform` luôn báo `OS === 'web'` để kích hoạt nhánh Web Simulator trong `platform-fs.ts`. */
export const Platform = {
  OS: 'web' as const,
  select<T>(specifics: { web?: T; android?: T; default?: T }): T | undefined {
    return specifics.web ?? specifics.default ?? specifics.android;
  },
};

/** Shim `StyleSheet` giữ nguyên object style và cung cấp `absoluteFill`. */
export const StyleSheet = {
  absoluteFill: {
    position: 'absolute' as const,
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  },
  create<T extends Record<string, Record<string, unknown>>>(styles: T): T {
    return styles;
  },
};

/** Shim `AppState` ánh xạ sự kiện `visibilitychange` của tab trình duyệt sang `'active'` / `'background'`. */
export const AppState = {
  currentState: 'active',
  addEventListener(_type: 'change', handler: (state: string) => void) {
    const listener = () => {
      handler(document.visibilityState === 'visible' ? 'active' : 'background');
    };
    document.addEventListener('visibilitychange', listener);
    return {
      remove() {
        document.removeEventListener('visibilitychange', listener);
      },
    };
  },
};

/** Shim `BackHandler` (no-op trên trình duyệt vì không có nút Back phần cứng Android). */
export const BackHandler = {
  addEventListener(_eventName: 'hardwareBackPress', _handler: () => boolean) {
    return { remove() {} };
  },
};

/** Shim `Linking` mở URL ở tab mới trên trình duyệt. */
export const Linking = {
  async openURL(url: string): Promise<void> {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
};

/** Shim `View` dùng `div` flex column mặc định giống Yoga layout của React Native. */
export const View: React.FC<{
  style?: AnyStyle;
  children?: React.ReactNode;
}> = ({ style, children }) => (
  <div
    style={{
      display: 'flex',
      flexDirection: 'column',
      boxSizing: 'border-box',
      minWidth: 0,
      minHeight: 0,
      ...flattenStyle(style),
    }}
  >
    {children}
  </div>
);

/** Shim `SafeAreaView` chiếm trọn chiều cao khung màn hình giả lập. */
export const SafeAreaView: React.FC<{
  style?: AnyStyle;
  children?: React.ReactNode;
}> = ({ style, children }) => (
  <div
    style={{
      display: 'flex',
      flexDirection: 'column',
      boxSizing: 'border-box',
      height: '100%',
      minHeight: 0,
      overflow: 'hidden',
      ...flattenStyle(style),
    }}
  >
    {children}
  </div>
);

/** Shim `Text` hỗ trợ `numberOfLines` bằng `-webkit-line-clamp`. */
export const Text: React.FC<{
  style?: AnyStyle;
  numberOfLines?: number;
  children?: React.ReactNode;
}> = ({ style, numberOfLines, children }) => {
  const clampStyles: React.CSSProperties =
    numberOfLines && numberOfLines > 0
      ? {
          display: '-webkit-box',
          WebkitLineClamp: numberOfLines,
          WebkitBoxOrient: 'vertical',
          overflow: 'hidden',
          wordBreak: 'break-all',
        }
      : {};
  return (
    <span
      style={{
        fontFamily:
          'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        lineHeight: 1.4,
        ...clampStyles,
        ...flattenStyle(style),
      }}
    >
      {children}
    </span>
  );
};

/** Shim `TouchableOpacity` ánh xạ `onPress` -> `onClick` và `onLongPress` -> chuột phải (`onContextMenu`). */
export const TouchableOpacity: React.FC<{
  style?: AnyStyle;
  disabled?: boolean;
  onPress?: () => void;
  onLongPress?: () => void;
  children?: React.ReactNode;
}> = ({ style, disabled, onPress, onLongPress, children }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={() => {
      if (!disabled && onPress) onPress();
    }}
    onContextMenu={(e) => {
      if (!disabled && onLongPress) {
        e.preventDefault();
        onLongPress();
      }
    }}
    style={{
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
      boxSizing: 'border-box',
      border: 'none',
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      transition: 'transform 0.1s ease, opacity 0.15s ease',
      ...flattenStyle(style),
    }}
  >
    {children}
  </button>
);

/** Shim `Pressable` dùng `div[role="button"]` cho backdrop hoặc vùng nhấn tùy biến. */
export const Pressable: React.FC<{
  style?: AnyStyle | ((state: { pressed: boolean }) => AnyStyle);
  disabled?: boolean;
  onPress?: () => void;
  children?: React.ReactNode;
}> = ({ style, disabled, onPress, children }) => {
  const resolvedStyle = typeof style === 'function' ? style({ pressed: false }) : style;
  return (
    <div
      role="button"
      tabIndex={-1}
      onClick={() => {
        if (!disabled && onPress) onPress();
      }}
      style={{
        boxSizing: 'border-box',
        cursor: disabled ? 'default' : 'pointer',
        ...flattenStyle(resolvedStyle),
      }}
    >
      {children}
    </div>
  );
};

/** Shim `TextInput` chuyển đổi linh hoạt giữa `<input>` và `<textarea>` khi `multiline` được bật. */
export const TextInput: React.FC<{
  style?: AnyStyle;
  value?: string;
  onChangeText?: (text: string) => void;
  onBlur?: () => void;
  placeholder?: string;
  placeholderTextColor?: string;
  secureTextEntry?: boolean;
  multiline?: boolean;
  numberOfLines?: number;
  textAlignVertical?: 'auto' | 'top' | 'bottom' | 'center';
}> = ({
  style,
  value,
  onChangeText,
  onBlur,
  placeholder,
  secureTextEntry,
  multiline,
  numberOfLines,
}) => {
  const sharedStyle: React.CSSProperties = {
    width: '100%',
    boxSizing: 'border-box',
    outline: 'none',
    fontFamily: 'inherit',
    ...flattenStyle(style),
  };

  if (multiline) {
    return (
      <textarea
        value={value ?? ''}
        rows={numberOfLines ?? 6}
        onChange={(e) => onChangeText?.(e.target.value)}
        onBlur={onBlur}
        placeholder={placeholder}
        style={{
          ...sharedStyle,
          resize: 'vertical',
        }}
      />
    );
  }

  return (
    <input
      type={secureTextEntry ? 'password' : 'text'}
      value={value ?? ''}
      onChange={(e) => onChangeText?.(e.target.value)}
      onBlur={onBlur}
      placeholder={placeholder}
      style={sharedStyle}
    />
  );
};

/** Shim `Image` ánh xạ `resizeMode` của React Native sang `objectFit` của CSS. */
export const Image: React.FC<{
  source: { uri: string } | number;
  style?: AnyStyle;
  resizeMode?: 'contain' | 'cover' | 'stretch' | 'center';
}> = ({ source, style, resizeMode = 'contain' }) => (
  <img
    src={typeof source === 'number' ? '' : source.uri}
    alt=""
    style={{
      objectFit: resizeMode === 'stretch' ? 'fill' : resizeMode === 'center' ? 'none' : resizeMode,
      maxWidth: '100%',
      ...flattenStyle(style),
    }}
  />
);

/** Shim `Switch` dùng `<input type="checkbox">` với `accentColor`. */
export const Switch: React.FC<{
  value?: boolean;
  onValueChange?: (val: boolean) => void;
}> = ({ value, onValueChange }) => (
  <input
    type="checkbox"
    checked={Boolean(value)}
    onChange={(e) => onValueChange?.(e.target.checked)}
    style={{
      width: 18,
      height: 18,
      accentColor: '#6366f1',
      cursor: 'pointer',
    }}
  />
);

/** Shim `ScrollView` hỗ trợ cuộn dọc hoặc ngang (`horizontal`). */
export const ScrollView: React.FC<{
  style?: AnyStyle;
  contentContainerStyle?: AnyStyle;
  horizontal?: boolean;
  showsHorizontalScrollIndicator?: boolean;
  children?: React.ReactNode;
}> = ({ style, contentContainerStyle, horizontal, children }) => (
  <div
    style={{
      overflowY: horizontal ? 'hidden' : 'auto',
      overflowX: horizontal ? 'auto' : 'hidden',
      maxHeight: '100%',
      boxSizing: 'border-box',
      ...flattenStyle(style),
    }}
  >
    <div
      style={{
        display: 'flex',
        flexDirection: horizontal ? 'row' : 'column',
        boxSizing: 'border-box',
        ...flattenStyle(contentContainerStyle),
      }}
    >
      {children}
    </div>
  </div>
);

/** Shim `FlatList` render danh sách trong vùng cuộn dọc, hỗ trợ `ListEmptyComponent`. */
export function FlatList<T>({
  data,
  keyExtractor,
  renderItem,
  ListEmptyComponent,
}: {
  data: T[];
  keyExtractor: (item: T, index: number) => string;
  renderItem: (info: { item: T; index: number }) => React.ReactNode;
  ListEmptyComponent?: React.ReactNode;
  refreshing?: boolean;
  onRefresh?: () => void;
}) {
  return (
    <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
      {data.length === 0
        ? ListEmptyComponent ?? null
        : data.map((item, index) => (
            <React.Fragment key={keyExtractor(item, index)}>
              {renderItem({ item, index })}
            </React.Fragment>
          ))}
    </div>
  );
}

/** Shim `Modal` phủ tuyệt đối trong khung màn hình giả lập và hỗ trợ đóng bằng phím `Escape`. */
export const Modal: React.FC<{
  visible?: boolean;
  transparent?: boolean;
  animationType?: string;
  onRequestClose?: () => void;
  children?: React.ReactNode;
}> = ({ visible, onRequestClose, children }) => {
  React.useEffect(() => {
    if (!visible || !onRequestClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onRequestClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visible, onRequestClose]);

  if (!visible) return null;
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 50,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {children}
    </div>
  );
};

/** Shim `ActivityIndicator` hiển thị vòng xoay CSS animation. */
export const ActivityIndicator: React.FC<{
  color?: string;
  size?: 'small' | 'large' | number;
}> = ({ color = '#6366f1', size = 'small' }) => {
  const px = size === 'large' ? 32 : typeof size === 'number' ? size : 18;
  return (
    <div
      style={{
        width: px,
        height: px,
        borderRadius: '50%',
        border: `3px solid rgba(99,102,241,0.2)`,
        borderTopColor: color,
        animation: 'rnSpin 0.8s linear infinite',
      }}
    />
  );
};
