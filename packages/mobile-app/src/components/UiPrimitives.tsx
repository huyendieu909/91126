import React, { ComponentProps } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TextStyle,
  TouchableOpacity,
  View,
  ViewStyle,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { styles } from '../styles';

export type MaterialIconName = ComponentProps<typeof MaterialIcons>['name'];

export function AppIcon({
  name,
  size = 16,
  color = '#e2e8f0',
  style,
}: {
  name: MaterialIconName;
  size?: number;
  color?: string;
  style?: StyleProp<TextStyle>;
}) {
  return <MaterialIcons name={name} size={size} color={color} style={style} />;
}

export function IconLabel({
  icon,
  iconSize = 15,
  iconColor = '#e2e8f0',
  text,
  textStyle,
  containerStyle,
  gap = 6,
  numberOfLines = 1,
}: {
  icon: MaterialIconName;
  iconSize?: number;
  iconColor?: string;
  text: string;
  textStyle?: StyleProp<TextStyle>;
  containerStyle?: StyleProp<ViewStyle>;
  gap?: number;
  numberOfLines?: number;
}) {
  return (
    <View style={[styles.inlineRow, gap !== 6 ? { gap } : undefined, containerStyle]}>
      <MaterialIcons name={icon} size={iconSize} color={iconColor} />
      <Text style={[textStyle, { flexShrink: 1 }]} numberOfLines={numberOfLines}>
        {text}
      </Text>
    </View>
  );
}

export function AppModalSheet({
  visible,
  onClose,
  title,
  titleIcon,
  titleIconColor = '#818cf8',
  headerLeft,
  variant = 'card',
  scrollable = false,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  title?: string;
  titleIcon?: MaterialIconName;
  titleIconColor?: string;
  headerLeft?: React.ReactNode;
  variant?: 'card' | 'sheet';
  scrollable?: boolean;
  children: React.ReactNode;
}) {
  const cardStyle = variant === 'sheet' ? styles.sheetCard : styles.modalCard;
  const backdropStyle = variant === 'sheet' ? styles.sheetBackdrop : styles.modalBackdrop;

  const content = (
    <View style={cardStyle}>
      {title || headerLeft ? (
        <View style={styles.modalHeaderRow}>
          {headerLeft ?? (
            <View style={[styles.inlineRowStart, { flex: 1, marginRight: 8 }]}>
              {titleIcon ? (
                <MaterialIcons name={titleIcon} size={20} color={titleIconColor} />
              ) : null}
              <Text
                style={[styles.modalTitle, { flex: 1, marginBottom: 0 }]}
                numberOfLines={1}
              >
                {title}
              </Text>
            </View>
          )}
          <TouchableOpacity style={styles.modalCloseBtn} onPress={onClose}>
            <MaterialIcons name="close" size={18} color="#cbd5e1" />
          </TouchableOpacity>
        </View>
      ) : null}
      {children}
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={backdropStyle}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        {scrollable ? (
          <ScrollView
            style={styles.modalScroll}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {content}
          </ScrollView>
        ) : (
          content
        )}
      </View>
    </Modal>
  );
}

export function SearchInputBar({
  value,
  onChangeText,
  placeholder,
  inputRef,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  inputRef?: React.RefObject<React.ComponentRef<typeof TextInput> | null>;
}) {
  return (
    <View style={styles.searchBox}>
      <MaterialIcons name="search" size={18} color="#64748b" style={{ marginRight: 8 }} />
      <TextInput
        ref={inputRef}
        style={styles.searchInput}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor="#64748b"
      />
      {value.length > 0 ? (
        <TouchableOpacity style={styles.searchClearBtn} onPress={() => onChangeText('')}>
          <MaterialIcons name="close" size={16} color="#94a3b8" />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function ConfirmInlineBox({
  title,
  icon = 'warning-amber',
  iconColor = '#fbbf24',
  body,
  confirmLabel,
  cancelLabel = 'Hủy',
  busy = false,
  confirmTone = 'danger',
  onCancel,
  onConfirm,
}: {
  title: string;
  icon?: MaterialIconName;
  iconColor?: string;
  body: string;
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  confirmTone?: 'danger' | 'warn';
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <View style={styles.confirmBox}>
      <View style={[styles.inlineRowStart, { marginBottom: 4 }]}>
        <MaterialIcons name={icon} size={16} color={iconColor} />
        <Text style={[styles.confirmTitle, { marginBottom: 0, flex: 1 }]}>{title}</Text>
      </View>
      <Text style={[styles.fileMeta, { marginBottom: 8 }]}>{body}</Text>
      <View style={[styles.rowGap, { marginTop: 0 }]}>
        <TouchableOpacity style={[styles.secondaryBtn, { flex: 1 }]} onPress={onCancel}>
          <Text style={styles.secondaryBtnText}>{cancelLabel}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[
            confirmTone === 'warn' ? styles.zoneWithdrawVoteBtn : styles.dangerSolidBtn,
            { flex: 1 },
          ]}
          disabled={busy}
          onPress={onConfirm}
        >
          <Text style={styles.primaryBtnText}>{confirmLabel}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}
