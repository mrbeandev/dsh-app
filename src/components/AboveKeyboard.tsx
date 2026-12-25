import { useEffect, useRef, useState } from 'react';
import { Dimensions, View } from 'react-native';
import { KeyboardEvents } from 'react-native-keyboard-controller';

/**
 * Keeps its content above the on-screen keyboard, also inside a Sheet. KeyboardAvoidingView measures its
 * position on layout, which in a sheet is while it is still sliding in, and then leaves far too much space.
 * This measures when the keyboard has opened.
 */
export function AboveKeyboard({ children }: { children: React.ReactNode }) {
  const box = useRef<View>(null); const [covered, setCovered] = useState(0);
  useEffect(() => {
    const show = KeyboardEvents.addListener('keyboardDidShow', e => {
      box.current?.measureInWindow((_x, y, _w, h) => setCovered(Math.max(0, Math.round(y + h - (Dimensions.get('window').height - e.height)))));
    });
    const hide = KeyboardEvents.addListener('keyboardDidHide', () => setCovered(0));
    return () => { show.remove(); hide.remove(); };
  }, []);
  return <View ref={box} collapsable={false} style={{ flex: 1, paddingBottom: covered }}>{children}</View>;
}
