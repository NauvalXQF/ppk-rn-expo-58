import {
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Firestore,
} from 'firebase/firestore';

import { getDb } from '@/services/practicumService';
import type {
  DeviceTokenRecord,
  RegisterDeviceTokenInput,
} from '@/types/notification';

const EXPO_PUSH_TOKEN_PATTERN = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

export interface TokenRegistryRepository {
  saveToken(input: RegisterDeviceTokenInput): Promise<DeviceTokenRecord>;
  removeToken(uid: string, token: string): Promise<void>;
  listTokens(uid: string): Promise<DeviceTokenRecord[]>;
}

export function isValidPushToken(token: unknown): token is string {
  return typeof token === 'string' && token.trim().length >= 5;
}

export function isExpoPushToken(token: string): boolean {
  return EXPO_PUSH_TOKEN_PATTERN.test(token.trim());
}

/**
 * Mengubah token perangkat menjadi ID dokumen Firestore yang aman untuk path
 * `users/{uid}/devices/{token}`. Expo Push Token standar tidak mengandung `/`
 * sehingga tetap terbaca langsung sebagai ID dokumen.
 */
export function encodeDeviceTokenDocId(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error('Token perangkat tidak boleh kosong.');
  }
  const safe = trimmed.replace(/\//g, '__slash__');
  if (safe === '.' || safe === '..') {
    return `token_${encodeURIComponent(trimmed)}`;
  }
  return safe;
}

export function createInMemoryTokenRegistry(): TokenRegistryRepository {
  const store = new Map<string, Map<string, DeviceTokenRecord>>();

  return {
    async saveToken(input) {
      const uid = input.uid.trim();
      const token = input.token.trim();
      if (!uid) throw new Error('UID pengguna wajib diisi saat mendaftarkan token.');
      if (!isValidPushToken(token)) {
        throw new Error('Token perangkat push notification tidak valid.');
      }
      const docId = encodeDeviceTokenDocId(token);
      let userBucket = store.get(uid);
      if (!userBucket) {
        userBucket = new Map();
        store.set(uid, userBucket);
      }
      const nowIso = new Date().toISOString();
      const existing = userBucket.get(docId);
      const record: DeviceTokenRecord = {
        token,
        platform: input.platform,
        deviceName: input.deviceName?.trim() || null,
        createdAt: existing?.createdAt ?? nowIso,
        lastActiveAt: nowIso,
      };
      userBucket.set(docId, record);
      return { ...record };
    },

    async removeToken(uid, token) {
      const cleanUid = uid.trim();
      const cleanToken = token.trim();
      if (!cleanUid || !cleanToken) return;
      const userBucket = store.get(cleanUid);
      if (!userBucket) return;
      userBucket.delete(encodeDeviceTokenDocId(cleanToken));
      if (userBucket.size === 0) {
        store.delete(cleanUid);
      }
    },

    async listTokens(uid) {
      const cleanUid = uid.trim();
      if (!cleanUid) return [];
      const userBucket = store.get(cleanUid);
      if (!userBucket) return [];
      return Array.from(userBucket.values()).map((item) => ({ ...item }));
    },
  };
}

export function createFirestoreTokenRegistry(db: Firestore): TokenRegistryRepository {
  return {
    async saveToken(input) {
      const uid = input.uid.trim();
      const token = input.token.trim();
      if (!uid) throw new Error('UID pengguna wajib diisi saat mendaftarkan token.');
      if (!isValidPushToken(token)) {
        throw new Error('Token perangkat push notification tidak valid.');
      }

      const docId = encodeDeviceTokenDocId(token);
      const ref = doc(db, 'users', uid, 'devices', docId);
      const nowIso = new Date().toISOString();
      const cleanDeviceName = input.deviceName?.trim() || null;

      const fields = { token, platform: input.platform, deviceName: cleanDeviceName, lastActiveAt: serverTimestamp() };
      try {
        await updateDoc(ref, fields);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== 'not-found' && code !== 'permission-denied') throw error;
        try {
          await setDoc(ref, { ...fields, createdAt: serverTimestamp() });
        } catch (createError) {
          if ((createError as { code?: string }).code !== 'permission-denied') throw createError;
          // Another registration may have created this device between the two writes.
          await updateDoc(ref, fields);
        }
      }

      return {
        token,
        platform: input.platform,
        deviceName: cleanDeviceName,
        createdAt: nowIso,
        lastActiveAt: nowIso,
      };
    },

    async removeToken(uid, token) {
      const cleanUid = uid.trim();
      const cleanToken = token.trim();
      if (!cleanUid || !cleanToken) return;
      const docId = encodeDeviceTokenDocId(cleanToken);
      const ref = doc(db, 'users', cleanUid, 'devices', docId);
      await deleteDoc(ref);
    },

    async listTokens() {
      throw new Error('Token perangkat hanya tersedia untuk backend.');
    },
  };
}

export const defaultInMemoryTokenRegistry = createInMemoryTokenRegistry();

function resolveTokenRepository(
  repository?: TokenRegistryRepository,
): TokenRegistryRepository {
  if (repository) return repository;
  const db = getDb();
  return db ? createFirestoreTokenRegistry(db) : defaultInMemoryTokenRegistry;
}

export async function registerDeviceToken(
  input: RegisterDeviceTokenInput,
  repository?: TokenRegistryRepository,
): Promise<DeviceTokenRecord> {
  return resolveTokenRepository(repository).saveToken(input);
}

export async function unregisterDeviceToken(
  uid: string,
  token: string,
  repository?: TokenRegistryRepository,
): Promise<void> {
  return resolveTokenRepository(repository).removeToken(uid, token);
}

export async function getUserDeviceTokens(
  uid: string,
  repository?: TokenRegistryRepository,
): Promise<DeviceTokenRecord[]> {
  return resolveTokenRepository(repository).listTokens(uid);
}

export async function getUsersDeviceTokens(
  uids: string[],
  repository?: TokenRegistryRepository,
): Promise<Map<string, DeviceTokenRecord[]>> {
  const repo = resolveTokenRepository(repository);
  const uniqueUids = Array.from(
    new Set(uids.map((u) => u.trim()).filter(Boolean)),
  );
  const tokenMap = new Map<string, DeviceTokenRecord[]>();

  await Promise.all(
    uniqueUids.map(async (uid) => {
      try {
        const tokens = await repo.listTokens(uid);
        tokenMap.set(uid, tokens);
      } catch {
        tokenMap.set(uid, []);
      }
    }),
  );

  return tokenMap;
}
