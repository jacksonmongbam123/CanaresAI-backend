/** Finds where the caller starts and stops speaking in 8 kHz phone audio. */

/** G.711 mu-law to 16-bit PCM. */
export function mulawToPcm(bytes) {
  const out = Buffer.alloc(bytes.length * 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const u = ~bytes[i] & 0xff;
    const magnitude = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 0x07)) - 0x84;
    out.writeInt16LE(u & 0x80 ? -magnitude : magnitude, i * 2);
  }
  return out;
}

export function pcmToMulaw(pcm) {
  const out = Buffer.alloc(pcm.length >> 1);
  for (let i = 0; i < out.length; i += 1) {
    let sample = pcm.readInt16LE(i * 2);
    const sign = sample < 0 ? 0x80 : 0;
    sample = Math.min(Math.abs(sample), 32635) + 0x84;
    let exponent = 7;
    for (let mask = 0x4000; !(sample & mask) && exponent > 0; mask >>= 1) exponent -= 1;
    out[i] = ~(sign | (exponent << 4) | ((sample >> (exponent + 3)) & 0x0f)) & 0xff;
  }
  return out;
}

const FRAME = 160; // 20 ms
const START_FRAMES = 3;
const LEAD_FRAMES = 12; // kept from before the start, so the first sound is not clipped
const MAX_FRAMES = 1000; // 20 s

/**
 * push() takes mu-law audio as it arrives. onStart fires when someone starts
 * talking, onUtterance with the audio once they have been quiet for silenceMs.
 */
export function createSpeechDetector({ silenceMs = 700, onStart = () => {}, onSpeaking = () => {}, onUtterance }) {
  const silenceFrames = Math.ceil(silenceMs / 20);
  let pending = Buffer.alloc(0);
  let lead = [];
  let frames = [];
  let talking = false;
  let loud = 0;
  let voiced = 0;
  let quiet = 0;
  let floor = 200; // the line's background noise, learnt as the call goes

  const end = () => {
    const heard = voiced >= 10 ? Buffer.concat(frames) : null;
    talking = false;
    frames = [];
    lead = [];
    loud = 0;
    voiced = 0;
    quiet = 0;
    if (heard) onUtterance(heard);
  };

  function frame(mulaw) {
    const pcm = mulawToPcm(mulaw);
    let sum = 0;
    for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
    const level = Math.sqrt(sum / (pcm.length / 2));
    const speech = level > Math.max(500, floor * 3);

    if (!talking) {
      if (!speech) floor = floor * 0.95 + level * 0.05;
      lead.push(mulaw);
      if (lead.length > LEAD_FRAMES) lead.shift();
      loud = speech ? loud + 1 : 0;
      if (loud >= START_FRAMES) {
        talking = true;
        frames = [...lead];
        voiced = loud;
        onStart();
      }
      return;
    }
    frames.push(mulaw);
    if (speech) {
      voiced += 1;
      quiet = 0;
      onSpeaking(voiced * 20);
    } else quiet += 1;
    if (quiet >= silenceFrames || frames.length >= MAX_FRAMES) end();
  }

  return {
    push(chunk) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= FRAME) {
        frame(pending.subarray(0, FRAME));
        pending = pending.subarray(FRAME);
      }
    },
    get talking() {
      return talking;
    },
  };
}
