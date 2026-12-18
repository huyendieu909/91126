import React from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { styles } from '../styles';

export function AppModalSheet({
  visible,
  onClose,
  title,
  headerLeft,
  variant = 'card',
  scrollable = false,
  children,
}: {
  visible: boolean;
  onClose: () => void;
  title?: string;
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
            <Text style={[styles.modalTitle, { flex: 1, marginBottom: 0 }]} numberOfLines={1}>
              {title}
            </Text>
          )}
          <TouchableOpacity style={styles.modalCloseBtn} onPress={onClose}>
            <Text style={styles.modalCloseText}>✕</Text>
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
          <Text style={styles.searchClearText}>✕</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function ConfirmInlineBox({
  title,
  body,
  confirmLabel,
  cancelLabel = 'Hủy',
  busy = false,
  confirmTone = 'danger',
  onCancel,
  onConfirm,
}: {
  title: string;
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
      <Text style={styles.confirmTitle}>{title}</Text>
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
