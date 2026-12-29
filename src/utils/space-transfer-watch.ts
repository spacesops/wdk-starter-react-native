const SPACES_API_BASE_URL =
  process.env.EXPO_PUBLIC_SPACES_API_BASE_URL || 'http://192.168.1.111:7264';

export type SpaceTransferWatchTarget = {
  subspace: string;
  spaceName: string;
  transferTxid: string;
  recipientScriptPubKeyHex: string;
  transferDirection: 'send' | 'receive';
};

type ListnumsEntry = {
  txid?: string;
  data?: string;
  [key: string]: unknown;
};

const INITIAL_DELAY_MS = 30_000;
const MAX_DELAY_MS = 120_000;

async function fetchListnumsBySpk(scriptPubkeyHex: string): Promise<ListnumsEntry[]> {
  const url = `${SPACES_API_BASE_URL}/api/listnums-by-spk?script_pubkey=${encodeURIComponent(scriptPubkeyHex.trim())}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`listnums-by-spk failed (${res.status})`);
  }
  const body = (await res.json()) as { nums?: unknown[] };
  const nums = Array.isArray(body.nums) ? body.nums : [];
  return nums.filter((n): n is ListnumsEntry => n != null && typeof n === 'object');
}

export type SpaceTransferWatchResult =
  | { ok: true; dataHex?: string }
  | { ok: false; reason: 'timeout' | 'aborted' };

export async function pollSpaceTransferConfirmation(
  target: SpaceTransferWatchTarget,
  options?: {
    signal?: AbortSignal;
    maxAttempts?: number;
    onDelayMs?: (ms: number) => void;
  }
): Promise<SpaceTransferWatchResult> {
  const wantTxid = target.transferTxid.trim().toLowerCase();
  const spk = target.recipientScriptPubKeyHex.trim();
  let delay = INITIAL_DELAY_MS;
  const maxAttempts = options?.maxAttempts ?? 200;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options?.signal?.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    try {
      const nums = await fetchListnumsBySpk(spk);
      const hit = nums.find(
        (n) => typeof n.txid === 'string' && n.txid.trim().toLowerCase() === wantTxid
      );
      if (hit) {
        const dataHex =
          typeof hit.data === 'string' && hit.data.trim() !== '' ? hit.data.trim() : undefined;
        return { ok: true, dataHex };
      }
    } catch (e) {
      console.warn('[SpaceTransferWatch] poll error:', e);
    }

    options?.onDelayMs?.(delay);
    if (options?.signal?.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, delay);
      options?.signal?.addEventListener('abort', () => clearTimeout(t), { once: true });
    });
    if (options?.signal?.aborted) {
      return { ok: false, reason: 'aborted' };
    }

    delay = Math.min(Math.round(delay * 1.25), MAX_DELAY_MS);
  }

  return { ok: false, reason: 'timeout' };
}