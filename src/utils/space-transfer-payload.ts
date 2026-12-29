/** `spacestransfer:<sub>@<space>?txid=<64hex>&to=<spaceAddress>[&seq=<n>]` */

export type SpaceTransferPayload = {
  subspace: string;
  spaceName: string;
  txid: string;
  to: string;
  /** Sender's last published SIP-07 record SEQ; receiver must publish above it. */
  seq?: number;
};

const PREFIX = 'spacestransfer:';
const TXID_RE = /^[0-9a-fA-F]{64}$/;
const SEQ_RE = /^\d{1,15}$/;

export function encodeSpaceTransferPayload(p: SpaceTransferPayload): string {
  const sub = p.subspace.trim();
  const space = p.spaceName.trim().toLowerCase();
  const txid = p.txid.trim().toLowerCase();
  const to = p.to.trim();
  if (!sub || !space || !TXID_RE.test(txid) || !to) {
    throw new Error('Invalid space transfer payload fields');
  }
  const q = new URLSearchParams({ txid, to });
  if (p.seq != null && Number.isSafeInteger(p.seq) && p.seq >= 0) {
    q.set('seq', String(p.seq));
  }
  return `${PREFIX}${sub}@${space}?${q.toString()}`;
}

export function parseSpaceTransferPayload(raw: string): SpaceTransferPayload | null {
  const text = raw.trim();
  if (!text.toLowerCase().startsWith(PREFIX)) return null;
  const rest = text.slice(PREFIX.length);
  const qIdx = rest.indexOf('?');
  if (qIdx < 1) return null;
  const handlePart = rest.slice(0, qIdx);
  const at = handlePart.lastIndexOf('@');
  if (at < 1) return null;
  const subspace = handlePart.slice(0, at).trim();
  const spaceName = handlePart.slice(at + 1).trim().toLowerCase();
  if (!subspace || !spaceName) return null;

  const params = new URLSearchParams(rest.slice(qIdx + 1));
  const txid = (params.get('txid') ?? '').trim().toLowerCase();
  const to = (params.get('to') ?? '').trim();
  if (!TXID_RE.test(txid) || !to) return null;

  const seqRaw = (params.get('seq') ?? '').trim();
  const seq = SEQ_RE.test(seqRaw) ? Number(seqRaw) : undefined;

  return { subspace, spaceName, txid, to, ...(seq != null ? { seq } : {}) };
}

/**
 * Sender-side record of a broadcast transfer, kept on the My Spaces row after confirmation
 * so the handoff can be shown again (e.g. after a restart) for the receiver to import.
 */
export type SpaceTransferHandoffRecord = {
  txid: string;
  /** Recipient space address, as entered/scanned. */
  to: string;
  toSpk: string;
  seq?: number;
  feeSats?: number;
  /** Epoch ms. */
  broadcastAt: number;
  /** Epoch ms when the transfer was seen confirmed on-chain. */
  confirmedAt?: number;
};

type LegacyTransferFields = {
  transferTxid?: string;
  transferRecipient?: string;
  transferRecipientSpk?: string;
  transferRecordSeq?: number;
};

/** Handoff record from a row, falling back to the in-flight `transfer*` fields. */
export function transferHandoffFromRow(
  row: LegacyTransferFields & { transferHandoff?: SpaceTransferHandoffRecord }
): SpaceTransferHandoffRecord | null {
  if (row.transferHandoff?.txid && row.transferHandoff.to) return row.transferHandoff;
  const txid = row.transferTxid?.trim();
  const to = row.transferRecipient?.trim();
  if (!txid || !to) return null;
  return {
    txid: txid.toLowerCase(),
    to,
    toSpk: row.transferRecipientSpk?.trim() ?? '',
    ...(row.transferRecordSeq != null ? { seq: row.transferRecordSeq } : {}),
    broadcastAt: 0,
  };
}

export function encodeSpaceTransferHandoff(
  subspace: string,
  spaceName: string,
  record: SpaceTransferHandoffRecord
): string {
  return encodeSpaceTransferPayload({
    subspace,
    spaceName,
    txid: record.txid,
    to: record.to,
    seq: record.seq,
  });
}
