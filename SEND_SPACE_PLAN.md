# Send Space transfer — plan

Sender-to-receiver transfer of an on-chain subspace handle. The receiver reserves and shares a space address; the sender composes, inspects and broadcasts a num-transfer transaction, then hands off a payload so both sides watch the chain until the receiver owns the space as if purchased.

Status: implemented in code; publish `@spacesops/wdk-wallet-btc@1.0.0-beta.26`, `@spacesops/pear-wrk-wdk@1.1.1-beta.56`, `@spacesops/wdk-react-native-core@1.0.0-beta.80`, then native rebuild and E2E QA.

## Decisions

- Watch for confirmation client-side by polling `listnums-by-spk` (no SpacesOps changes).
- Reserve the receiver's path when the address is shared, not when the transfer arrives.
- Broadcast exactly the displayed raw transaction. This needs a new wallet method and a library release.
- After the transfer confirms, the sender's row stays read-only with status **Sent**.

## Key facts from research

- **Spaced moves a num from input N to output N when the values match.** It updates the num's data only when an OP_RETURN is present. See `process_spend` in `spaced-spacesops/nums/src/lib.rs`, lines 1006-1078.
- **The existing Update On-chain transaction already has that shape.** `_composeUpdateTransactionWithHex` in `wdk-wallet-btc/src/wallet-account-btc.js` builds input 0 from the prior 1077-sat output and output 0 as 1077 sats to `to`, plus OP_RETURN `OP_1 <hex>` and change. Setting `to` to the recipient's address makes it a transfer. Passing the current on-chain data as `hex` keeps the records unchanged.
- **Broadcast currently rebuilds the transaction.** `updateTransactionWithHex` re-composes and re-signs, so the broadcast bytes can differ from the quoted hex. A raw-hex broadcast method fixes this.
- **Purchase status polling cannot be reused.** It needs a SpacesOps purchase or job row, and a transfer has neither, so transfers get their own watcher modeled on `purchase-poll-bridge.ts`.

## Flow

```mermaid
sequenceDiagram
  participant R as Receiver
  participant S as Sender
  participant Chain as SpacesOps_listnums
  R->>R: Reserve next Taproot path, show space address QR
  R-->>S: Space address via scan, paste or typing
  S->>Chain: listnums-by-spk for own spk, get priorTxid and data
  S->>S: Quote transfer tx, show raw hex and fee
  S->>S: Broadcast exact hex, row status sending
  S-->>R: Handoff QR or text with handle, txid, recipient address
  R->>R: Match address to reservation, add row status receiving
  loop both sides
    S->>Chain: Poll recipient spk for txid
    R->>Chain: Poll recipient spk for txid
  end
  Chain-->>S: Seen, row becomes Sent
  Chain-->>R: Seen, row becomes On-chain
```

## 1. Library: raw broadcast (release chain)

- In `wdk-wallet-btc/src/wallet-account-btc.js`, add `broadcastRawTransaction(hex)`. It validates the hex, calls `this._client.broadcast(hex)`, and returns `{ hash }` with the txid computed by `Transaction.fromHex(hex).getId()`. Add JSDoc, regenerate types, and add a test.
- Release in order: `wdk-wallet-btc`, then `pear-wrk-wdk` (exact pin, `gen:mobile-bundle`, confirm derived addresses are unchanged), then `wdk-react-native-core` (pin bump, lockfile regenerated from scratch), then the app. `react-native-bare-kit` stays as is unless native addons change.
- No pear handler change should be needed, because account methods go through the generic `onCallMethod`. Confirm this during the repack.

## 2. App utilities

- **`src/utils/taproot-address-to-spk.ts`:** add `spaceAddressToTaprootAddress()`, the inverse of `taprootAddressToSpaceAddress` (`bcs` to `bc`, `tbs` to `tb`, `bcrts` to `bcrt`), and `spaceAddressToScriptPubKeyHex()`.
- **`src/utils/wdk-spaces.ts`:** add `broadcastRawTransaction(hex)` through `AccountService.callAccountMethod`.
- **New `src/utils/space-transfer-payload.ts`:** encode and parse a compact URI, `spacestransfer:<sub>@<space>?txid=<64hex>&to=<spaceAddress>[&seq=<n>]`. It is used for both the QR code and clipboard text. The optional `seq` is the sender's last SIP-07 record SEQ (read from certrelay at quote time, or from the last local publish); the receiver stores it as `minRecordSeq`, and its next certrelay publish uses a higher SEQ so cached copies of the sender's records don't win.
- **New `src/utils/receive-reservations.ts`:** an AsyncStorage list of reserved receive paths (`spaceAddress`, `scriptPubKeyHex`, `taprootDerivationPath`, `createdAt`, `consumedBy?`). It gets a helper to reuse an unconsumed reservation, so opening the QR again doesn't use up a new path. The reserved paths and script pubkeys are added to the reserved inputs of `resolveNextAvailableTaprootPath` (Receive QR in `spaces.tsx` and `reserveTaprootPathForPurchase`), so a purchase can't collide with them.
- **New `src/utils/space-transfer-watch.ts`:** for each row with status `sending` or `receiving`, poll `listnums-by-spk` for the recipient script pubkey until an entry whose txid equals `transferTxid` appears. Backoff starts around 30 seconds. A bridge like `purchase-poll-bridge.ts` lets `subspace.tsx` trigger it, and `spaces.tsx` resumes it on load.
- **`src/utils/format-my-space-status.ts`:** add the labels **Sending**, **Sent** and **Receiving**.

