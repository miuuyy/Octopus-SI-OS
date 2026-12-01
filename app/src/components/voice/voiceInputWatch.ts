const SPEECH_LEVEL = 0.08;
const SPEECH_MS = 700;
const DELAY_MS = 6_000;
const FRAME_GAP_MS = 400;

export type VoiceInputDelay = { waitedMs: number; heard: boolean };

export function createVoiceInputWatch(report: (delay: VoiceInputDelay) => void) {
  let speechMs = 0;
  let lastSpeechAt = 0;
  let waitingSince = 0;
  let reported = false;
  return {
    level(level: number, now: number) {
      if (level >= SPEECH_LEVEL) {
        speechMs = now - lastSpeechAt <= FRAME_GAP_MS ? speechMs + now - lastSpeechAt : 0;
        lastSpeechAt = now;
        if (speechMs >= SPEECH_MS && !waitingSince) waitingSince = now;
      }
      if (!waitingSince || reported || now - waitingSince < DELAY_MS) return;
      reported = true;
      report({ waitedMs: Math.round(now - waitingSince), heard: false });
    },
    transcribed(now: number) {
      const waitedMs = waitingSince ? Math.round(now - waitingSince) : 0;
      const wasReported = reported;
      speechMs = 0;
      waitingSince = 0;
      reported = false;
      if (wasReported) report({ waitedMs, heard: true });
    },
  };
}

export async function describeVoiceTransport(peer: Pick<RTCPeerConnection, "connectionState" | "getStats">): Promise<string> {
  const stats = [...(await peer.getStats()).values()] as Array<Record<string, unknown>>;
  const transport = stats.find((row) => row.type === "transport");
  const pair = stats.find((row) => row.type === "candidate-pair" && row.id === transport?.selectedCandidatePairId);
  const local = stats.find((row) => row.id === pair?.localCandidateId);
  const sent = stats.find((row) => row.type === "outbound-rtp" && row.kind === "audio");
  const received = stats.find((row) => row.type === "remote-inbound-rtp" && row.kind === "audio");
  return JSON.stringify({
    connection: peer.connectionState,
    protocol: local?.protocol ?? null,
    relay: local?.candidateType === "relay",
    round_trip_s: pair?.currentRoundTripTime ?? null,
    packets_sent: sent?.packetsSent ?? null,
    packets_lost: received?.packetsLost ?? null,
    last_packet_received_ms: pair?.lastPacketReceivedTimestamp ?? null,
    measured_ms: pair?.timestamp ?? null,
  });
}
