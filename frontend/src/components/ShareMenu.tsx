"use client";
import { useEffect, useRef, useState } from "react";
import { encodeGraph } from "@/engine/share";
import type { SimGraph } from "@/engine/types";
import { roomsEnabled, saveRoom } from "@/lib/rooms";

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function ShareMenu({ getGraph }: { getGraph: () => SimGraph }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ text: string; url?: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const copyLink = async () => {
    setBusy(true);
    try {
      const encoded = await encodeGraph(getGraph());
      const url = `${window.location.origin}${window.location.pathname}#g=${encoded}`;
      window.history.replaceState(null, "", `#g=${encoded}`);
      const ok = await copy(url);
      setStatus({ text: ok ? "Link copied. The whole design lives in the link." : "Copy this link:", url });
    } catch {
      setStatus({ text: "This browser cannot compress the design for a link.", error: true });
    } finally {
      setBusy(false);
    }
  };

  const saveAsRoom = async () => {
    setBusy(true);
    try {
      const id = await saveRoom(getGraph());
      const url = `${window.location.origin}${window.location.pathname}?room=${id}`;
      window.history.replaceState(null, "", `?room=${id}`);
      const ok = await copy(url);
      setStatus({ text: ok ? "Short link copied." : "Short link created. Copy it:", url });
    } catch (e) {
      setStatus({ text: e instanceof Error ? e.message : "Saving failed.", error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="share" ref={root}>
      <button
        type="button"
        className="btn"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen((o) => !o);
          setStatus(null);
        }}
      >
        Share
      </button>
      {open && (
        <div className="share__pop" role="dialog" aria-label="Share this design">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={copyLink}>
            Copy full link
          </button>
          <p className="share__hint">Puts the whole design, settings and outages into a long URL. Nothing is uploaded.</p>
          {roomsEnabled && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={saveAsRoom}>
                Copy short link
              </button>
              <p className="share__hint">Saves a snapshot on the ArchSketch server. Later edits don&rsquo;t change it; share again for a new link.</p>
            </>
          )}
          {status && (
            <div className={`share__status ${status.error ? "is-error" : ""}`} role="status">
              <p>{status.text}</p>
              {status.url && <input readOnly value={status.url} onFocus={(e) => e.currentTarget.select()} aria-label="Share link" />}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
