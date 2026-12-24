import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import type { EventSubscription } from 'expo-modules-core';

export type When = 'always' | 'empty' | 'idle';
export type KeyState = 'typing' | 'empty' | 'idle';
export type KeyPress = { combo: string; state: KeyState; repeat: boolean };
type Native = {
  setKeys(keys: Record<string, When>): void;
  isConnected(): boolean;
  addListener(event: 'key', fn: (e: KeyPress) => void): EventSubscription;
  addListener(event: 'keyboard', fn: (e: { connected: boolean }) => void): EventSubscription;
};
/** Physical keyboard input (Android). Null elsewhere. */
export const DshKeys: Native | null = Platform.OS === 'android' ? requireOptionalNativeModule<Native>('DshKeys') : null;
