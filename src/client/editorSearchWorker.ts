import { scanSearchRequest, type SearchRequest } from "./editorSearchIndex";

self.onmessage = ({ data }: MessageEvent<SearchRequest>) => {
  const index = scanSearchRequest(data);
  self.postMessage(index, { transfer: [index.starts.buffer, index.ends.buffer, index.lineStarts.buffer] });
};