## 3. Sender (`src/app/subspace.tsx`)

1. Show **Send Space** only when the row is on-chain and its status isn't `sending` or `sent` (tighten `showSendSpaceButton`).
2. After the recipient is captured (existing modal), validate it. It must be a valid space address, on the same network, and not the sender's own script pubkey.
3. Fetch `listnums-by-spk` for the current script pubkey to refresh `priorTxid` and the last data hex. Abort if no live num is found.
4. Resolve the prior signing path with `resolveTaprootForScriptPubKey`, then call `WDKSpaces.quoteUpdateTransactionWithHexTX` with `to = spaceAddressToTaprootAddress(recipient)`, `hex = listnumsLastDataHex ?? ''`, and `priorTx`. Store the returned `{ hex, fee }`.
5. Show a review modal with the recipient, fee, and the raw hex (selectable, with a copy button), plus **Broadcast** and **Cancel**.
6. Broadcast with `WDKSpaces.broadcastRawTransaction(hex)`. Persist `status: 'sending'`, `transferTxid`, `transferRecipient` and `transferRecipientSpk` on the row, then start the watcher.
7. Show a handoff modal with a QR code of the transfer URI and a **Copy** button. It can be reopened from the detail screen while the status is `sending`.
8. When the watcher sees the transaction, set `status: 'sent'`. The row becomes read-only (on-chain actions disabled, Delete still allowed).

Extend `MySpaceRow` in `subspace.tsx` and `spaces.tsx` with `transferTxid`, `transferRecipient`, `transferRecipientSpk` and `transferDirection`. These drive the watcher and are cleared once the transfer confirms.

The sender also stores `transferHandoff` (`txid`, `to`, `toSpk`, `seq`, `feeSats`, `broadcastAt`, `confirmedAt`) at broadcast. It is kept after the row becomes **Sent**, so **Show transfer handoff** can rebuild the QR and show the details after a restart, and the receiver can import (or re-import) once the transaction confirms. Re-importing a handoff whose row is still `receiving` restarts the chain check instead of being rejected.

## 4. Receiver (`src/app/spaces.tsx`, `src/app/scan-qr.tsx`)

1. On the **Receive** QR, when it's shown or copied, reserve the path in `receive-reservations` instead of just previewing it.
2. Add an **Import Transfer** entry in the Find & Purchase | Receive section with **Scan QR Code**, **Paste from Clipboard** and **Enter Manually**, reusing `SendSpaceRecipientModal` with a different validator. In `scan-qr.tsx`, add `scanMode=spaceTransfer`.
3. Parse the payload. The `to` address must match an unconsumed reservation, and the handle must not already be in My Spaces. Then add a row with `subspace`, `spaceName`, `scriptPubKeyHex` and `taprootDerivationPath` from the reservation, `status: 'receiving'` and `transferTxid`, mark the reservation consumed, and start the watcher.
4. When the transaction is seen, set `chainPresence: 'on-chain'`, `priorTxid = transferTxid` and `listnumsLastDataHex` from the entry, and clear the transfer status. From then on, the row goes through the normal on-chain detail path (keys, Update On-chain, Send Space) like a purchased one.

## Tasks

- [x] Add `broadcastRawTransaction(hex)` to `wdk-wallet-btc` with types and tests; release `wdk-wallet-btc`, then `pear-wrk-wdk`, then `wdk-react-native-core`, then the app.
- [x] Add `spaceAddressToTaprootAddress` / `spaceAddressToScriptPubKeyHex` and `WDKSpaces.broadcastRawTransaction`.
- [x] Create `space-transfer-payload.ts` (encode/parse the `spacestransfer:` URI).
- [x] Create `receive-reservations.ts` and feed reserved paths into the `resolveNextAvailableTaprootPath` callers.
- [x] Create `space-transfer-watch.ts` with a poll bridge; add Sending / Sent / Receiving status labels.
- [x] Sender flow in `subspace.tsx`: refresh listnums, quote, review raw hex, exact-hex broadcast, `sending` state, handoff QR/copy, read-only `sent` state.
- [x] Receiver flow in `spaces.tsx` and `scan-qr.tsx`: reserve on Receive QR, Import Transfer, `receiving` row, finalize to on-chain when seen.

## Out of scope

- Notifying SpacesOps or SUBS that the owner changed. The tenant purchase row still names the original buyer.
- Recovering a dropped or unconfirmed transfer transaction, such as fee bumping or re-broadcast.
- Taking the extra `delegating_for` semantics of `space-cli transfer` into account.
