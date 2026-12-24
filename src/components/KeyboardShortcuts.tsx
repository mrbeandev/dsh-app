import { useEffect, useSyncExternalStore } from 'react';
import { Platform, ScrollView, StyleSheet, ToastAndroid, View } from 'react-native';
import { useApp } from '../state/app';
import { SHORTCUT_HELP, useKeyboardConnected, useShortcuts } from '../lib/keyboard';
import { Sheet } from './Sheet';
import { T } from './ui';

let open = false; const listeners = new Set<() => void>();
const set = (v: boolean) => { open = v; listeners.forEach(l => l()); };
export const showShortcuts = () => set(true);

/** Shift+? help, plus a short note when a keyboard is connected. Mounted once at the root. */
export function KeyboardShortcuts() {
  const { colors } = useApp(); const connected = useKeyboardConnected();
  const visible = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => open, () => false);
  useShortcuts({ '?': { when: 'idle', run: showShortcuts }, 'ctrl+/': { when: 'always', run: showShortcuts } });
  useEffect(() => { if (connected && Platform.OS === 'android') ToastAndroid.show('Keyboard connected. Press Shift+? for shortcuts', ToastAndroid.LONG); }, [connected]);
  return <Sheet visible={visible} onClose={() => set(false)} title="Keyboard Shortcuts" height={0.88}>
    <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 24, gap: 16 }}>
      {SHORTCUT_HELP.map(g => <View key={g.title} style={{ gap: 8 }}>
        <T style="caption1" color="secondary" weight="600">{g.title}</T>
        {g.items.map(([keys, what]) => <View key={keys.join() + what} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ width: 164, flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>{keys.map(k => <View key={k} style={{ minWidth: 26, height: 24, paddingHorizontal: 7, borderRadius: 6, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}><T style="caption1" weight="600">{k}</T></View>)}</View>
          <View style={{ flex: 1 }}><T style="footnote">{what}</T></View>
        </View>)}
      </View>)}
    </ScrollView>
  </Sheet>;
}
