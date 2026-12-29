import Header from '@/components/header';
import {
  SendSpaceModalProvider,
  SendSpaceOpenButton,
} from '@/components/send-space-modal-provider';
import VerifiedZonesResults from '@/components/verified-zones-results';
import { useDebouncedNavigation } from '@/hooks/use-debounced-navigation';
import { useFocusEffect } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  InteractionManager,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { QRCode } from '@tetherto/wdk-uikit-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '@/constants/colors';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { toast } from 'sonner-native';
import { ChevronDown, ChevronRight } from 'lucide-react-native';
import { AssetTicker } from '@/config/assets';
import { NetworkType } from '@/config/networks';
import { WDKService } from '@/services/wdk-service';
import { FiatCurrency, pricingService } from '@/services/pricing-service';
import { useWalletManager } from '@spacesops/wdk-react-native-core';
import { resolveCurrentWalletId } from '@/utils/resolve-current-wallet-id';
import { resolveTaprootForScriptPubKey } from '@/utils/resolve-taproot-for-script-pubkey';
import {
  isValidSpaceAddress,
  scriptPubKeyHexToTaprootAddress,
  spaceAddressToScriptPubKeyHex,
  spaceAddressToTaprootAddress,
  taprootAddressToSpaceAddress,
  taprootXOnlyPubkeyHexFromScriptPubkeyHex,
} from '@/utils/taproot-address-to-spk';
import {
  encodeSpaceTransferHandoff,
  transferHandoffFromRow,
  type SpaceTransferHandoffRecord,
} from '@/utils/space-transfer-payload';
import { pollSpaceTransferConfirmation } from '@/utils/space-transfer-watch';
import {
  notifyMySpaceRowPatch,
  requestSpaceTransferPoll,
} from '@/utils/space-transfer-poll-bridge';
import getChainsConfig from '@/config/get-chains-config';
import {
  buildSpacesScanDerivationPaths,
  fullPathToWalletRelativePath,
  getBitcoinTaprootPathPrefix,
} from '@/utils/spaces-scan-paths';
import { buildPaymentWatchRequestBody } from '@/utils/build-payment-watch-body';
import { formatMySpaceHandleStatusLabel } from '@/utils/format-my-space-status';
import {
  encodeNpubFromPubKeyHex,
  encodeNsecFromPrivKeyHex,
  xOnlyPubKeyHexFromPrivKeyHex,
} from '@/utils/nip19-encode';
import { validateStoredCertificate } from '@/utils/validate-stored-certificate';
import type { VerifiedZoneSummary } from '@/utils/extract-zone-attributes';
import { WDKSpaces, type UpdateOnchainHexParams } from '@/utils/wdk-spaces';
import {
  conservativePointerPaymentFeeSats,
  extractFeerateSatPerVbFromJson,
} from '@/utils/pointer-payment-fee';
import { requestPurchaseStatusPoll } from '@/utils/purchase-poll-bridge';
import { loadPrimaryRecordsFromCertrelay } from '@/utils/load-primary-records-from-certrelay';
import { readSeqVersionFromRecordsHex } from '@/lib/wire';
import { formatSpacesVerifyError } from '@/utils/resolve-spaces-query';

const SPACES_API_BASE_URL =
  process.env.EXPO_PUBLIC_SPACES_API_BASE_URL || 'http://192.168.1.111:7264';

const SPACES_APP_NAME = 'spaces-wallet';

const FUNDING_BTC_ACCOUNT_INDEX = Number.parseInt(
  process.env.EXPO_PUBLIC_SPACES_FUNDING_BTC_ACCOUNT_INDEX ?? '0',
  10
);

function extractTxidFromListnumsEntry(entry: unknown): string | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const o = entry as Record<string, unknown>;
  for (const k of ['txid', 'tx_id', 'tx_hash', 'hash', 'transaction_id']) {
    const v = o[k];
    if (typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v)) {
      return v.toLowerCase();
    }
  }
  return undefined;
}

type MySpaceRow = {
  subspace: string;
  spaceName: string;
  handle?: string;
  status?:
    | 'purchasing'
    | 'purchased'
    | 'pending'
    | 'pending_payment'
    | 'processing'
    | 'confirmed'
    | 'expired'
    | 'cancelled'
    | string;
  jobId?: number;
  /** Must match `pollJobStatus` unified API when resuming on My Spaces. */
  unifiedStatusPurchaseType?: 'subname' | 'pointer';
  scriptPubKeyHex?: string;
  /** BIP-86 full derivation path reserved at purchase time. */
  taprootDerivationPath?: string;
  chainPresence?: 'on-chain' | 'off-chain';
  listnumsLastDataHex?: string;
  /** Tx that created the latest on-chain num (from listnums) — required to spend the 1077-sat output. */
  priorTxid?: string;
  newDataHex?: string;
  subsHandleStatus?: string | null;
  subsCommitmentRootConfirming?: boolean;
  subsPipelineBatchConfirming?: boolean;
  tenantQuotePaymentConfirmed?: boolean | null;
  transferTxid?: string;
  transferRecipient?: string;
  transferRecipientSpk?: string;
  transferDirection?: 'send' | 'receive';
  /** Sender's last record SEQ, carried in the transfer handoff. */
  transferRecordSeq?: number;
  /** Sender's broadcast transfer details; kept after confirmation for re-showing the handoff. */
  transferHandoff?: SpaceTransferHandoffRecord;
  /** Floor for the next certrelay publish SEQ (from an imported transfer). */
  minRecordSeq?: number;
  /** SEQ of this wallet's last successful certrelay publish. */
  lastPublishedRecordSeq?: number;
};

async function patchMySpaceRowInStorage(
  subspaceKey: string,
  spaceNameLower: string,
  patch: Partial<MySpaceRow>
): Promise<void> {
  notifyMySpaceRowPatch(subspaceKey, spaceNameLower, patch);
  const stored = await AsyncStorage.getItem('mySpaces');
  if (!stored) return;
  const loaded = JSON.parse(stored) as MySpaceRow[];
  const updated = loaded.map((s) =>
    s.subspace === subspaceKey && s.spaceName === spaceNameLower ? { ...s, ...patch } : s
  );
  await AsyncStorage.setItem('mySpaces', JSON.stringify(updated));
}

function formatHandoffTime(ms: number | undefined): string {
  return ms ? new Date(ms).toLocaleString() : '—';
}

function mergeMySpaceRowIntoSpaceData(
  prev: MySpaceRow | null,
  space: MySpaceRow,
  scriptPubKeyHexParam?: string
): MySpaceRow {
  return {
    subspace: space.subspace,
    spaceName: space.spaceName,
    handle: space.handle ?? prev?.handle,
    status: space.status ?? prev?.status,
    jobId: space.jobId ?? prev?.jobId,
    unifiedStatusPurchaseType: space.unifiedStatusPurchaseType ?? prev?.unifiedStatusPurchaseType,
    scriptPubKeyHex: space.scriptPubKeyHex ?? prev?.scriptPubKeyHex ?? scriptPubKeyHexParam,
    taprootDerivationPath: space.taprootDerivationPath ?? prev?.taprootDerivationPath,
    chainPresence: space.chainPresence ?? prev?.chainPresence,
    listnumsLastDataHex: space.listnumsLastDataHex ?? prev?.listnumsLastDataHex,
    priorTxid: space.priorTxid ?? prev?.priorTxid,
    newDataHex: space.newDataHex ?? prev?.newDataHex,
    subsHandleStatus: space.subsHandleStatus ?? prev?.subsHandleStatus,
    subsCommitmentRootConfirming:
      space.subsCommitmentRootConfirming ?? prev?.subsCommitmentRootConfirming,
    subsPipelineBatchConfirming:
      space.subsPipelineBatchConfirming ?? prev?.subsPipelineBatchConfirming,
    tenantQuotePaymentConfirmed:
      space.tenantQuotePaymentConfirmed ?? prev?.tenantQuotePaymentConfirmed,
    transferTxid: space.transferTxid ?? prev?.transferTxid,
    transferRecipient: space.transferRecipient ?? prev?.transferRecipient,
    transferRecipientSpk: space.transferRecipientSpk ?? prev?.transferRecipientSpk,
    transferDirection: space.transferDirection ?? prev?.transferDirection,
    transferRecordSeq: space.transferRecordSeq ?? prev?.transferRecordSeq,
    transferHandoff: space.transferHandoff ?? prev?.transferHandoff,
    minRecordSeq: space.minRecordSeq ?? prev?.minRecordSeq,
    lastPublishedRecordSeq: space.lastPublishedRecordSeq ?? prev?.lastPublishedRecordSeq,
  };
}

