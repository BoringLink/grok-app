/**
 * Live Voice overlay open state + official-auth gate.
 * Capture, playback and host tools live in VoiceOverlay and the host.
 */
import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import { createT } from "@/i18n";
import * as api from "@/lib/api";
import {
  liveVoiceAvailabilityFromAuth,
  liveVoiceErrorMessageKey,
  type VoiceLiveErrorClass,
} from "@/lib/voiceOverlay";

type TFn = ReturnType<typeof createT>;

export type LiveVoiceGate = {
  available: boolean;
  reason: VoiceLiveErrorClass | null;
};

export function useLiveVoice(opts: {
  tr: TFn;
  signedInRef: MutableRefObject<boolean>;
  notifyRef: MutableRefObject<(msg: string, ms?: number) => void>;
}) {
  const { tr, signedInRef, notifyRef } = opts;
  const [liveVoiceOpen, setLiveVoiceOpen] = useState(false);
  const [liveVoiceGate, setLiveVoiceGate] = useState<LiveVoiceGate>({
    available: false,
    reason: "not_available",
  });

  const refreshLiveVoiceGate = useCallback(async () => {
    let hasOfficial = false;
    try {
      const masked = await api.secretsGetMasked();
      hasOfficial = !!masked.hasOfficialKey;
    } catch {
      /* soft-fail: fall back to login state */
    }
    setLiveVoiceGate(
      liveVoiceAvailabilityFromAuth({
        signedInOfficial: signedInRef.current,
        hasOfficialApiKey: hasOfficial,
      }),
    );
  }, [signedInRef]);

  useEffect(() => {
    void refreshLiveVoiceGate();
  }, [refreshLiveVoiceGate]);

  useEffect(() => {
    if (!liveVoiceGate.available && liveVoiceOpen) {
      setLiveVoiceOpen(false);
    }
  }, [liveVoiceGate.available, liveVoiceOpen]);

  const startLiveVoice = useCallback(() => {
    if (!liveVoiceGate.available) {
      const reason = liveVoiceGate.reason ?? "not_available";
      notifyRef.current(tr(liveVoiceErrorMessageKey(reason)), 4200);
      return;
    }
    setLiveVoiceOpen(true);
  }, [liveVoiceGate.available, liveVoiceGate.reason, notifyRef, tr]);

  return {
    liveVoiceOpen,
    setLiveVoiceOpen,
    liveVoiceGate,
    startLiveVoice,
    refreshLiveVoiceGate,
  };
}
