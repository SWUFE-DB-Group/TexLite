import { buildSpellIndex, type SpellIndexRequest } from "./browserSpellIndex";

self.onmessage = ({ data }: MessageEvent<SpellIndexRequest>) => {
  const pairs = buildSpellIndex(data);
  self.postMessage(pairs, { transfer: [pairs.buffer] });
};
