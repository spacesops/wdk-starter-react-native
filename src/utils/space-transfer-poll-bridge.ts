export type SpaceTransferPollRequest = {
  subspace: string;
  spaceName: string;
  transferTxid: string;
  recipientScriptPubKeyHex: string;
  transferDirection: 'send' | 'receive';
};

let onStart: ((p: SpaceTransferPollRequest) => void) | null = null;

export function registerSpaceTransferPollStarter(
  h: (p: SpaceTransferPollRequest) => void
): () => void {
  onStart = h;
  return () => {
    onStart = null;
  };
}

export function requestSpaceTransferPoll(p: SpaceTransferPollRequest): void {
  onStart?.(p);
}

type MySpaceRowPatcher = (
  subspace: string,
  spaceNameLower: string,
  patch: Record<string, unknown>
) => void;

let onPatch: MySpaceRowPatcher | null = null;

/**
 * The Spaces screen stays mounted under detail screens and persists its in-memory list on
 * every change, so patches written to storage elsewhere must also be applied to that list.
 */
export function registerMySpaceRowPatcher(h: MySpaceRowPatcher): () => void {
  onPatch = h;
  return () => {
    if (onPatch === h) onPatch = null;
  };
}

export function notifyMySpaceRowPatch(
  subspace: string,
  spaceNameLower: string,
  patch: Record<string, unknown>
): void {
  onPatch?.(subspace, spaceNameLower, patch);
}