/** Highest known record SEQ for a handle: certrelay (still verifies pre-transfer) vs stored values. */
async function resolveSenderRecordSeq(
  handle: string,
  row: MySpaceRow | null
): Promise<number | undefined> {
  const known = [row?.lastPublishedRecordSeq, row?.minRecordSeq].filter(
    (n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  );
  try {
    const result = await loadPrimaryRecordsFromCertrelay(handle);
    const relaySeq = readSeqVersionFromRecordsHex(result.recordsHex);
    if (relaySeq != null) known.push(relaySeq);
  } catch (e) {
    console.warn('[Subspace] Send Space: could not read record SEQ from certrelay', e);
  }
  return known.length > 0 ? Math.max(...known) : undefined;
}

/** RPC-derived presence from GET /api/listnums-by-spk (distinct from purchase `status`). */
export type ChainPresence = 'on-chain' | 'off-chain';

/** Matches `UnifiedStatus` in spaces.tsx — if `status` is in this set, the row is not "Unknown". */
const KNOWN_PURCHASE_STATUSES = new Set<string>([
  'pending_payment',
  'processing',
  'confirmed',
  'proof_created',
  'proof_batched',
  'proof_committed',
  'certificate_pending',
  'certificate_delivered',
  'sptr_creating',
  'sptr_created',
  'sptr_delivered',
  'expired',
  'cancelled',
  'purchasing',
  'requesting',
  'discovered',
  'pending',
  'purchased',
]);

async function fetchListnumsBySpk(scriptPubkeyHex: string): Promise<{ nums: unknown[] }> {
  const url = `${SPACES_API_BASE_URL}/api/listnums-by-spk?script_pubkey=${encodeURIComponent(scriptPubkeyHex)}`;
  console.log('[Subspace] listnums-by-spk — GET', url);
  const res = await fetch(url);
  const text = await res.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const nums = Array.isArray(o.nums) ? o.nums : [];
  console.log('[Subspace] listnums-by-spk — response', {
    ok: res.ok,
    status: res.status,
    numsLength: nums.length,
    body: body ?? text,
  });
  if (!res.ok) {
    throw new Error(`listnums-by-spk failed (${res.status})`);
  }
  return { nums };
}

type UpdateOnchainStep = 'intro' | 'quoting' | 'confirm' | 'broadcasting';

type SendSpaceModalStep = 'hidden' | 'quoting' | 'review' | 'broadcasting' | 'handoff';

type TakeOnchainModalStep = 'intro' | 'loading' | 'quote' | 'sending';

type SptrPriceQuote = {
  sptrPriceSats: number;
  /** Wallet network fee estimate for the memo spend (satoshis). */
  estimatedFeeSats: number;
  /** Approx. wallet debit: `postTotalPriceSats` + `estimatedFeeSats`. */
  totalSats: number;
  nextReceiveAddress: string;
  /** Platform `block_fee` sent on POST `purchase_type: "pointer"` (satoshis). */
  blockFeeSats: number;
  /** Amount to pay to `nextReceiveAddress` per server (satoshis). */
  postTotalPriceSats: number;
  /** Pointer purchase created at quote time (Proceed); Pay only broadcasts. */
  pointerPurchase: Record<string, unknown>;
};

/** @see PURCHASE.md — `payment_watch` / pointer watch specs on POST /spaces/... */
type PointerPaymentWatchSpec = {
  method?: string;
  path: string;
  body?: Record<string, unknown>;
};

const POINTER_PURCHASE_CONF_TARGET = 1;

/** Fallback when GET /spaces quote lacks block_fee: PURCHASE.md commitment sizing. */
const POINTER_PURCHASE_BLOCK_FEE_FALLBACK_VBYTES = 256;

function parseNumSats(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function purchaseIdFromRecord(d: Record<string, unknown>): number | undefined {
  const v = d.purchase_id ?? d.purchaseId;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function jobIdFromPurchaseRecord(d: Record<string, unknown>): number | undefined {
  const v = d.job_id ?? d.jobId;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** SPTR / pointer line price (sats) from GET /spaces/:space/:subspace?format=json */
function pointerPriceSatsFromSpacesQuote(data: Record<string, unknown>): number {
  return parseNumSats(
    data.sptr_price ?? data.sptr_price_sats ?? data.pointer_price ?? data.sptrPriceSats
  );
}

/**
 * Standalone pointer purchases do not use a SUBS quote. For taken handles, GET /spaces
 * returns `state: "taken"` and omits `sptr_price` — use tenant config (PURCHASE.md).
 */
async function fetchTenantSptrPriceSats(
  baseUrl: string,
  tenantName: string
): Promise<number | null> {
  const tenant = tenantName.trim().toLowerCase();
  if (!tenant) return null;
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/api/tenants/${encodeURIComponent(tenant)}/sptr-price`;
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) {
      console.warn('[Subspace] GET /api/tenants/.../sptr-price', res.status, text.slice(0, 240));
      return null;
    }
    const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const n = parseNumSats(data.sptr_price);
    if (Number.isFinite(n) && n > 0) {
      console.log('[Subspace] sptr_price from tenant config:', n);
      return Math.trunc(n);
    }
    return null;
  } catch (e) {
    console.warn('[Subspace] GET sptr-price failed:', e);
    return null;
  }
}

async function resolvePointerPriceSatsForTakeOnchain(
  baseUrl: string,
  spaceLower: string,
  spacesQuote: Record<string, unknown>
): Promise<number | null> {
  const fromQuote = pointerPriceSatsFromSpacesQuote(spacesQuote);
  if (Number.isFinite(fromQuote) && fromQuote > 0) {
    return Math.trunc(fromQuote);
  }
  return fetchTenantSptrPriceSats(baseUrl, spaceLower);
}

async function fetchSpacesQuoteJsonOnce(
  baseUrl: string,
  spaceLower: string,
  subspaceTrimmed: string
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; retryable: boolean; status: number; body: string }
> {
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/spaces/${encodeURIComponent(spaceLower)}/${encodeURIComponent(subspaceTrimmed)}?app=${SPACES_APP_NAME}&format=json`;
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    const text = await res.text();
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      return { ok: false, retryable, status: res.status, body: text.slice(0, 500) };
    }
    try {
      const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      return { ok: true, data };
    } catch {
      return { ok: false, retryable: false, status: res.status, body: text.slice(0, 200) };
    }
  } catch {
    return { ok: false, retryable: true, status: 0, body: 'network error' };
  }
}

/** PURCHASE.md: WDK `sendTransactionWithMemo` → 64-char lowercase txid. */
function transactionIdFromSendResult(result: unknown): string | null {
  if (result == null) return null;
  if (typeof result === 'string') {
    const s = result.trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(s) ? s : null;
  }
  if (typeof result === 'object' && result !== null && 'hash' in result) {
    const h = (result as { hash?: unknown }).hash;
    if (typeof h === 'string') {
      const s = h.trim().toLowerCase();
      return /^[0-9a-f]{64}$/.test(s) ? s : null;
    }
  }
  return null;
}

function isInsufficientBalanceSendError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  const lower = msg.toLowerCase();
  return (
    lower.includes('insufficient balance') ||
    lower.includes('insufficient funds') ||
    lower.includes('not enough funds')
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Network errors / 5xx / 408 / 429: back off and retry up to this many attempts. */
const SPACES_API_TRANSIENT_MAX_ATTEMPTS = 3;

type WatchPointerAttemptResult =
  | { ok: true }
  | { ok: false; retryable: boolean; status?: number; detail?: string };

/**
 * PURCHASE.md: POST /api/purchases/watch-pointer-payment-by-handle?space=...
 * Body: { handle, transaction_id } — handle must match ?space= (subname@space).
 */
async function postWatchPointerPaymentByHandleOnce(
  baseUrl: string,
  spaceQuery: string,
  handle: string,
  transactionId: string
): Promise<WatchPointerAttemptResult> {
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/api/purchases/watch-pointer-payment-by-handle?space=${encodeURIComponent(spaceQuery)}`;
  const start = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ handle, transaction_id: transactionId }),
    });
    const ms = Date.now() - start;
    const text = await res.text();
    if (res.ok) {
      console.log('[Subspace] watch-pointer-payment-by-handle OK', { ms, body: text || '(empty)' });
      return { ok: true };
    }
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    console.error(
      `[Subspace] watch-pointer-payment-by-handle (${ms}ms)`,
      res.status,
      text?.slice(0, 300) || '(empty)'
    );
    return { ok: false, retryable, status: res.status, detail: text?.slice(0, 200) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[Subspace] watch-pointer-payment-by-handle network error', msg);
    return { ok: false, retryable: true, detail: msg };
  }
}

async function postWatchPointerPaymentByHandleWithRetry(
  baseUrl: string,
  spaceQuery: string,
  handle: string,
  transactionId: string
): Promise<{ ok: boolean; exhaustedRetries: boolean }> {
  for (let attempt = 1; attempt <= SPACES_API_TRANSIENT_MAX_ATTEMPTS; attempt++) {
    const r = await postWatchPointerPaymentByHandleOnce(baseUrl, spaceQuery, handle, transactionId);
    if (r.ok) return { ok: true, exhaustedRetries: false };
    if (!r.retryable) {
      console.warn('[Subspace] watch-pointer-payment-by-handle: not retrying (client error)', r);
      return { ok: false, exhaustedRetries: false };
    }
    if (attempt < SPACES_API_TRANSIENT_MAX_ATTEMPTS) {
      const backoffMs = 1000 * (1 << (attempt - 1));
      console.log(
        `[Subspace] watch-pointer-payment-by-handle: retry in ${backoffMs}ms (${attempt}/${SPACES_API_TRANSIENT_MAX_ATTEMPTS})`
      );
      await delay(backoffMs);
    }
  }
  return { ok: false, exhaustedRetries: true };
}

async function postWatchPaymentSpecOnce(
  baseUrl: string,
  spec: PointerPaymentWatchSpec,
  purchaseId: number | undefined,
  transactionId: string
): Promise<WatchPointerAttemptResult> {
  let path = spec.path;
  if (/\{purchase_id\}|\{purchaseId\}/.test(path)) {
    if (purchaseId == null) {
      return { ok: false, retryable: false, detail: 'path requires purchase_id' };
    }
    path = path
      .replace(/\{purchase_id\}/g, String(purchaseId))
      .replace(/\{purchaseId\}/g, String(purchaseId));
  }
  const b = baseUrl.replace(/\/$/, '');
  const url = /^https?:\/\//i.test(path) ? path : `${b}${path.startsWith('/') ? path : `/${path}`}`;
  const method = (spec.method || 'POST').toUpperCase();
  const start = Date.now();
  try {
    const bodyObj = buildPaymentWatchRequestBody(spec.body, transactionId);
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(bodyObj),
    });
    const ms = Date.now() - start;
    const text = await res.text();
    if (res.ok) {
      console.log('[Subspace] payment watch spec OK', { ms, url, body: text?.slice(0, 200) });
      return { ok: true };
    }
    const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
    console.error(`[Subspace] payment watch spec (${ms}ms)`, res.status, text?.slice(0, 300));
    return { ok: false, retryable, status: res.status, detail: text?.slice(0, 200) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[Subspace] payment watch spec network error', msg);
    return { ok: false, retryable: true, detail: msg };
  }
}

async function registerPointerPaymentWatchFromPostResponse(
  baseUrl: string,
  spaceLower: string,
  handle: string,
  purchase: Record<string, unknown>,
  transactionId: string
): Promise<{ ok: boolean; exhaustedRetries: boolean }> {
  const purchaseId = purchaseIdFromRecord(purchase);
  const trySpec = async (spec: unknown): Promise<boolean> => {
    if (
      !spec ||
      typeof spec !== 'object' ||
      typeof (spec as PointerPaymentWatchSpec).path !== 'string'
    ) {
      return false;
    }
    const r = await postWatchPaymentSpecOnce(
      baseUrl,
      spec as PointerPaymentWatchSpec,
      purchaseId,
      transactionId
    );
    return r.ok;
  };

  if (await trySpec(purchase.payment_watch)) {
    return { ok: true, exhaustedRetries: false };
  }
  const pbh = purchase.pointer_watch_by_handle ?? purchase.pointer_payment_watch_by_handle;
  if (await trySpec(pbh)) {
    return { ok: true, exhaustedRetries: false };
  }
  return postWatchPointerPaymentByHandleWithRetry(baseUrl, spaceLower, handle, transactionId);
}

async function postStandalonePointerPurchase(
  baseUrl: string,
  spaceLower: string,
  subspaceKey: string,
  handle: string,
  priceSats: number,
  blockFeeSats: number
): Promise<
  { ok: true; data: Record<string, unknown> } | { ok: false; status: number; body: string }
> {
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/spaces/${encodeURIComponent(spaceLower)}/${encodeURIComponent(subspaceKey)}?app=${SPACES_APP_NAME}&format=json`;
  const payload = {
    purchase_type: 'pointer',
    block_fee: blockFeeSats,
    handle,
    price: priceSats,
    conf_target: POINTER_PURCHASE_CONF_TARGET,
  };
  console.log('[Subspace] POST pointer purchase', url, payload);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, status: res.status, body: text };
  }
  try {
    const data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    return { ok: true, data };
  } catch {
    return { ok: false, status: res.status, body: text || 'invalid JSON' };
  }
}

/**
 * SpacesOps-style platform feerate (e.g. https://spacesops.com/api/estimate-fee?conf_target=1&mode=conservative).
 * Uses SPACES_API_BASE_URL so dev/staging hosts work the same way.
 */
async function fetchFeerateFromPlatformEstimateFee(baseUrl: string): Promise<number | null> {
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/api/estimate-fee?conf_target=1&mode=conservative`;
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const r = extractFeerateSatPerVbFromJson(data);
    if (r != null) {
      console.log('[Subspace] feerate from GET /api/estimate-fee:', r, url);
    }
    return r;
  } catch {
    return null;
  }
}

async function resolvePointerBlockFeeSats(
  sptrRaw: Record<string, unknown> | null,
  baseUrl: string,
  spaceLower: string,
  subspaceTrimmed: string
): Promise<number> {
  const o = sptrRaw ?? {};
  for (const k of [
    o.block_fee,
    o['1_block_fee'],
    o.pointer_block_fee,
    o.block_pointer_fee,
    o.platform_block_fee,
  ]) {
    const n = parseNumSats(k);
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  try {
    const b = baseUrl.replace(/\/$/, '');
    const url = `${b}/spaces/${encodeURIComponent(spaceLower)}/${encodeURIComponent(subspaceTrimmed)}?app=${SPACES_APP_NAME}&format=json`;
    const res = await fetch(url);
    if (res.ok) {
      const d = (await res.json()) as Record<string, unknown>;
      const bf = parseNumSats(d['1_block_fee'] ?? d.block_fee);
      if (Number.isFinite(bf) && bf >= 0) {
        console.log('[Subspace] pointer block_fee from GET /spaces quote:', bf);
        return Math.trunc(bf);
      }
    }
  } catch {
    /* fall through */
  }
  const feerate = await fetchFeerateFromPlatformEstimateFee(baseUrl);
  if (feerate != null) {
    const fallback = Math.ceil(POINTER_PURCHASE_BLOCK_FEE_FALLBACK_VBYTES * feerate * 1.15);
    console.warn('[Subspace] pointer block_fee from feerate fallback:', fallback);
    return Math.max(1, fallback);
  }
  return 0;
}

async function fetchFeerateFromSpacesQuote(
  baseUrl: string,
  spaceNameLower: string,
  subspaceTrimmed: string
): Promise<number | null> {
  const b = baseUrl.replace(/\/$/, '');
  const url = `${b}/spaces/${encodeURIComponent(spaceNameLower)}/${encodeURIComponent(subspaceTrimmed)}?app=${SPACES_APP_NAME}&format=json`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const r = extractFeerateSatPerVbFromJson(data);
    if (r != null) {
      console.log('[Subspace] feerate from GET /spaces quote:', r, url);
    }
    return r;
  } catch {
    return null;
  }
}

async function fetchFeerateFromTenantEstimateFee(
  baseUrl: string,
  spaceNameLower: string
): Promise<number | null> {
  const b = baseUrl.replace(/\/$/, '');
  const candidates = [
    `${b}/api/tenants/${encodeURIComponent(spaceNameLower)}/estimatefee?blocks=1`,
    `${b}/api/tenants/${encodeURIComponent(spaceNameLower)}/estimatefee?conf_target=1`,
    `${b}/api/estimatefee?space=${encodeURIComponent(spaceNameLower)}&blocks=1`,
  ];
  for (const url of candidates) {
    try {
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) continue;
      const text = await res.text();
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        continue;
      }
      const r = extractFeerateSatPerVbFromJson(data);
      if (r != null) {
        console.log('[Subspace] feerate from tenant estimatefee:', r, url);
        return r;
      }
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

async function resolvePointerPaymentFeerateSatPerVb(
  baseUrl: string,
  spaceNameLower: string,
  subspaceTrimmed: string,
  sptrPriceBody: unknown
): Promise<number | null> {
  const fromBody = extractFeerateSatPerVbFromJson(sptrPriceBody);
  if (fromBody != null) {
    console.log('[Subspace] feerate from quote JSON:', fromBody);
    return fromBody;
  }
  const fromPlatform = await fetchFeerateFromPlatformEstimateFee(baseUrl);
  if (fromPlatform != null) return fromPlatform;
  const fromQuote = await fetchFeerateFromSpacesQuote(baseUrl, spaceNameLower, subspaceTrimmed);
  if (fromQuote != null) return fromQuote;
  return fetchFeerateFromTenantEstimateFee(baseUrl, spaceNameLower);
}

async function fiatLabelForFeeSats(feeSats: number): Promise<string | null> {
  try {
    if (!pricingService.isReady()) {
      await pricingService.initialize();
    }
    let rate = pricingService.getExchangeRate(AssetTicker.BTC, FiatCurrency.USD);
    if (rate == null || rate === 0) {
      await pricingService.refreshExchangeRates();
      rate = pricingService.getExchangeRate(AssetTicker.BTC, FiatCurrency.USD);
    }
    const btc = feeSats / 100_000_000;
    const usd = await pricingService.getFiatValue(btc, AssetTicker.BTC, FiatCurrency.USD);
    if (!Number.isFinite(usd)) return null;
    return usd.toLocaleString('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  } catch {
    return null;
  }
}

type KeyDisplayMode = 'public' | 'private' | 'tweaked';

const KEY_DISPLAY_LABELS: Record<KeyDisplayMode, string> = {
  public: 'Public Key',
  private: 'Private Key',
  tweaked: 'Tweaked Private Key',
};

function nextKeyDisplayMode(mode: KeyDisplayMode): KeyDisplayMode {
  if (mode === 'public') return 'private';
  if (mode === 'private') return 'tweaked';
  return 'public';
}

type NostrDisplayMode = 'npub' | 'nsec';

const NOSTR_DISPLAY_LABELS: Record<NostrDisplayMode, string> = {
  npub: 'NPUB',
  nsec: 'NSEC',
};

function nextNostrDisplayMode(mode: NostrDisplayMode): NostrDisplayMode {
  return mode === 'npub' ? 'nsec' : 'npub';
}
export default function SubspaceScreen() {
  const insets = useSafeAreaInsets();
  const router = useDebouncedNavigation();
  const expoRouter = useRouter();
  const { wallets, activeWalletId } = useWalletManager();
  const currentWalletId = resolveCurrentWalletId(activeWalletId, wallets);
  const {
    subspace,
    spaceName,
    scriptPubKeyHex: scriptPubKeyHexParam,
    statusLabel: statusLabelParam,
    scannedSpaceAddress,
  } = useLocalSearchParams<{
    subspace: string;
    spaceName: string;
    scriptPubKeyHex?: string;
    statusLabel?: string;
    scannedSpaceAddress?: string;
  }>();

  const [spaceData, setSpaceData] = useState<MySpaceRow | null>(null);
  const [showDeleteConfirmation, setShowDeleteConfirmation] = useState(false);
  const [showTakeOnchainDialog, setShowTakeOnchainDialog] = useState(false);
  const [takeOnchainStep, setTakeOnchainStep] = useState<TakeOnchainModalStep>('intro');
  const [sptrQuote, setSptrQuote] = useState<SptrPriceQuote | null>(null);
  const [showUpdateOnchainModal, setShowUpdateOnchainModal] = useState(false);
  const [chainResolutionLoading, setChainResolutionLoading] = useState(false);
  const [updateOnchainStep, setUpdateOnchainStep] = useState<UpdateOnchainStep>('intro');
  const [quotedFeeSats, setQuotedFeeSats] = useState<number | null>(null);
  const [quotedUsdLabel, setQuotedUsdLabel] = useState<string | null>(null);
  const [broadcastParams, setBroadcastParams] = useState<UpdateOnchainHexParams | null>(null);
  const [sendSpaceModalStep, setSendSpaceModalStep] = useState<SendSpaceModalStep>('hidden');
  const [sendSpaceRecipient, setSendSpaceRecipient] = useState('');
  const [sendSpaceQuotedHex, setSendSpaceQuotedHex] = useState('');
  const [sendSpaceQuotedFeeSats, setSendSpaceQuotedFeeSats] = useState<number | null>(null);
  const [sendSpaceTransferUri, setSendSpaceTransferUri] = useState('');
  const [sendSpaceRecordSeq, setSendSpaceRecordSeq] = useState<number | undefined>(undefined);
  const sendSpaceWatchAbortRef = useRef<AbortController | null>(null);
  const [receiveCertificateLoading, setReceiveCertificateLoading] = useState(false);
  const [hasStoredCertificate, setHasStoredCertificate] = useState(false);
  const [certificateValidateLoading, setCertificateValidateLoading] = useState(false);
  const [certificateVerifiedZones, setCertificateVerifiedZones] = useState<VerifiedZoneSummary[]>(
    []
  );
  const [certificateVerifyError, setCertificateVerifyError] = useState<string | null>(null);
  const [certificateVerifyInfo, setCertificateVerifyInfo] = useState<string | null>(null);
  const [certificateRequestedHandleFound, setCertificateRequestedHandleFound] = useState<
    boolean | null
  >(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [editAttributesLoading, setEditAttributesLoading] = useState(false);
  const certificateStorageKey = useMemo(() => {
    if (!subspace?.trim() || !spaceName) {
      return null;
    }
    return `spaces_cert_${spaceName.toLowerCase()}_${subspace.trim()}`;
  }, [subspace, spaceName]);

  const takeOnchainDialogVisibleRef = useRef(false);
  useEffect(() => {
    takeOnchainDialogVisibleRef.current = showTakeOnchainDialog;
  }, [showTakeOnchainDialog]);

  const [taprootReceiveAddress, setTaprootReceiveAddress] = useState<string | null>(null);
  const [taprootDerivationPath, setTaprootDerivationPath] = useState<string | null>(null);
  const [taprootKeyMaterial, setTaprootKeyMaterial] = useState<{
    internalPubKeyHex?: string;
    privateKeyHex?: string;
    tweakedPrivateKeyHex?: string;
  } | null>(null);
  const [keyDisplayMode, setKeyDisplayMode] = useState<KeyDisplayMode>('public');
  const [nostrDisplayMode, setNostrDisplayMode] = useState<NostrDisplayMode>('npub');
  const [taprootAddressLoading, setTaprootAddressLoading] = useState(false);
  const [taprootKeyMaterialLoading, setTaprootKeyMaterialLoading] = useState(false);
  /** Script pubkey whose key material is already in state (or being derived), so re-expanding Details does not re-derive. */
  const keyMaterialSpkRef = useRef<string | null>(null);

  const scriptPubKeyForKeys = spaceData?.scriptPubKeyHex?.trim() || '';
  const storedTaprootDerivationPath = spaceData?.taprootDerivationPath?.trim() || '';

  /** Saves a scanned derivation path so later visits hit the single-index fast path. */
  const persistTaprootDerivationPath = useCallback(
    async (derivationPath: string) => {
      if (!subspace || !spaceName) return;
      const spaceLower = spaceName.toLowerCase();
      try {
        const stored = await AsyncStorage.getItem('mySpaces');
        if (stored) {
          const loaded = JSON.parse(stored) as MySpaceRow[];
          let changed = false;
          const updated = loaded.map((s) => {
            if (
              s.subspace === subspace &&
              s.spaceName === spaceLower &&
              s.taprootDerivationPath !== derivationPath
            ) {
              changed = true;
              return { ...s, taprootDerivationPath: derivationPath };
            }
            return s;
          });
          if (changed) {
            await AsyncStorage.setItem('mySpaces', JSON.stringify(updated));
          }
        }
      } catch (e) {
        console.warn('[Subspace] could not persist taproot derivation path', e);
      }
      setSpaceData((prev) =>
        prev && prev.taprootDerivationPath !== derivationPath
          ? { ...prev, taprootDerivationPath: derivationPath }
          : prev
      );
    },
    [subspace, spaceName]
  );

  useEffect(() => {
    if (!scriptPubKeyForKeys) {
      setTaprootReceiveAddress(null);
      setTaprootDerivationPath(null);
      setTaprootKeyMaterial(null);
      setTaprootAddressLoading(false);
      keyMaterialSpkRef.current = null;
      return;
    }
    const bitcoinNetwork = (getChainsConfig().bitcoin as { network?: string } | undefined)?.network;
    setTaprootReceiveAddress(scriptPubKeyHexToTaprootAddress(scriptPubKeyForKeys, bitcoinNetwork));
    setTaprootAddressLoading(false);
    if (keyMaterialSpkRef.current !== scriptPubKeyForKeys.toLowerCase()) {
      keyMaterialSpkRef.current = null;
      setTaprootKeyMaterial(null);
    }
  }, [scriptPubKeyForKeys]);

  useEffect(() => {
    if (storedTaprootDerivationPath) {
      setTaprootDerivationPath(storedTaprootDerivationPath);
    }
  }, [storedTaprootDerivationPath]);

  // Private / tweaked keys are only shown inside Details and need a mnemonic derivation on the
  // JS thread, so derive them lazily (after the expand animation) instead of on screen mount.
  useEffect(() => {
    const spk = scriptPubKeyForKeys.toLowerCase();
    if (!detailsExpanded || !spk || keyMaterialSpkRef.current === spk) {
      return;
    }
    keyMaterialSpkRef.current = spk;

    let cancelled = false;
    let done = false;
    setTaprootKeyMaterialLoading(true);
    const task = InteractionManager.runAfterInteractions(() => {
      resolveTaprootForScriptPubKey(spk, {
        derivationPath: storedTaprootDerivationPath || undefined,
        walletId: currentWalletId,
      })
        .then(async (r) => {
          if (cancelled) return;
          if (r?.address) {
            setTaprootReceiveAddress(r.address);
          }
          const resolvedPath = r?.derivationPath?.trim();
          if (resolvedPath) {
            setTaprootDerivationPath(resolvedPath);
            if (resolvedPath !== storedTaprootDerivationPath) {
              await persistTaprootDerivationPath(resolvedPath);
            }
          }
          setTaprootKeyMaterial(
            r
              ? {
                  internalPubKeyHex: r.internalPubKeyHex,
                  privateKeyHex: r.privateKeyHex,
                  tweakedPrivateKeyHex: r.tweakedPrivateKeyHex,
                }
              : null
          );
          done = true;
        })
        .catch((e) => {
          console.warn('[Subspace] Taproot key derivation failed:', e);
        })
        .finally(() => {
          if (cancelled) return;
          if (!done) keyMaterialSpkRef.current = null;
          setTaprootKeyMaterialLoading(false);
        });
    });
    return () => {
      cancelled = true;
      task.cancel();
      if (!done && keyMaterialSpkRef.current === spk) {
        keyMaterialSpkRef.current = null;
      }
      setTaprootKeyMaterialLoading(false);
    };
    // storedTaprootDerivationPath is read at start only; persisting a new path must not re-derive.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailsExpanded, scriptPubKeyForKeys, currentWalletId, persistTaprootDerivationPath]);

  useEffect(() => {
    if (showUpdateOnchainModal) {
      setUpdateOnchainStep('intro');
      setQuotedFeeSats(null);
      setQuotedUsdLabel(null);
      setBroadcastParams(null);
    }
  }, [showUpdateOnchainModal]);

  useEffect(() => {
    if (!showTakeOnchainDialog) {
      setTakeOnchainStep('intro');
      setSptrQuote(null);
    }
  }, [showTakeOnchainDialog]);

  const refreshStoredCertificateFlag = useCallback(async () => {
    if (!certificateStorageKey) {
      setHasStoredCertificate(false);
      return;
    }
    try {
      const v = await AsyncStorage.getItem(certificateStorageKey);
      setHasStoredCertificate(Boolean(v?.trim()));
    } catch {
      setHasStoredCertificate(false);
    }
  }, [certificateStorageKey]);

  useEffect(() => {
    void refreshStoredCertificateFlag();
  }, [refreshStoredCertificateFlag]);

  useFocusEffect(
    useCallback(() => {
      void refreshStoredCertificateFlag();
    }, [refreshStoredCertificateFlag])
  );

  // Load space data from AsyncStorage
  useEffect(() => {
    const loadSpaceData = async () => {
      if (!subspace || !spaceName) return;

      try {
        const stored = await AsyncStorage.getItem('mySpaces');
        if (stored) {
          const loadedSpaces = JSON.parse(stored) as MySpaceRow[];
          const space = loadedSpaces.find(
            (s) => s.subspace === subspace && s.spaceName === spaceName.toLowerCase()
          );
          if (space) {
            setSpaceData(mergeMySpaceRowIntoSpaceData(null, space, scriptPubKeyHexParam));
          } else if (scriptPubKeyHexParam) {
            setSpaceData({
              subspace,
              spaceName: spaceName.toLowerCase(),
              scriptPubKeyHex: scriptPubKeyHexParam,
            });
          }
        } else if (scriptPubKeyHexParam) {
          setSpaceData({
            subspace,
            spaceName: spaceName.toLowerCase(),
            scriptPubKeyHex: scriptPubKeyHexParam,
          });
        }
      } catch (error) {
        console.error('[Subspace] Failed to load space data:', error);
      }
    };

    loadSpaceData();
  }, [subspace, spaceName, scriptPubKeyHexParam]);

  useFocusEffect(
    useCallback(() => {
      if (!subspace || !spaceName) return;
      (async () => {
        try {
          const stored = await AsyncStorage.getItem('mySpaces');
          if (!stored) return;
          const loadedSpaces = JSON.parse(stored) as MySpaceRow[];
          const space = loadedSpaces.find(
            (s) => s.subspace === subspace && s.spaceName === spaceName.toLowerCase()
          );
          if (space) {
            setSpaceData((prev) => mergeMySpaceRowIntoSpaceData(prev, space, scriptPubKeyHexParam));
          }
        } catch (e) {
          console.error('[Subspace] focus reload:', e);
        }
      })();
    }, [subspace, spaceName, scriptPubKeyHexParam])
  );

  /** True when we should call listnums-by-spk: missing/unknown status, or Discovered from Find Spaces. */
  const shouldRunListnumsResolution = (row: MySpaceRow | null): boolean => {
    if (!row) return false;
    // Certificate phase: need script pub key / listnums for the same detail UI as on-chain (and Hex Tool data).
    if (row.status === 'certificate_pending' || row.status === 'certificate_delivered') {
      if (!row.scriptPubKeyHex?.trim() || !row.chainPresence) {
        return true;
      }
    }
    if (row.chainPresence) return false;
    if (row.status === 'discovered') return true;
    if (!row.status) return true;
    return !KNOWN_PURCHASE_STATUSES.has(row.status);
  };

  /**
   * Resolves script pubkey: route param / stored row, or derive all BIP-86 paths from
   * `buildSpacesScanDerivationPaths()` and pick the on-chain one (listnums) when multiple indices.
   */
  async function resolveSpkAndListnumsForSubspace(
    row: MySpaceRow
  ): Promise<{ spk: string; nums: unknown[] } | null> {
    const fromParamOrStore = scriptPubKeyHexParam || row.scriptPubKeyHex;
    if (fromParamOrStore?.trim()) {
      try {
        const { nums } = await fetchListnumsBySpk(fromParamOrStore.trim());
        return { spk: fromParamOrStore.trim(), nums };
      } catch (e) {
        console.error('[Subspace] listnums-by-spk (stored spk) failed:', e);
        return null;
      }
    }

    const fullPaths = buildSpacesScanDerivationPaths();
    if (fullPaths.length === 0) {
      console.warn(
        '[Subspace] No scan paths — set EXPO_PUBLIC_SPACES_ACCOUNT_NUMBER / EXPO_PUBLIC_SPACES_ACCOUNT_GAP in .env'
      );
      return null;
    }
    const { bip, coinType } = getBitcoinTaprootPathPrefix();
    const rels: string[] = [];
    for (const p of fullPaths) {
      const rel = fullPathToWalletRelativePath(p, bip, coinType);
      if (rel) {
        rels.push(rel);
      }
    }
    if (rels.length === 0) {
      return null;
    }
    let entries: { scriptPubKeyHex?: string }[];
    try {
      const { addressesJson } = await WDKSpaces.deriveTaprootAddressesFromPaths(rels);
      entries = JSON.parse(addressesJson) as { scriptPubKeyHex?: string }[];
    } catch (e) {
      console.error('[Subspace] deriveTaprootAddressesFromPaths failed:', e);
      return null;
    }
    const spks = entries
      .map((e) => e.scriptPubKeyHex)
      .filter((h): h is string => typeof h === 'string' && h.length > 0);
    if (spks.length === 0) {
      return null;
    }

    if (spks.length === 1) {
      try {
        const { nums } = await fetchListnumsBySpk(spks[0]);
        return { spk: spks[0], nums };
      } catch (e) {
        console.error('[Subspace] listnums-by-spk (single derived spk) failed:', e);
        return null;
      }
    }

    const listnumsResults = await Promise.all(
      spks.map(async (h) => {
        try {
          const { nums } = await fetchListnumsBySpk(h);
          return { h, nums } as const;
        } catch {
          return { h, nums: [] as unknown[] } as const;
        }
      })
    );
    for (const { h, nums } of listnumsResults) {
      if (nums.length > 0) {
        return { spk: h, nums };
      }
    }
    // All off-chain: use first path’s listnums result (already fetched above).
    return { spk: spks[0], nums: listnumsResults[0].nums };
  }

  /** Sender spk for Send Space — storage, route param, or derive (scan can return before load effect finishes). */
  const ensureSenderScriptPubKeyHex = useCallback(async (): Promise<string | null> => {
    const fromParam = typeof scriptPubKeyHexParam === 'string' ? scriptPubKeyHexParam.trim() : '';
    const fromState = spaceData?.scriptPubKeyHex?.trim() ?? '';
    if (fromState) return fromState;
    if (fromParam) return fromParam;

    const spaceLower = spaceName.toLowerCase();
    try {
      const stored = await AsyncStorage.getItem('mySpaces');
      if (stored) {
        const loaded = JSON.parse(stored) as MySpaceRow[];
        const row = loaded.find((s) => s.subspace === subspace && s.spaceName === spaceLower);
        if (row?.scriptPubKeyHex?.trim()) {
          setSpaceData((prev) => mergeMySpaceRowIntoSpaceData(prev, row, scriptPubKeyHexParam));
          return row.scriptPubKeyHex.trim();
        }
      }
    } catch (e) {
      console.warn('[Subspace] ensureSenderScriptPubKeyHex storage:', e);
    }

    const row: MySpaceRow =
      spaceData ??
      ({
        subspace,
        spaceName: spaceLower,
        chainPresence: 'on-chain',
      } as MySpaceRow);
    const resolved = await resolveSpkAndListnumsForSubspace(row);
    if (!resolved?.spk?.trim()) {
      return null;
    }
    setSpaceData((prev) =>
      mergeMySpaceRowIntoSpaceData(prev, { ...row, scriptPubKeyHex: resolved.spk }, scriptPubKeyHexParam)
    );
    return resolved.spk.trim();
  }, [subspace, spaceName, scriptPubKeyHexParam, spaceData]);

  useEffect(() => {
    if (!subspace || !spaceName || !spaceData) return;
    if (!shouldRunListnumsResolution(spaceData)) return;

    let cancelled = false;
    (async () => {
      setChainResolutionLoading(true);
      try {
        const resolved = await resolveSpkAndListnumsForSubspace(spaceData);
        if (cancelled || !resolved) {
          if (!resolved) {
            toast.error(
              'Could not derive script pubkey from wallet paths or load listnums. Check .env and network.'
            );
          }
          return;
        }
        const { spk, nums } = resolved;
        if (cancelled) return;

        const chainPresence: ChainPresence = nums.length > 0 ? 'on-chain' : 'off-chain';
        let listnumsLastDataHex: string | undefined;
        let priorTxid: string | undefined;
        if (nums.length > 0) {
          const last = nums[nums.length - 1];
          if (last && typeof last === 'object' && 'data' in last) {
            const d = (last as { data?: unknown }).data;
            listnumsLastDataHex = typeof d === 'string' ? d : undefined;
          }
          priorTxid = extractTxidFromListnumsEntry(last);
        }

        const stored = await AsyncStorage.getItem('mySpaces');
        if (stored) {
          const loadedSpaces = JSON.parse(stored) as MySpaceRow[];
          const updated = loadedSpaces.map((s) =>
            s.subspace === subspace && s.spaceName === spaceName.toLowerCase()
              ? {
                  ...s,
                  scriptPubKeyHex: spk,
                  chainPresence,
                  listnumsLastDataHex,
                  priorTxid,
                }
              : s
          );
          await AsyncStorage.setItem('mySpaces', JSON.stringify(updated));
        }

        if (!cancelled) {
          setSpaceData((prev) =>
            prev
              ? {
                  ...prev,
                  scriptPubKeyHex: spk,
                  chainPresence,
                  listnumsLastDataHex,
                  priorTxid,
                }
              : prev
          );
        }
      } catch (e) {
        console.error('[Subspace] listnums-by-spk:', e);
        toast.error(e instanceof Error ? e.message : 'Chain status check failed');
      } finally {
        setChainResolutionLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [subspace, spaceName, spaceData]);

  const handleReceiveCertificate = useCallback(async () => {
    if (!subspace?.trim() || !spaceName || !certificateStorageKey) {
      toast.error('Missing subspace or space name');
      return;
    }
    const hadExisting = hasStoredCertificate;
    setReceiveCertificateLoading(true);
    try {
      const space = encodeURIComponent(spaceName.toLowerCase());
      const sub = encodeURIComponent(subspace.trim());
      const url = `${SPACES_API_BASE_URL}/api/subsd/spaces/${space}/${sub}/cert.json`;
      console.log('[Subspace] GET certificate', url);
      const res = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' } });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Certificate could not be loaded (${res.status})`);
      }
      let data: unknown;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        throw new Error('Certificate response is not valid JSON');
      }
      const payload = {
        receivedAt: Date.now(),
        url,
        certificate: data,
      };
      await AsyncStorage.setItem(certificateStorageKey, JSON.stringify(payload));
      setHasStoredCertificate(true);
      setCertificateVerifiedZones([]);
      setCertificateVerifyError(null);
      setCertificateVerifyInfo(null);
      setCertificateRequestedHandleFound(null);
      toast.success(
        hadExisting ? 'Latest certificate saved on this device' : 'Certificate saved on this device'
      );
    } catch (e) {
      console.error('[Subspace] receive certificate', e);
      toast.error(e instanceof Error ? e.message : 'Failed to download certificate');
    } finally {
      setReceiveCertificateLoading(false);
    }
  }, [subspace, spaceName, certificateStorageKey, hasStoredCertificate]);

  const handleValidateCertificate = useCallback(async () => {
    if (!certificateStorageKey || !subspace?.trim() || !spaceName) {
      toast.error('Missing subspace or space name');
      return;
    }
    const handle = `${subspace.trim()}@${spaceName.toLowerCase()}`;

    setCertificateValidateLoading(true);
    setCertificateVerifiedZones([]);
    setCertificateVerifyError(null);
    setCertificateVerifyInfo(null);
    setCertificateRequestedHandleFound(null);

    try {
      const raw = await AsyncStorage.getItem(certificateStorageKey);
      if (!raw) {
        setHasStoredCertificate(false);
        toast.error('No stored certificate found');
        return;
      }
      const payload = JSON.parse(raw) as { certificate?: unknown };
      const result = await validateStoredCertificate(handle, payload.certificate);
      setCertificateVerifiedZones(result.zones);
      setCertificateRequestedHandleFound(result.requestedHandleFound);
      setCertificateVerifyInfo(result.infoMessage ?? null);
      setCertificateVerifyError(result.warning ?? null);
      if (result.requestedHandleFound) {
        toast.success(
          result.verificationMethod === 'stored-certificate'
            ? 'Certificate verified'
            : 'Certificate verified via certrelay'
        );
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Certificate validation failed';
      setCertificateVerifyInfo(null);
      setCertificateVerifyError(message);
      toast.error(message);
    } finally {
      setCertificateValidateLoading(false);
    }
  }, [certificateStorageKey, subspace, spaceName]);

  const handleDeletePress = () => {
    setShowDeleteConfirmation(true);
  };

  const handleCancelDelete = () => {
    setShowDeleteConfirmation(false);
  };

  const handleConfirmDelete = async () => {
    if (!spaceData) return;

    const { subspace: spaceSubspace, spaceName: spaceSpaceName } = spaceData;

    // Remove from AsyncStorage
    try {
      const stored = await AsyncStorage.getItem('mySpaces');
      if (stored) {
        const loadedSpaces = JSON.parse(stored);
        const filtered = loadedSpaces.filter(
          (s: { subspace: string; spaceName: string }) =>
            !(s.subspace === spaceSubspace && s.spaceName === spaceSpaceName)
        );
        await AsyncStorage.setItem('mySpaces', JSON.stringify(filtered));
        console.log(
          '[Subspace] Removed space from AsyncStorage:',
          spaceSubspace,
          '@',
          spaceSpaceName
        );
      }
    } catch (error) {
      console.error('[Subspace] Failed to remove space from AsyncStorage:', error);
      Alert.alert('Error', 'Failed to delete space');
      return;
    }

    // Close confirmation dialog
    setShowDeleteConfirmation(false);

    // Show success message
    toast.success(`Removed ${spaceSubspace}@${spaceSpaceName}`);

    // Navigate back to spaces page
    router.back();
  };

  if (!subspace || !spaceName) {
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        <Header title="Spaces" />
        <View style={styles.scrollContent}>
          <Text style={styles.errorText}>Invalid space</Text>
        </View>
      </View>
    );
  }

  const displayName = `${subspace}@${spaceName}`;

  // Same labels as the My Spaces STATUS column (see format-my-space-status.ts).
  const getStatusText = (): string => {
    const fromRow = formatMySpaceHandleStatusLabel(spaceData);
    if (fromRow !== 'Unknown') return fromRow;
    if (typeof statusLabelParam === 'string' && statusLabelParam.trim()) {
      return statusLabelParam.trim();
    }
    return 'Unknown';
  };

  const handleStatusLabel = getStatusText();
  const transferReadOnly =
    spaceData?.status === 'sent' ||
    spaceData?.status === 'sending' ||
    spaceData?.status === 'receiving';
  /** Edit Attributes: Committed (off-chain cert records) or On-chain. */
  const isEditAttributesEnabled =
    !chainResolutionLoading &&
    !transferReadOnly &&
    (handleStatusLabel === 'Committed' || handleStatusLabel === 'On-chain');
  /** Edit Fallback writes on-chain data; only once listnums resolved to On-chain. */
  const isEditFallbackEnabled =
    !chainResolutionLoading && !transferReadOnly && handleStatusLabel === 'On-chain';

  const handleForHexTool = `${subspace}@${spaceName.toLowerCase()}`;

  const hexToolBaseParams = {
    subspace,
    spaceName,
    seedWireFromSubspace: '1' as const,
    ...(spaceData?.chainPresence != null ? { chainPresence: spaceData.chainPresence } : {}),
    ...(spaceData?.scriptPubKeyHex ? { scriptPubKeyHex: spaceData.scriptPubKeyHex } : {}),
    ...(spaceData?.taprootDerivationPath
      ? { taprootDerivationPath: spaceData.taprootDerivationPath }
      : {}),
    ...(() => {
      const floor = Math.max(
        spaceData?.minRecordSeq ?? 0,
        spaceData?.lastPublishedRecordSeq ?? 0
      );
      return floor > 0 ? { minRecordSeq: String(floor) } : {};
    })(),
  };

  const handleEditAttributes = async () => {
    if (!isEditAttributesEnabled || editAttributesLoading) return;
    setEditAttributesLoading(true);
    try {
      console.log('[Subspace] Edit Attributes: certrelay query for', handleForHexTool);
      const result = await loadPrimaryRecordsFromCertrelay(handleForHexTool);
      const recordsHex = result.recordsHex?.trim();
      const attributesJson =
        result.attributes.length > 0
          ? JSON.stringify(
              result.attributes.map((attr) => ({
                type: attr.type,
                key: attr.key,
                value: attr.values.join(''),
              }))
            )
          : undefined;
      if (result.warning && !recordsHex && result.attributes.length === 0) {
        toast.error(result.warning);
      }
      router.push({
        pathname: '/hex-tool',
        params: {
          ...hexToolBaseParams,
          hexToolMode: 'attributes',
          ...(recordsHex ? { primaryRecordsHex: recordsHex } : {}),
          ...(attributesJson ? { primaryRecordsJson: encodeURIComponent(attributesJson) } : {}),
        },
      });
    } catch (error) {
      console.error('[Subspace] Edit Attributes certrelay query failed:', error);
      toast.error(formatSpacesVerifyError(error, handleForHexTool));
      router.push({
        pathname: '/hex-tool',
        params: {
          ...hexToolBaseParams,
          hexToolMode: 'attributes',
        },
      });
    } finally {
      setEditAttributesLoading(false);
    }
  };

  const showSendSpaceButton =
    !chainResolutionLoading &&
    !transferReadOnly &&
    (spaceData?.chainPresence === 'on-chain' || handleStatusLabel === 'On-chain');

  const runSendSpaceTransferWatch = useCallback(
    (row: MySpaceRow) => {
        if (
          row.status !== 'sending' ||
          !row.transferTxid?.trim() ||
          !row.transferRecipientSpk?.trim()
        ) {
          return;
        }
        sendSpaceWatchAbortRef.current?.abort();
        const ac = new AbortController();
        sendSpaceWatchAbortRef.current = ac;
        void (async () => {
          const result = await pollSpaceTransferConfirmation(
            {
              subspace: row.subspace,
              spaceName: row.spaceName,
              transferTxid: row.transferTxid!,
              recipientScriptPubKeyHex: row.transferRecipientSpk!,
              transferDirection: 'send',
            },
            { signal: ac.signal }
          );
          if (!result.ok) return;
          const handoff = transferHandoffFromRow(row);
          const patch: Partial<MySpaceRow> = {
            status: 'sent',
            chainPresence: 'on-chain',
            ...(handoff ? { transferHandoff: { ...handoff, confirmedAt: Date.now() } } : {}),
          };
          await patchMySpaceRowInStorage(row.subspace, row.spaceName, patch);
          setSpaceData((prev) => (prev ? { ...prev, ...patch } : prev));
          toast.success('Transfer confirmed on-chain (Sent)');
        })();
      },
    []
  );

  useEffect(() => {
    if (spaceData?.status === 'sending') {
      runSendSpaceTransferWatch(spaceData);
    }
    return () => {
      sendSpaceWatchAbortRef.current?.abort();
    };
  }, [
    spaceData?.status,
    spaceData?.transferTxid,
    spaceData?.transferRecipientSpk,
    spaceData?.subspace,
    spaceData?.spaceName,
    runSendSpaceTransferWatch,
  ]);

  const handleSendSpaceRecipient = useCallback(
    (spaceAddress: string) => {
      const normalized = spaceAddress.trim();
      void (async () => {
        const senderSpk = await ensureSenderScriptPubKeyHex();
        if (!senderSpk) {
          toast.error(
            'Missing script pubkey for this handle — wait for chain check or open this space from My Spaces again'
          );
          return;
        }
        if (!isValidSpaceAddress(normalized)) {
          toast.error('Invalid space address');
          return;
        }
        const recipientSpk = spaceAddressToScriptPubKeyHex(normalized);
        const taprootTo = spaceAddressToTaprootAddress(normalized);
        if (!recipientSpk || !taprootTo) {
          toast.error('Could not decode recipient space address');
          return;
        }
        if (recipientSpk.toLowerCase() === senderSpk.toLowerCase()) {
          toast.error('Cannot send to your own space address');
          return;
        }
        const bitcoinNetwork = (getChainsConfig().bitcoin as { network?: string } | undefined)
          ?.network;
        const ownTaproot = scriptPubKeyHexToTaprootAddress(senderSpk, bitcoinNetwork);
        const ownSpaceAddr = ownTaproot ? taprootAddressToSpaceAddress(ownTaproot) : null;
        if (ownSpaceAddr) {
          const ownHrp = ownSpaceAddr.split('1')[0]?.toLowerCase();
          const recHrp = normalized.split('1')[0]?.toLowerCase();
          if (ownHrp && recHrp && ownHrp !== recHrp) {
            toast.error('Recipient must use the same network as this wallet');
            return;
          }
        }
        setSendSpaceRecipient(normalized);
        setSendSpaceModalStep('quoting');
        try {
          const senderRow: MySpaceRow =
            spaceData?.scriptPubKeyHex?.trim().toLowerCase() === senderSpk.toLowerCase() && spaceData
              ? spaceData
              : {
                  subspace,
                  spaceName: spaceName.toLowerCase(),
                  scriptPubKeyHex: senderSpk,
                  ...(spaceData ?? {}),
                };
          const { nums } = await fetchListnumsBySpk(senderSpk);
          if (nums.length === 0) {
            throw new Error('No on-chain num found for this handle');
          }
          const last = nums[nums.length - 1];
          const priorTxid = extractTxidFromListnumsEntry(last);
          if (!priorTxid) {
            throw new Error('listnums did not return a prior transaction id');
          }
          let dataHex = senderRow?.listnumsLastDataHex?.trim() ?? '';
          if (last && typeof last === 'object' && 'data' in last) {
            const d = (last as { data?: unknown }).data;
            if (typeof d === 'string' && d.trim()) dataHex = d.trim();
          }
          const dest = await resolveTaprootForScriptPubKey(senderSpk, {
            derivationPath: senderRow?.taprootDerivationPath ?? spaceData?.taprootDerivationPath,
            walletId: currentWalletId,
          });
          if (!dest) {
            throw new Error('Could not resolve signing path for this handle');
          }
          const fundingIdx = Number.isFinite(FUNDING_BTC_ACCOUNT_INDEX) ? FUNDING_BTC_ACCOUNT_INDEX : 0;
          const params: UpdateOnchainHexParams = {
            network: 'bitcoin',
            fundingAccountIndex: fundingIdx,
            options: {
              to: taprootTo,
              hex: dataHex,
              priorTx: priorTxid,
              priorAccountRelativePath: dest.priorAccountRelativePath,
              confirmationTarget: 1,
            },
          };
          const [{ txHex, fee }, recordSeq] = await Promise.all([
            WDKSpaces.quoteUpdateTransactionWithHexTX(params),
            resolveSenderRecordSeq(`${subspace}@${spaceName.toLowerCase()}`, senderRow),
          ]);
          setSendSpaceRecordSeq(recordSeq);
          setSendSpaceQuotedHex(txHex);
          const feeNum = fee != null && fee !== '' ? Number(fee) : NaN;
          setSendSpaceQuotedFeeSats(Number.isFinite(feeNum) ? Math.max(0, Math.round(feeNum)) : null);
          setSendSpaceModalStep('review');
        } catch (e) {
          console.error('[Subspace] Send Space quote:', e);
          toast.error(e instanceof Error ? e.message : 'Transfer quote failed');
          setSendSpaceModalStep('hidden');
        }
      })();
    },
    [spaceData, currentWalletId, ensureSenderScriptPubKeyHex]
  );

  const handleSendSpaceBroadcast = useCallback(async () => {
    if (!sendSpaceQuotedHex.trim() || !spaceData) {
      toast.error('Missing quoted transaction');
      return;
    }
    const recipientSpk = spaceAddressToScriptPubKeyHex(sendSpaceRecipient);
    if (!recipientSpk) {
      toast.error('Invalid recipient');
      return;
    }
    setSendSpaceModalStep('broadcasting');
    try {
      const fundingIdx = Number.isFinite(FUNDING_BTC_ACCOUNT_INDEX) ? FUNDING_BTC_ACCOUNT_INDEX : 0;
      const { hash } = await WDKSpaces.broadcastRawTransaction({
        network: 'bitcoin',
        fundingAccountIndex: fundingIdx,
        hex: sendSpaceQuotedHex,
      });
      const spaceLower = spaceName.toLowerCase();
      const handoff: SpaceTransferHandoffRecord = {
        txid: hash.toLowerCase(),
        to: sendSpaceRecipient.trim(),
        toSpk: recipientSpk,
        ...(sendSpaceRecordSeq != null ? { seq: sendSpaceRecordSeq } : {}),
        ...(sendSpaceQuotedFeeSats != null ? { feeSats: sendSpaceQuotedFeeSats } : {}),
        broadcastAt: Date.now(),
      };
      const patch: Partial<MySpaceRow> = {
        status: 'sending',
        transferTxid: hash,
        transferRecipient: sendSpaceRecipient.trim(),
        transferRecipientSpk: recipientSpk,
        transferDirection: 'send',
        ...(sendSpaceRecordSeq != null ? { transferRecordSeq: sendSpaceRecordSeq } : {}),
        transferHandoff: handoff,
      };
      await patchMySpaceRowInStorage(subspace, spaceLower, patch);
      setSpaceData((prev) => (prev ? { ...prev, ...patch } : prev));
      setSendSpaceTransferUri(encodeSpaceTransferHandoff(subspace.trim(), spaceLower, handoff));
      setSendSpaceModalStep('handoff');
      requestSpaceTransferPoll({
        subspace: subspace.trim(),
        spaceName: spaceLower,
        transferTxid: hash,
        recipientScriptPubKeyHex: recipientSpk,
        transferDirection: 'send',
      });
      toast.success(`Transfer broadcast — ${hash.slice(0, 16)}…`);
    } catch (e) {
      console.error('[Subspace] Send Space broadcast:', e);
      toast.error(e instanceof Error ? e.message : 'Broadcast failed');
      setSendSpaceModalStep('review');
    }
  }, [
    sendSpaceQuotedHex,
    sendSpaceQuotedFeeSats,
    sendSpaceRecipient,
    sendSpaceRecordSeq,
    spaceData,
    subspace,
    spaceName,
  ]);

  const clearScannedSpaceAddressParam = useCallback(() => {
    try {
      expoRouter.setParams({ scannedSpaceAddress: '' });
    } catch {
      /* route may not support param updates */
    }
  }, [expoRouter]);

  const handleSendSpaceScan = useCallback(() => {
    router.push({
      pathname: '/scan-qr',
      params: {
        scanMode: 'spaceAddress',
        returnRoute: '/subspace',
        subspace,
        spaceName,
        ...(scriptPubKeyHexParam ? { scriptPubKeyHex: scriptPubKeyHexParam } : {}),
        ...(statusLabelParam ? { statusLabel: statusLabelParam } : {}),
        ...(spaceData?.scriptPubKeyHex && !scriptPubKeyHexParam
          ? { scriptPubKeyHex: spaceData.scriptPubKeyHex }
          : {}),
      },
    });
  }, [
    router,
    subspace,
    spaceName,
    scriptPubKeyHexParam,
    statusLabelParam,
    spaceData?.scriptPubKeyHex,
  ]);

  const showTakeOnchainButton = spaceData?.chainPresence === 'off-chain';
  const takeOnchainBusy =
    showTakeOnchainDialog &&
    (takeOnchainStep === 'loading' || takeOnchainStep === 'sending');

  const hasPendingOnchainUpdate = Boolean(
    spaceData?.newDataHex && spaceData.newDataHex.trim().length > 0
  );

  const validateOnchainUpdatePrereqs = (): string | null => {
    if (!spaceData?.newDataHex?.trim()) return 'No wire payload — use Hex Tool first';
    if (!spaceData.scriptPubKeyHex) {
      return 'Missing script pubkey — wait for chain check or set EXPO_PUBLIC_SPACES_ACCOUNT_GAP=1';
    }
    if (!spaceData.priorTxid) {
      return 'Missing prior transaction id (listnums must include a txid for the latest num).';
    }
    return null;
  };

  const handleQuoteOnchainUpdate = async () => {
    const err = validateOnchainUpdatePrereqs();
    if (err) {
      toast.error(err);
      return;
    }
    setUpdateOnchainStep('quoting');
    try {
      const dest = await resolveTaprootForScriptPubKey(spaceData!.scriptPubKeyHex!, {
        derivationPath: spaceData?.taprootDerivationPath,
        walletId: currentWalletId,
      });
      if (!dest) {
        toast.error('Script pubkey does not match any configured Spaces scan path');
        setUpdateOnchainStep('intro');
        return;
      }
      const fundingIdx = Number.isFinite(FUNDING_BTC_ACCOUNT_INDEX) ? FUNDING_BTC_ACCOUNT_INDEX : 0;
      const params: UpdateOnchainHexParams = {
        network: 'bitcoin',
        fundingAccountIndex: fundingIdx,
        options: {
          to: dest.address,
          hex: spaceData!.newDataHex!.trim(),
          priorTx: spaceData!.priorTxid!,
          priorAccountRelativePath: dest.priorAccountRelativePath,
          confirmationTarget: 1,
        },
      };
      const { txHex, fee } = await WDKSpaces.quoteUpdateTransactionWithHexTX(params);
      console.log('[Subspace] quoteUpdateTransactionWithHexTX:', txHex);
      const feeNum = fee != null && fee !== '' ? Number(fee) : NaN;
      const sats = Number.isFinite(feeNum) ? Math.max(0, Math.round(feeNum)) : null;
      setQuotedFeeSats(sats);
      setQuotedUsdLabel(sats != null ? await fiatLabelForFeeSats(sats) : null);
      setBroadcastParams(params);
      setUpdateOnchainStep('confirm');
    } catch (e) {
      console.error('[Subspace] quoteUpdateTransactionWithHexTX:', e);
      toast.error(e instanceof Error ? e.message : 'Quote failed');
      setUpdateOnchainStep('intro');
    }
  };

  const handleConfirmOnchainBroadcast = async () => {
    if (!broadcastParams) {
      toast.error('Missing transaction parameters — try again');
      setUpdateOnchainStep('intro');
      return;
    }
    setUpdateOnchainStep('broadcasting');
    try {
      const { hash, fee } = await WDKSpaces.updateTransactionWithHex(broadcastParams);
      console.log('[Subspace] updateTransactionWithHex — txid:', hash, 'fee:', fee);
      setShowUpdateOnchainModal(false);
      Alert.alert('Transaction sent', `Transaction ID:\n${hash}`, [{ text: 'OK' }]);
      toast.success(`Transaction broadcast — ${hash.slice(0, 16)}…`);
    } catch (e) {
      console.error('[Subspace] updateTransactionWithHex:', e);
      toast.error(e instanceof Error ? e.message : 'Broadcast failed');
      setUpdateOnchainStep('confirm');
    }
  };

  const handleTakeOnchainProceed = async () => {
    setTakeOnchainStep('loading');
    const subspaceKey = subspace.trim();
    const spaceLower = spaceName.toLowerCase();
    const handleForPurchase = `${subspaceKey}@${spaceLower}`;
    console.log('[Subspace] Take on-chain quote — GET /spaces + POST pointer purchase');
    try {
      let spacesData: Record<string, unknown> | null = null;
      for (let attempt = 1; attempt <= SPACES_API_TRANSIENT_MAX_ATTEMPTS; attempt++) {
        const r = await fetchSpacesQuoteJsonOnce(SPACES_API_BASE_URL, spaceLower, subspaceKey);
        if (r.ok) {
          spacesData = r.data;
          break;
        }
        if (!r.retryable) {
          toast.error(`Could not load space quote (${r.status}). ${r.body.slice(0, 160)}`);
          setTakeOnchainStep('intro');
          return;
        }
        if (attempt < SPACES_API_TRANSIENT_MAX_ATTEMPTS) {
          const backoffMs = 1000 * (1 << (attempt - 1));
          console.log(
            `[Subspace] GET /spaces quote: retry in ${backoffMs}ms (${attempt}/${SPACES_API_TRANSIENT_MAX_ATTEMPTS})`
          );
          await delay(backoffMs);
        } else {
          Alert.alert(
            'Quote unavailable',
            `The Spaces server did not return a quote after ${SPACES_API_TRANSIENT_MAX_ATTEMPTS} attempts. Check your connection and try again.`,
            [{ text: 'OK' }]
          );
          setTakeOnchainStep('intro');
          return;
        }
      }
      if (!spacesData) {
        setTakeOnchainStep('intro');
        return;
      }

      const sptrPriceSats = await resolvePointerPriceSatsForTakeOnchain(
        SPACES_API_BASE_URL,
        spaceLower,
        spacesData
      );
      if (sptrPriceSats == null || sptrPriceSats <= 0) {
        toast.error(
          'Pointer (SPTR) price is not configured for this space. Ask the space operator or try again later.'
        );
        setTakeOnchainStep('intro');
        return;
      }

      const blockFeeSats = await resolvePointerBlockFeeSats(
        spacesData,
        SPACES_API_BASE_URL,
        spaceLower,
        subspaceKey
      );
      if (blockFeeSats <= 0) {
        toast.error('Could not resolve platform block fee for pointer purchase.');
        setTakeOnchainStep('intro');
        return;
      }

      let created:
        | { ok: true; data: Record<string, unknown> }
        | { ok: false; status: number; body: string }
        | null = null;
      for (let attempt = 1; attempt <= SPACES_API_TRANSIENT_MAX_ATTEMPTS; attempt++) {
        created = await postStandalonePointerPurchase(
          SPACES_API_BASE_URL,
          spaceLower,
          subspaceKey,
          handleForPurchase,
          sptrPriceSats,
          blockFeeSats
        );
        if (created.ok) break;
        const retryable = created.status >= 500 || created.status === 408 || created.status === 429;
        if (!retryable) {
          toast.error(`Pointer purchase failed (${created.status}): ${created.body.slice(0, 220)}`);
          setTakeOnchainStep('intro');
          return;
        }
        if (attempt < SPACES_API_TRANSIENT_MAX_ATTEMPTS) {
          const backoffMs = 1000 * (1 << (attempt - 1));
          console.log(
            `[Subspace] POST pointer purchase: retry in ${backoffMs}ms (${attempt}/${SPACES_API_TRANSIENT_MAX_ATTEMPTS})`
          );
          await delay(backoffMs);
        } else {
          toast.error('Pointer purchase failed after retries.');
          setTakeOnchainStep('intro');
          return;
        }
      }
      if (!created?.ok) {
        setTakeOnchainStep('intro');
        return;
      }

      const purchase = created.data;
      const taprootAddress =
        typeof purchase.taproot_address === 'string' ? purchase.taproot_address.trim() : '';
      const postTotalPriceSats = parseNumSats(purchase.total_price);
      if (!taprootAddress || !Number.isFinite(postTotalPriceSats) || postTotalPriceSats <= 0) {
        toast.error('Invalid pointer purchase response from server.');
        setTakeOnchainStep('intro');
        return;
      }

      const jobIdResolved = jobIdFromPurchaseRecord(purchase);
      if (jobIdResolved != null) {
        try {
          const stored = await AsyncStorage.getItem('mySpaces');
          const handleStr = handleForPurchase;
          if (stored) {
            const loaded = JSON.parse(stored) as MySpaceRow[];
            let found = false;
            const updated = loaded.map((s) => {
              if (s.subspace === subspaceKey && s.spaceName === spaceLower) {
                found = true;
                return {
                  ...s,
                  jobId: jobIdResolved,
                  handle: s.handle ?? handleStr,
                  unifiedStatusPurchaseType: 'pointer' as const,
                  status: 'pending_payment',
                };
              }
              return s;
            });
            if (!found) {
              updated.push({
                subspace: subspaceKey,
                spaceName: spaceLower,
                handle: handleStr,
                status: 'pending_payment',
                jobId: jobIdResolved,
                unifiedStatusPurchaseType: 'pointer',
              });
            }
            await AsyncStorage.setItem('mySpaces', JSON.stringify(updated));
          } else {
            await AsyncStorage.setItem(
              'mySpaces',
              JSON.stringify([
                {
                  subspace: subspaceKey,
                  spaceName: spaceLower,
                  handle: handleStr,
                  status: 'pending_payment',
                  jobId: jobIdResolved,
                  unifiedStatusPurchaseType: 'pointer',
                },
              ])
            );
          }
        } catch (e) {
          console.warn('[Subspace] could not persist pointer job to mySpaces', e);
        }
        setSpaceData((prev) => {
          if (prev && prev.subspace === subspaceKey && prev.spaceName === spaceLower) {
            return {
              ...prev,
              jobId: jobIdResolved,
              unifiedStatusPurchaseType: 'pointer',
              status: 'pending_payment',
            };
          }
          if (!prev) {
            return {
              subspace: subspaceKey,
              spaceName: spaceLower,
              jobId: jobIdResolved,
              unifiedStatusPurchaseType: 'pointer',
              status: 'pending_payment',
              scriptPubKeyHex: scriptPubKeyHexParam,
            };
          }
          return prev;
        });
      }

      let feerate = await resolvePointerPaymentFeerateSatPerVb(
        SPACES_API_BASE_URL,
        spaceLower,
        subspaceKey,
        spacesData
      );
      if (feerate == null) {
        feerate = await fetchFeerateFromPlatformEstimateFee(SPACES_API_BASE_URL);
      }
      const walletFeeSats = feerate != null ? conservativePointerPaymentFeeSats(feerate) : 800;

      const quote: SptrPriceQuote = {
        sptrPriceSats,
        estimatedFeeSats: walletFeeSats,
        totalSats: postTotalPriceSats + walletFeeSats,
        nextReceiveAddress: taprootAddress,
        blockFeeSats,
        postTotalPriceSats,
        pointerPurchase: purchase,
      };

      if (!takeOnchainDialogVisibleRef.current) return;
      setSptrQuote(quote);
      setTakeOnchainStep('quote');
      console.log('[Subspace] Take on-chain quote (POST pointer purchase)', quote);
    } catch (e) {
      console.error('[Subspace] Take on-chain quote:', e);
      toast.error(e instanceof Error ? e.message : 'Could not load quote');
      if (takeOnchainDialogVisibleRef.current) {
        setTakeOnchainStep('intro');
      }
    }
  };

  const handleTakeOnchainPurchase = async () => {
    if (!sptrQuote) return;
    if (!sptrQuote.pointerPurchase || sptrQuote.postTotalPriceSats <= 0) {
      toast.error('Quote is missing — tap Proceed again to refresh.');
      return;
    }
    if (sptrQuote.blockFeeSats <= 0) {
      toast.error('Missing platform block fee — reopen Take On-chain to refresh.');
      return;
    }
    setTakeOnchainStep('sending');
    const subspaceKey = subspace.trim();
    const spaceLower = spaceName.toLowerCase();
    const handleForPurchase = `${subspaceKey}@${spaceLower}`;
    const paymentMemo = `${subspaceKey}@${spaceName}:sptr`;

    try {
      const purchase = sptrQuote.pointerPurchase;
      const taprootAddress = sptrQuote.nextReceiveAddress;
      const totalPriceSats = sptrQuote.postTotalPriceSats;
      console.log(
        '[Subspace] Take on-chain payment (broadcast only):',
        JSON.stringify(
          {
            sptr_price_sats: sptrQuote.sptrPriceSats,
            post_total_price_sats: totalPriceSats,
            estimated_fee_sats: sptrQuote.estimatedFeeSats,
            approx_total_debit_sats: totalPriceSats + sptrQuote.estimatedFeeSats,
            taproot_address: taprootAddress,
            memo: paymentMemo,
            handle: handleForPurchase,
            purchase_id: purchaseIdFromRecord(purchase),
          },
          null,
          2
        )
      );

      const result = await WDKService.sendByNetworkWithMemo(
        NetworkType.SEGWIT,
        0,
        totalPriceSats,
        taprootAddress,
        AssetTicker.BTC,
        paymentMemo
      );
      console.log('[Subspace] Take on-chain send result:', result);
      const txid = transactionIdFromSendResult(result);
      if (txid) {
        const watch = await registerPointerPaymentWatchFromPostResponse(
          SPACES_API_BASE_URL,
          spaceLower,
          handleForPurchase,
          purchase,
          txid
        );
        if (!watch.ok) {
          if (watch.exhaustedRetries) {
            toast.error('Payment broadcast. Server could not register pointer watch.');
            Alert.alert(
              'Pointer payment watch failed',
              `Your transaction was broadcast (${txid.slice(0, 16)}…), but the Spaces server did not confirm watching it after ${SPACES_API_TRANSIENT_MAX_ATTEMPTS} attempts. Check your connection or try registering the transaction with the operator.`,
              [{ text: 'OK' }]
            );
          } else {
            toast.error(
              'Payment broadcast. Server rejected pointer watch (check handle / purchase state).'
            );
          }
        } else {
          toast.success('Payment broadcast');
          const jid = jobIdFromPurchaseRecord(purchase) ?? spaceData?.jobId;
          if (jid != null) {
            requestPurchaseStatusPoll({
              jobId: jid,
              spaceName: spaceLower,
              subspace: subspaceKey,
              unifiedStatusPurchaseType: 'pointer',
            });
          }
        }
      } else {
        console.warn(
          '[Subspace] Take on-chain: could not parse txid; skipping payment watch registration'
        );
        toast.success('Payment broadcast');
      }
      setShowTakeOnchainDialog(false);
    } catch (e) {
      console.error('[Subspace] Take on-chain send:', e);
      if (isInsufficientBalanceSendError(e)) {
        toast.error(
          'Not enough Bitcoin in this wallet for the payment plus network fee. Add funds and try again.'
        );
      } else {
        toast.error(e instanceof Error ? e.message : 'Payment failed');
      }
      setTakeOnchainStep('quote');
    }
  };

  const scriptPubkeyDisplay = spaceData?.scriptPubKeyHex?.trim() ?? '';
  const publicKeyFromScript =
    scriptPubkeyDisplay.length > 0
      ? (taprootXOnlyPubkeyHexFromScriptPubkeyHex(scriptPubkeyDisplay)?.toLowerCase() ?? '')
      : '';
  const keyMaterialPending = taprootKeyMaterialLoading && !taprootKeyMaterial;
  const displayedKeyValue = useMemo(() => {
    if (keyMaterialPending) {
      return 'Deriving…';
    }
    if (keyDisplayMode === 'public') {
      return (
        taprootKeyMaterial?.internalPubKeyHex?.toLowerCase() ||
        publicKeyFromScript ||
        '—'
      );
    }
    if (keyDisplayMode === 'private') {
      return taprootKeyMaterial?.privateKeyHex?.toLowerCase() ?? '—';
    }
    return taprootKeyMaterial?.tweakedPrivateKeyHex?.toLowerCase() ?? '—';
  }, [keyDisplayMode, taprootKeyMaterial, publicKeyFromScript, keyMaterialPending]);

  const nostrPubKeyHex = useMemo(() => {
    if (publicKeyFromScript) return publicKeyFromScript;
    return (
      xOnlyPubKeyHexFromPrivKeyHex(taprootKeyMaterial?.tweakedPrivateKeyHex)?.toLowerCase() ?? ''
    );
  }, [publicKeyFromScript, taprootKeyMaterial?.tweakedPrivateKeyHex]);
  const displayedNostrValue = useMemo(() => {
    if (keyMaterialPending) {
      return 'Deriving…';
    }
    if (nostrDisplayMode === 'npub') {
      return encodeNpubFromPubKeyHex(nostrPubKeyHex) ?? '—';
    }
    return encodeNsecFromPrivKeyHex(taprootKeyMaterial?.tweakedPrivateKeyHex) ?? '—';
  }, [
    nostrDisplayMode,
    nostrPubKeyHex,
    taprootKeyMaterial?.tweakedPrivateKeyHex,
    keyMaterialPending,
  ]);

  const handleCycleKeyDisplay = () => {
    setKeyDisplayMode((mode) => nextKeyDisplayMode(mode));
  };

  const handleCycleNostrDisplay = () => {
    setNostrDisplayMode((mode) => nextNostrDisplayMode(mode));
  };

  const containerStyle = useMemo(
    () => [styles.container, { paddingTop: insets.top }],
    [insets.top]
  );

  const scrollContentStyle = useMemo(
    () => [styles.scrollContent, { paddingBottom: insets.bottom + 32 }],
    [insets.bottom]
  );

  const subspaceMainView = useMemo(
    () => (
    <View style={containerStyle}>
      <Header
        title={displayName}
        subtitle={
          taprootAddressLoading
            ? undefined
            : taprootDerivationPath ?? undefined
        }
      />

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={scrollContentStyle}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Status Display */}
        <View style={styles.topSection}>
          <View style={styles.subspaceNameContainer}>
            {chainResolutionLoading && !spaceData?.chainPresence ? (
              <View style={styles.statusRow}>
                <ActivityIndicator color={colors.primary} />
                <Text style={[styles.subspaceNameText, styles.statusLoadingText]}>
                  Status: Checking chain…
                </Text>
              </View>
            ) : (
              <Text style={styles.subspaceNameText}>Status: {getStatusText()}</Text>
            )}
          </View>

          {scriptPubkeyDisplay ? (
            <View style={styles.detailsCollapsible}>
              <TouchableOpacity
                style={styles.detailsCollapsibleHeader}
                onPress={() => setDetailsExpanded(!detailsExpanded)}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityState={{ expanded: detailsExpanded }}
                accessibilityLabel="Details"
              >
                <View style={styles.detailsCollapsibleHeaderLeft}>
                  {detailsExpanded ? (
                    <ChevronDown size={20} color={colors.textSecondary} />
                  ) : (
                    <ChevronRight size={20} color={colors.textSecondary} />
                  )}
                  <Text style={styles.detailsCollapsibleHeaderText}>Details</Text>
                </View>
              </TouchableOpacity>
              {detailsExpanded ? (
                <View style={styles.cryptoSection}>
                  <TouchableOpacity
                    style={styles.cryptoLabelButton}
                    onPress={handleCycleKeyDisplay}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={`${KEY_DISPLAY_LABELS[keyDisplayMode]}, tap to change key type`}
                  >
                    <Text style={styles.cryptoLabelButtonText}>
                      {KEY_DISPLAY_LABELS[keyDisplayMode]}
                    </Text>
                  </TouchableOpacity>
                  <View style={styles.cryptoValueBox}>
                    <Text style={styles.cryptoValueText} selectable>
                      {displayedKeyValue}
                    </Text>
                  </View>
                  <Text style={styles.cryptoLabel}>Script Pubkey</Text>
                  <View style={styles.cryptoValueBox}>
                    <Text style={styles.cryptoValueText} selectable>
                      {scriptPubkeyDisplay.toLowerCase()}
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={styles.cryptoLabelButton}
                    onPress={handleCycleNostrDisplay}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={`${NOSTR_DISPLAY_LABELS[nostrDisplayMode]}, tap to change Nostr key type`}
                  >
                    <Text style={styles.cryptoLabelButtonText}>
                      {NOSTR_DISPLAY_LABELS[nostrDisplayMode]}
                    </Text>
                  </TouchableOpacity>
                  <View style={styles.cryptoValueBox}>
                    <Text style={styles.cryptoValueText} selectable>
                      {displayedNostrValue}
                    </Text>
                  </View>
                  <Text style={styles.cryptoLabel}>Taproot Address</Text>
                  <View style={styles.cryptoValueBox}>
                    {taprootAddressLoading ? (
                      <ActivityIndicator color={colors.text} style={styles.cryptoAddressSpinner} />
                    ) : (
                      <Text style={styles.cryptoValueText} selectable>
                        {taprootReceiveAddress ?? '—'}
                      </Text>
                    )}
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {showTakeOnchainButton ? (
            <TouchableOpacity
              style={[styles.takeOnchainButton, takeOnchainBusy && styles.takeOnchainButtonDisabled]}
              onPress={() => setShowTakeOnchainDialog(true)}
              activeOpacity={0.7}
              disabled={takeOnchainBusy}
              accessibilityLabel="Take subspace on-chain"
              accessibilityState={{ busy: takeOnchainBusy }}
            >
              {takeOnchainBusy ? (
                <ActivityIndicator color={colors.primary} />
              ) : (
                <Text style={styles.takeOnchainButtonText}>Take On-chain</Text>
              )}
            </TouchableOpacity>
          ) : null}

          {/* Edit Attributes: Committed or On-chain. Edit Fallback: On-chain only. */}
          <View style={styles.hexToolButtonRow}>
            <TouchableOpacity
              style={[
                styles.hexToolButton,
                styles.hexToolButtonHalf,
                (!isEditAttributesEnabled || editAttributesLoading) && styles.hexToolButtonDisabled,
              ]}
              onPress={() => void handleEditAttributes()}
              activeOpacity={0.7}
              disabled={!isEditAttributesEnabled || editAttributesLoading}
              accessibilityState={{
                disabled: !isEditAttributesEnabled || editAttributesLoading,
              }}
              accessibilityLabel="Edit attributes and publish to certrelay"
            >
              {editAttributesLoading ? (
                <ActivityIndicator color={colors.black} />
              ) : (
                <Text style={styles.hexToolButtonText}>Edit Attributes</Text>
              )}
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.hexToolButton,
                styles.hexToolButtonHalf,
                !isEditFallbackEnabled && styles.hexToolButtonDisabled,
              ]}
              onPress={() => {
                router.push({
                  pathname: '/hex-tool',
                  params: {
                    ...hexToolBaseParams,
                    hexToolMode: 'fallback',
                    ...(spaceData?.listnumsLastDataHex
                      ? { listnumsLastDataHex: spaceData.listnumsLastDataHex }
                      : {}),
                    ...(spaceData?.newDataHex ? { newDataHex: spaceData.newDataHex } : {}),
                  },
                });
              }}
              activeOpacity={0.7}
              disabled={!isEditFallbackEnabled}
              accessibilityState={{ disabled: !isEditFallbackEnabled }}
              accessibilityLabel="Edit on-chain fallback data"
            >
              <Text style={styles.hexToolButtonText}>Edit Fallback</Text>
            </TouchableOpacity>
          </View>

          {sendSpaceTransferUri &&
          (spaceData?.status === 'sending' || spaceData?.status === 'sent') ? (
            <TouchableOpacity
              style={styles.updateOnchainButton}
              onPress={() => setSendSpaceModalStep('handoff')}
              activeOpacity={0.7}
            >
              <Text style={styles.updateOnchainButtonText}>Show transfer handoff</Text>
            </TouchableOpacity>
          ) : null}

          {hasPendingOnchainUpdate && !transferReadOnly ? (
            <TouchableOpacity
              style={styles.updateOnchainButton}
              onPress={() => setShowUpdateOnchainModal(true)}
              activeOpacity={0.7}
              accessibilityLabel="Update on-chain data"
            >
              <Text style={styles.updateOnchainButtonText}>Update On-chain Data</Text>
            </TouchableOpacity>
          ) : null}

          <TouchableOpacity
            style={[
              styles.updateOnchainButton,
              receiveCertificateLoading ? styles.hexToolButtonDisabled : null,
            ]}
            onPress={handleReceiveCertificate}
            activeOpacity={0.7}
            disabled={receiveCertificateLoading}
            accessibilityLabel="Receive certificate"
            accessibilityState={{ disabled: receiveCertificateLoading }}
          >
            {receiveCertificateLoading ? (
              <ActivityIndicator color={colors.primary} />
            ) : (
              <Text style={styles.updateOnchainButtonText}>
                {hasStoredCertificate ? 'Receive Latest Certificate' : 'Receive Certificate'}
              </Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.updateOnchainButton,
              (!hasStoredCertificate || certificateValidateLoading || receiveCertificateLoading) &&
                styles.hexToolButtonDisabled,
            ]}
            onPress={() => void handleValidateCertificate()}
            activeOpacity={0.7}
            disabled={
              !hasStoredCertificate || certificateValidateLoading || receiveCertificateLoading
            }
            accessibilityLabel="Validate certificate"
            accessibilityState={{
              disabled:
                !hasStoredCertificate || certificateValidateLoading || receiveCertificateLoading,
            }}
          >
            {certificateValidateLoading ? (
              <ActivityIndicator color={colors.primary} />
            ) : (
              <Text style={styles.updateOnchainButtonText}>Validate Certificate</Text>
            )}
          </TouchableOpacity>

          <SendSpaceOpenButton
            visible={showSendSpaceButton}
            style={styles.updateOnchainButton}
            textStyle={styles.updateOnchainButtonText}
          />

          <VerifiedZonesResults
            zones={certificateVerifiedZones}
            verifyError={certificateVerifyError}
            verifyInfo={certificateVerifyInfo}
            requestedHandleFound={certificateRequestedHandleFound}
            isLoading={certificateValidateLoading}
            loadingText="Validating certificate…"
          />
        </View>

        {/* Delete Space Button */}
        <TouchableOpacity
          style={styles.deleteButton}
          onPress={handleDeletePress}
          activeOpacity={0.7}
        >
          <Text style={styles.deleteButtonText}>Delete Space</Text>
        </TouchableOpacity>
      </ScrollView>

      {/* Delete Confirmation Dialog */}
      {showDeleteConfirmation ? (
      <Modal
        visible
        transparent={true}
        animationType="fade"
        onRequestClose={handleCancelDelete}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Confirm Delete</Text>
            <Text style={styles.deleteDialogText}>
              Are you sure, you want to delete {displayName}?
            </Text>
            <View style={styles.modalButtonRow}>
              <TouchableOpacity
                style={styles.modalCancelButton}
                onPress={handleCancelDelete}
                activeOpacity={0.7}
              >
                <Text style={styles.modalCancelButtonText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.modalDeleteButton}
                onPress={handleConfirmDelete}
                activeOpacity={0.7}
              >
                <Text style={styles.modalDeleteButtonText}>Delete</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      ) : null}

      {showTakeOnchainDialog ? (
      <Modal
        visible
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (takeOnchainStep === 'loading' || takeOnchainStep === 'sending') return;
          setShowTakeOnchainDialog(false);
        }}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, styles.takeOnchainModalContent]}>
            <Text style={styles.modalTitle}>Take On-chain</Text>
            {takeOnchainStep === 'intro' || takeOnchainStep === 'loading' ? (
              <>
                <Text style={styles.takeOnchainDialogText}>
                  Taking {displayName} on-chain will disconnect your subname from the top-level name
                  operator. Future actions relating to {displayName} will be under your sovereign
                  control.
                </Text>
                <View style={styles.modalButtonRow}>
                  <TouchableOpacity
                    style={styles.modalCancelButton}
                    onPress={() => setShowTakeOnchainDialog(false)}
                    activeOpacity={0.7}
                    disabled={takeOnchainStep === 'loading'}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalPurchaseButton,
                      takeOnchainStep === 'loading' && styles.modalPurchaseButtonDisabled,
                    ]}
                    onPress={handleTakeOnchainProceed}
                    activeOpacity={0.7}
                    disabled={takeOnchainStep === 'loading'}
                    accessibilityLabel="Proceed with take on-chain"
                  >
                    {takeOnchainStep === 'loading' ? (
                      <View style={styles.modalPurchaseButtonContent}>
                        <ActivityIndicator color={colors.black} size="small" />
                        <Text style={styles.modalPurchaseButtonText}>Loading…</Text>
                      </View>
                    ) : (
                      <Text style={styles.modalPurchaseButtonText}>Proceed</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </>
            ) : takeOnchainStep === 'quote' || takeOnchainStep === 'sending' ? (
              <>
                <ScrollView
                  style={styles.takeOnchainQuoteScroll}
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator={false}
                >
                  {/* <Text style={styles.takeOnchainBreakdownLabel}>Spaces On-chain SPTR price</Text>
                  <Text style={styles.takeOnchainBreakdownValue}>
                    {sptrQuote ? `${sptrQuote.sptrPriceSats.toLocaleString()} sats` : '—'}
                  </Text> */}
                  <Text style={styles.takeOnchainBreakdownLabel}>
                    Payment to address (server total)
                  </Text>
                  <Text style={styles.takeOnchainBreakdownValue}>
                    {sptrQuote ? `${sptrQuote.postTotalPriceSats.toLocaleString()} sats` : '—'}
                  </Text>
                  <Text style={styles.takeOnchainBreakdownLabel}>Est. tx fee</Text>
                  <Text style={styles.takeOnchainBreakdownValue}>
                    {sptrQuote ? `${sptrQuote.estimatedFeeSats.toLocaleString()} sats` : '—'}
                  </Text>
                  <Text style={styles.takeOnchainBreakdownLabel}>
                    Approx. total debit (payment + tx fee)
                  </Text>
                  <Text style={styles.takeOnchainTotalValue}>
                    {sptrQuote ? `${sptrQuote.totalSats.toLocaleString()} sats` : '—'}
                  </Text>
                  <Text style={styles.takeOnchainHintFooter}>
                    Send the payment total to the address below.
                  </Text>
                  <Text style={styles.takeOnchainBreakdownLabel}>Pay to</Text>
                  <Text style={styles.takeOnchainAddress} selectable>
                    {sptrQuote?.nextReceiveAddress ?? ''}
                  </Text>
                </ScrollView>
                <View style={styles.modalButtonRow}>
                  <TouchableOpacity
                    style={styles.modalCancelButton}
                    onPress={() => setShowTakeOnchainDialog(false)}
                    activeOpacity={0.7}
                    disabled={takeOnchainStep === 'sending'}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalPurchaseButton,
                      takeOnchainStep === 'sending' && styles.modalPurchaseButtonDisabled,
                    ]}
                    onPress={handleTakeOnchainPurchase}
                    activeOpacity={0.7}
                    disabled={takeOnchainStep === 'sending' || !sptrQuote}
                  >
                    {takeOnchainStep === 'sending' ? (
                      <View style={styles.modalPurchaseButtonContent}>
                        <ActivityIndicator color={colors.black} size="small" />
                        <Text style={styles.modalPurchaseButtonText}>Sending…</Text>
                      </View>
                    ) : (
                      <Text style={styles.modalPurchaseButtonText}>Purchase</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
      ) : null}

      {showUpdateOnchainModal ? (
      <Modal
        visible
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (updateOnchainStep === 'quoting' || updateOnchainStep === 'broadcasting') return;
          setShowUpdateOnchainModal(false);
        }}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <Text style={styles.modalTitle}>Update On-chain Data</Text>
            {updateOnchainStep === 'intro' || updateOnchainStep === 'quoting' ? (
              <>
                <Text style={styles.updateOnchainHint}>
                  Build your wire payload in Hex Tool, then get a fee estimate before broadcasting.
                </Text>
                <Text style={styles.updateOnchainEstimateLabel}>Estimated transaction cost</Text>
                <Text style={styles.updateOnchainEstimateValue}>
                  {updateOnchainStep === 'quoting' ? '…' : 'Tap Purchase to calculate'}
                </Text>
                <View style={styles.modalButtonRow}>
                  <TouchableOpacity
                    style={styles.modalCancelButton}
                    onPress={() => setShowUpdateOnchainModal(false)}
                    activeOpacity={0.7}
                    disabled={updateOnchainStep === 'quoting'}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalPurchaseButton,
                      updateOnchainStep === 'quoting' && styles.modalPurchaseButtonDisabled,
                    ]}
                    onPress={handleQuoteOnchainUpdate}
                    activeOpacity={0.7}
                    disabled={updateOnchainStep === 'quoting'}
                  >
                    {updateOnchainStep === 'quoting' ? (
                      <ActivityIndicator color={colors.black} />
                    ) : (
                      <Text style={styles.modalPurchaseButtonText}>Purchase</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </>
            ) : (
              <>
                <Text style={styles.updateOnchainEstimateLabel}>Estimated network fee</Text>
                <Text style={styles.updateOnchainEstimateValue}>
                  {quotedFeeSats != null
                    ? `${quotedFeeSats.toLocaleString()} sats`
                    : 'Unknown (see Metro logs)'}
                </Text>
                {quotedUsdLabel ? (
                  <Text style={styles.updateOnchainUsdValue}>≈ {quotedUsdLabel}</Text>
                ) : (
                  <Text style={styles.updateOnchainHint}>
                    USD estimate unavailable until pricing loads.
                  </Text>
                )}
                <Text style={styles.updateOnchainHint}>
                  Network fee only; 1077 sats move in the transaction as designed by the protocol.
                </Text>
                <View style={styles.modalButtonRow}>
                  <TouchableOpacity
                    style={styles.modalCancelButton}
                    onPress={() => {
                      setUpdateOnchainStep('intro');
                      setQuotedFeeSats(null);
                      setQuotedUsdLabel(null);
                      setBroadcastParams(null);
                    }}
                    activeOpacity={0.7}
                    disabled={updateOnchainStep === 'broadcasting'}
                  >
                    <Text style={styles.modalCancelButtonText}>Cancel</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[
                      styles.modalPurchaseButton,
                      updateOnchainStep === 'broadcasting' && styles.modalPurchaseButtonDisabled,
                    ]}
                    onPress={handleConfirmOnchainBroadcast}
                    activeOpacity={0.7}
                    disabled={updateOnchainStep === 'broadcasting'}
                  >
                    {updateOnchainStep === 'broadcasting' ? (
                      <ActivityIndicator color={colors.black} />
                    ) : (
                      <Text style={styles.modalPurchaseButtonText}>Confirm Purchase</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>
      ) : null}

      {sendSpaceModalStep !== 'hidden' ? (
        <Modal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => {
            if (sendSpaceModalStep === 'quoting' || sendSpaceModalStep === 'broadcasting') return;
            setSendSpaceModalStep('hidden');
          }}
        >
          <View style={styles.modalOverlay}>
            <View style={styles.modalContent}>
              <Text style={styles.modalTitle}>Send Space</Text>
              {sendSpaceModalStep === 'quoting' ? (
                <View style={styles.modalPurchaseButtonContent}>
                  <ActivityIndicator color={colors.primary} />
                  <Text style={styles.updateOnchainHint}>Quoting transfer transaction…</Text>
                </View>
              ) : null}
              {sendSpaceModalStep === 'review' || sendSpaceModalStep === 'broadcasting' ? (
                <>
                  <Text style={styles.updateOnchainHint}>Recipient: {sendSpaceRecipient}</Text>
                  <Text style={styles.updateOnchainEstimateLabel}>Network fee (estimate)</Text>
                  <Text style={styles.updateOnchainEstimateValue}>
                    {sendSpaceQuotedFeeSats != null
                      ? `${sendSpaceQuotedFeeSats.toLocaleString()} sats`
                      : '—'}
                  </Text>
                  <Text style={styles.updateOnchainEstimateLabel}>Raw transaction</Text>
                  <TextInput
                    style={styles.sendSpaceHexInput}
                    value={sendSpaceQuotedHex}
                    multiline
                    editable={false}
                    selectTextOnFocus
                  />
                  <TouchableOpacity
                    style={styles.sendSpaceCopyHexButton}
                    onPress={() => {
                      void Clipboard.setStringAsync(sendSpaceQuotedHex).then(() =>
                        toast.success('Raw transaction copied')
                      );
                    }}
                    disabled={!sendSpaceQuotedHex}
                    accessibilityRole="button"
                    accessibilityLabel="Copy raw transaction hex"
                  >
                    <Text style={styles.sendSpaceCopyHexButtonText}>Copy raw transaction</Text>
                  </TouchableOpacity>
                  <View style={styles.modalButtonRow}>
                    <TouchableOpacity
                      style={styles.modalCancelButton}
                      onPress={() => setSendSpaceModalStep('hidden')}
                      disabled={sendSpaceModalStep === 'broadcasting'}
                    >
                      <Text style={styles.modalCancelButtonText}>Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        styles.modalPurchaseButton,
                        sendSpaceModalStep === 'broadcasting' && styles.modalPurchaseButtonDisabled,
                      ]}
                      onPress={() => void handleSendSpaceBroadcast()}
                      disabled={sendSpaceModalStep === 'broadcasting'}
                    >
                      {sendSpaceModalStep === 'broadcasting' ? (
                        <ActivityIndicator color={colors.black} />
                      ) : (
                        <Text style={styles.modalPurchaseButtonText}>Broadcast</Text>
                      )}
                    </TouchableOpacity>
                  </View>
                </>
              ) : null}
              {sendSpaceModalStep === 'handoff' ? (
                <ScrollView
                  keyboardShouldPersistTaps="handled"
                  bounces={false}
                  showsVerticalScrollIndicator={false}
                >
                  <Text style={styles.updateOnchainHint}>
                    {spaceData?.status === 'sent'
                      ? 'Confirmed on-chain. The receiver can import (or re-import) this transfer now.'
                      : 'Share this QR or link so the receiver can import the transfer. Their wallet watches for confirmation.'}
                  </Text>
                  {sendSpaceTransferUri ? (
                    <View style={styles.sendSpaceQrWrap}>
                      <QRCode value={sendSpaceTransferUri} size={200} />
                    </View>
                  ) : null}
                  {(() => {
                    const handoff = spaceData ? transferHandoffFromRow(spaceData) : null;
                    if (!handoff) return null;
                    const details: [string, string][] = [
                      ['Status', spaceData?.status === 'sent' ? 'Sent (confirmed)' : 'Sending'],
                      ['Transaction', handoff.txid],
                      ['Recipient', handoff.to],
                      ['Record SEQ', handoff.seq != null ? String(handoff.seq) : '—'],
                      [
                        'Network fee',
                        handoff.feeSats != null ? `${handoff.feeSats.toLocaleString()} sats` : '—',
                      ],
                      ['Broadcast', formatHandoffTime(handoff.broadcastAt)],
                      ['Confirmed', formatHandoffTime(handoff.confirmedAt)],
                    ];
                    return (
                      <View style={styles.sendSpaceHandoffDetails}>
                        {details.map(([label, value]) => (
                          <View key={label} style={styles.sendSpaceHandoffDetailRow}>
                            <Text style={styles.updateOnchainEstimateLabel}>{label}</Text>
                            <Text style={styles.sendSpaceHandoffDetailValue} selectable>
                              {value}
                            </Text>
                          </View>
                        ))}
                      </View>
                    );
                  })()}
                  <TouchableOpacity
                    style={styles.updateOnchainButton}
                    onPress={() => void Clipboard.setStringAsync(sendSpaceTransferUri)}
                  >
                    <Text style={styles.updateOnchainButtonText}>Copy handoff text</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.sendSpaceHandoffDismissButton}
                    onPress={() => setSendSpaceModalStep('hidden')}
                    accessibilityRole="button"
                    accessibilityLabel="Dismiss transfer handoff"
                  >
                    <Text style={styles.modalCancelButtonText}>Close</Text>
                  </TouchableOpacity>
                </ScrollView>
              ) : null}
            </View>
          </View>
        </Modal>
      ) : null}

    </View>
    ),
    [
      containerStyle,
      scrollContentStyle,
      displayName,
      taprootAddressLoading,
      taprootDerivationPath,
      chainResolutionLoading,
      spaceData,
      handleStatusLabel,
      scriptPubkeyDisplay,
      detailsExpanded,
      keyDisplayMode,
      nostrDisplayMode,
      displayedKeyValue,
      displayedNostrValue,
      taprootReceiveAddress,
      showSendSpaceButton,
      certificateValidateLoading,
      receiveCertificateLoading,
      hasStoredCertificate,
      certificateVerifiedZones,
      certificateVerifyError,
      certificateVerifyInfo,
      certificateRequestedHandleFound,
      showDeleteConfirmation,
      showTakeOnchainDialog,
      takeOnchainStep,
      sptrQuote,
      takeOnchainBusy,
      showTakeOnchainButton,
      showUpdateOnchainModal,
      updateOnchainStep,
      quotedFeeSats,
      quotedUsdLabel,
      broadcastParams,
      isEditAttributesEnabled,
      isEditFallbackEnabled,
      editAttributesLoading,
      hasPendingOnchainUpdate,
      handleDeletePress,
      handleCancelDelete,
      handleConfirmDelete,
      handleTakeOnchainProceed,
      handleTakeOnchainPurchase,
      handleValidateCertificate,
      handleReceiveCertificate,
      handleCycleKeyDisplay,
      handleCycleNostrDisplay,
      handleEditAttributes,
      handleQuoteOnchainUpdate,
      handleConfirmOnchainBroadcast,
      handleForHexTool,
      sendSpaceModalStep,
      sendSpaceRecipient,
      sendSpaceQuotedHex,
      sendSpaceQuotedFeeSats,
      sendSpaceTransferUri,
      handleSendSpaceBroadcast,
      transferReadOnly,
    ]
  );

  useEffect(() => {
    if (!spaceData || sendSpaceTransferUri) return;
    if (spaceData.status !== 'sending' && spaceData.status !== 'sent') return;
    const handoff = transferHandoffFromRow(spaceData);
    if (!handoff) return;
    try {
      setSendSpaceTransferUri(
        encodeSpaceTransferHandoff(spaceData.subspace, spaceData.spaceName, handoff)
      );
    } catch {
      /* ignore */
    }
  }, [spaceData, sendSpaceTransferUri]);

  return (
    <SendSpaceModalProvider
      onScan={handleSendSpaceScan}
      onRecipient={handleSendSpaceRecipient}
      scannedSpaceAddress={scannedSpaceAddress}
      onScannedSpaceAddressConsumed={clearScannedSpaceAddressParam}
    >
      {subspaceMainView}
    </SendSpaceModalProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.background,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 24,
  },
  topSection: {
    gap: 12,
  },
  detailsCollapsible: {
    marginTop: 4,
  },
  detailsCollapsibleHeader: {
    paddingVertical: 8,
    marginBottom: 4,
  },
  detailsCollapsibleHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  detailsCollapsibleHeaderText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  cryptoSection: {
    gap: 6,
    marginTop: 4,
    marginBottom: 4,
  },
  cryptoLabel: {
    fontSize: 15,
    fontWeight: '500',
    color: colors.text,
    marginBottom: 2,
  },
  cryptoLabelButton: {
    alignSelf: 'flex-start',
    marginBottom: 2,
  },
  cryptoLabelButtonText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.text,
  },
  cryptoValueBox: {
    backgroundColor: colors.cardDark,
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 14,
    marginBottom: 14,
    minHeight: 44,
    justifyContent: 'center',
  },
  cryptoValueText: {
    color: colors.text,
    fontSize: 13,
    lineHeight: 20,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  cryptoAddressSpinner: {
    paddingVertical: 4,
    alignSelf: 'flex-start',
  },
  subspaceNameContainer: {
    backgroundColor: colors.card,
    borderRadius: 12,
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subspaceNameText: {
    fontSize: 20,
    fontWeight: '600',
    color: colors.text,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  statusLoadingText: {
    fontSize: 18,
  },
  takeOnchainButton: {
    backgroundColor: colors.card,
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.primary,
  },
  takeOnchainButtonDisabled: {
    opacity: 0.7,
  },
  takeOnchainButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.primary,
  },
  takeOnchainDialogText: {
    fontSize: 16,
    color: colors.text,
    marginBottom: 24,
    textAlign: 'center',
    lineHeight: 22,
  },
  takeOnchainModalContent: {
    maxHeight: '88%',
  },
  takeOnchainQuoteScroll: {
    maxHeight: 280,
    marginBottom: 16,
  },
  takeOnchainBreakdownLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textSecondary,
    marginTop: 8,
    marginBottom: 4,
  },
  takeOnchainBreakdownValue: {
    fontSize: 16,
    color: colors.text,
    marginBottom: 4,
  },
  takeOnchainTotalValue: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 8,
  },
  takeOnchainAddress: {
    fontSize: 12,
    color: colors.textSecondary,
    marginBottom: 8,
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  takeOnchainHintFooter: {
    fontSize: 12,
    color: colors.textSecondary,
    lineHeight: 17,
    marginBottom: 12,
  },
  hexToolButtonRow: {
    flexDirection: 'row',
    gap: 10,
  },
  hexToolButton: {
    backgroundColor: colors.primary,
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hexToolButtonHalf: {
    flex: 1,
  },
  updateOnchainButton: {
    backgroundColor: colors.card,
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.primary,
  },
  updateOnchainButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.primary,
  },
  hexToolButtonDisabled: {
    opacity: 0.45,
  },
  hexToolButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.black,
  },
  deleteButton: {
    backgroundColor: colors.error || '#ef4444',
    borderRadius: 12,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 24,
    marginBottom: 40,
  },
  deleteButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.white || '#ffffff',
  },
  errorText: {
    fontSize: 16,
    color: colors.text,
    textAlign: 'center',
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalContent: {
    backgroundColor: colors.card,
    borderRadius: 16,
    padding: 20,
    width: '90%',
    maxHeight: '80%',
  },
  modalTitle: {
    fontSize: 20,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 16,
    textAlign: 'center',
  },
  deleteDialogText: {
    fontSize: 16,
    color: colors.text,
    marginBottom: 24,
    textAlign: 'center',
    lineHeight: 22,
  },
  updateOnchainEstimateLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textSecondary,
    marginBottom: 6,
    textAlign: 'center',
  },
  updateOnchainEstimateValue: {
    fontSize: 22,
    fontWeight: '700',
    color: colors.text,
    marginBottom: 8,
    textAlign: 'center',
  },
  updateOnchainUsdValue: {
    fontSize: 18,
    fontWeight: '600',
    color: colors.text,
    marginBottom: 12,
    textAlign: 'center',
  },
  updateOnchainHint: {
    fontSize: 14,
    color: colors.textSecondary,
    marginBottom: 24,
    textAlign: 'center',
    lineHeight: 20,
  },
  modalButtonRow: {
    flexDirection: 'row',
    gap: 12,
  },
  modalCancelButton: {
    flex: 1,
    backgroundColor: colors.card,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.borderDark,
  },
  modalCancelButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.text,
  },
  modalDeleteButton: {
    flex: 1,
    backgroundColor: colors.error || '#ef4444',
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalDeleteButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.white || '#ffffff',
  },
  modalPurchaseButton: {
    flex: 1,
    backgroundColor: colors.primary,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalPurchaseButtonContent: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  modalPurchaseButtonDisabled: {
    opacity: 0.7,
  },
  modalPurchaseButtonText: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.black,
  },
  sendSpaceHexInput: {
    maxHeight: 120,
    borderWidth: 1,
    borderColor: colors.borderDark,
    borderRadius: 8,
    padding: 10,
    color: colors.text,
    fontSize: 12,
    marginBottom: 12,
  },
  sendSpaceQrWrap: {
    alignItems: 'center',
    marginVertical: 16,
  },
  sendSpaceCopyHexButton: {
    alignSelf: 'flex-start',
    marginTop: 8,
    marginBottom: 12,
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderDark,
    backgroundColor: colors.card,
  },
  sendSpaceCopyHexButtonText: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  sendSpaceHandoffDetails: {
    marginTop: 4,
    marginBottom: 8,
  },
  sendSpaceHandoffDetailRow: {
    marginBottom: 6,
  },
  sendSpaceHandoffDetailValue: {
    color: colors.text,
    fontSize: 13,
    fontFamily: 'monospace',
  },
  sendSpaceHandoffDismissButton: {
    marginTop: 12,
    backgroundColor: colors.card,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: colors.borderDark,
  },
});
