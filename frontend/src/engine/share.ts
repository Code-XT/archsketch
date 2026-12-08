/**
 * Share-link codec: compact JSON → deflate-raw → base64url, carried in the URL
 * hash (never sent to a server). Decoding is defensive: bounded decompressed
 * size, then the same sanitiser used for every untrusted graph.
 */
import { sanitizeGraph } from "./schema";
import type { SimGraph } from "./types";

export const SHARE_VERSION = 1;
const MAX_DECODED_BYTES = 512 * 1024;
const MAX_ENCODED_CHARS = 64 * 1024;

type CompactNode = [id: string, kind: string, label: string, config: unknown, flags: number, x: number, y: number];
interface CompactDoc {
  v: number;
  n: CompactNode[];
  e: [string, string][];
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream, limit: number): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("share payload too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function encodeGraph(g: SimGraph): Promise<string> {
  const doc: CompactDoc = {
    v: SHARE_VERSION,
    n: g.nodes.map((n) => [
      n.id,
      n.kind,
      n.label,
      n.config,
      (n.down ? 1 : 0) | (n.spike ? 2 : 0),
      Math.round(n.position?.x ?? 0),
      Math.round(n.position?.y ?? 0),
    ]),
    e: g.edges.map((e) => [e.source, e.target]),
  };
  const json = new TextEncoder().encode(JSON.stringify(doc));
  return toBase64Url(await pipe(json, new CompressionStream("deflate-raw"), Infinity));
}

/** Returns null for anything that is not a valid, reasonably sized ArchSketch document. */
export async function decodeGraph(encoded: string): Promise<SimGraph | null> {
  try {
    if (!encoded || encoded.length > MAX_ENCODED_CHARS || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
    const raw = await pipe(fromBase64Url(encoded), new DecompressionStream("deflate-raw"), MAX_DECODED_BYTES);
    const doc = JSON.parse(new TextDecoder().decode(raw)) as CompactDoc;
    if (!doc || doc.v !== SHARE_VERSION || !Array.isArray(doc.n) || !Array.isArray(doc.e)) return null;
    return sanitizeGraph({
      nodes: doc.n.map((t) =>
        Array.isArray(t)
          ? { id: t[0], kind: t[1], label: t[2], config: t[3], down: Boolean(+t[4] & 1), spike: Boolean(+t[4] & 2), position: { x: t[5], y: t[6] } }
          : null,
      ),
      edges: doc.e.map((t) => (Array.isArray(t) ? { source: t[0], target: t[1] } : null)),
    });
  } catch {
    return null;
  }
}
