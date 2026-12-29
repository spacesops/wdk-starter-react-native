import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  canonicalSpaceAddressFromRecipient,
  scriptPubKeyHexForRecipientAddress,
} from '@/utils/taproot-address-to-spk';

const STORAGE_KEY = '@spaces/receive_reservations_v1';

export type ReceiveReservation = {
  spaceAddress: string;
  scriptPubKeyHex: string;
  taprootDerivationPath: string;
  createdAt: number;
  consumedBy?: string;
};

async function loadAll(): Promise<ReceiveReservation[]> {
  const raw = await AsyncStorage.getItem(STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ReceiveReservation[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveAll(rows: ReceiveReservation[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(rows));
}

export async function listReceiveReservations(): Promise<ReceiveReservation[]> {
  return loadAll();
}

/** Unconsumed reservation for the same space address, or the latest unconsumed. */
export async function getActiveReceiveReservation(
  spaceAddress?: string
): Promise<ReceiveReservation | null> {
  const all = await loadAll();
  const norm = spaceAddress?.trim().toLowerCase();
  const open = all.filter((r) => !r.consumedBy);
  if (norm) {
    const match = open.find((r) => r.spaceAddress.trim().toLowerCase() === norm);
    if (match) return match;
  }
  if (open.length === 0) return null;
  return open.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

export async function upsertReceiveReservation(
  entry: Omit<ReceiveReservation, 'createdAt'> & { createdAt?: number }
): Promise<ReceiveReservation> {
  const all = await loadAll();
  const normAddr = entry.spaceAddress.trim().toLowerCase();
  const now = entry.createdAt ?? Date.now();
  const existingIdx = all.findIndex(
    (r) => r.spaceAddress.trim().toLowerCase() === normAddr && !r.consumedBy
  );
  const row: ReceiveReservation = {
    spaceAddress: entry.spaceAddress.trim(),
    scriptPubKeyHex: entry.scriptPubKeyHex.trim().toLowerCase(),
    taprootDerivationPath: entry.taprootDerivationPath.trim(),
    createdAt: now,
    ...(entry.consumedBy ? { consumedBy: entry.consumedBy } : {}),
  };
  if (existingIdx >= 0) {
    all[existingIdx] = { ...all[existingIdx], ...row, createdAt: all[existingIdx].createdAt };
  } else {
    all.push(row);
  }
  await saveAll(all);
  return row;
}

export async function markReceiveReservationConsumed(
  spaceAddress: string,
  consumedBy: string
): Promise<void> {
  const all = await loadAll();
  const norm = spaceAddress.trim().toLowerCase();
  let changed = false;
  for (const r of all) {
    if (r.spaceAddress.trim().toLowerCase() === norm && !r.consumedBy) {
      r.consumedBy = consumedBy.trim();
      changed = true;
      break;
    }
  }
  if (changed) await saveAll(all);
}

export async function getReceiveReservationReservedPaths(): Promise<string[]> {
  const open = (await loadAll()).filter((r) => !r.consumedBy);
  return open.map((r) => r.taprootDerivationPath).filter(Boolean);
}

export async function getReceiveReservationReservedSpks(): Promise<string[]> {
  const open = (await loadAll()).filter((r) => !r.consumedBy);
  return open.map((r) => r.scriptPubKeyHex).filter(Boolean);
}

/**
 * Match an import handoff `to` field to an unconsumed reservation (space or Taproot encoding).
 * A reservation already consumed by `handle` also matches, so a lost import can be repeated.
 */
export async function findReceiveReservationForTransferTo(
  toAddress: string,
  handle?: string
): Promise<ReceiveReservation | null> {
  const spk = scriptPubKeyHexForRecipientAddress(toAddress);
  const canonical = canonicalSpaceAddressFromRecipient(toAddress);
  const reimportHandle = handle?.trim().toLowerCase();
  const open = (await loadAll()).filter(
    (r) => !r.consumedBy || (!!reimportHandle && r.consumedBy.trim().toLowerCase() === reimportHandle)
  );

  if (canonical) {
    const c = canonical.trim().toLowerCase();
    const byAddr = open.find((r) => r.spaceAddress.trim().toLowerCase() === c);
    if (byAddr) return byAddr;
  }
  if (spk) {
    const s = spk.trim().toLowerCase();
    const bySpk = open.find((r) => r.scriptPubKeyHex.trim().toLowerCase() === s);
    if (bySpk) return bySpk;
  }
  return null;
}