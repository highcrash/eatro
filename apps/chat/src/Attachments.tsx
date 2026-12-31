import { Download, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { api } from './lib/api';
import type { ChatAttachment } from './lib/types';

/** Files already opened, so the 20-second refresh doesn't download them again. */
const cache = new Map<string, Blob>();

function useFile(id: string, wanted: boolean) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    let made: string | null = null;
    let gone = false;
    const show = (b: Blob) => {
      if (gone) return;
      cache.set(id, b);
      if (cache.size > 40) cache.delete(cache.keys().next().value!);
      made = URL.createObjectURL(b);
      setUrl(made);
    };
    const hit = cache.get(id);
    if (hit) show(hit);
    else api.blob(`/chatbot/attachments/${id}`).then(show, () => !gone && setFailed(true));
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [id, wanted]);
  return { url, failed };
}

function Photo({ a }: { a: ChatAttachment }) {
  const { url, failed } = useFile(a.id, true);
  const [open, setOpen] = useState(false);
  if (failed) return <div className="text-xs opacity-70">This photo could not be loaded.</div>;
  if (!url) return <div className="w-48 h-36 rounded-xl bg-cream animate-pulse" />;
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label="Open photo">
        <img src={url} alt="From the customer" className="max-w-full max-h-64 rounded-xl object-contain" />
      </button>
      {open && (
        <div className="fixed inset-0 z-50 bg-black flex items-center justify-center" onClick={() => setOpen(false)}>
          <img src={url} alt="From the customer" className="max-w-full max-h-full object-contain" />
          <div className="absolute right-3 top-[max(0.75rem,env(safe-area-inset-top))] flex gap-2" onClick={(e) => e.stopPropagation()}>
            <a href={url} download={a.fileName ?? 'customer-photo.jpg'} className="p-3 rounded-full bg-white/20 text-white" aria-label="Download">
              <Download size={20} />
            </a>
            <button onClick={() => setOpen(false)} className="p-3 rounded-full bg-white/20 text-white" aria-label="Close">
              <X size={20} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function OtherFile({ a }: { a: ChatAttachment }) {
  const [wanted, setWanted] = useState(false);
  const { url, failed } = useFile(a.id, wanted);
  const name = a.fileName ?? { AUDIO: 'voice message', VIDEO: 'video', FILE: 'file', IMAGE: 'photo' }[a.kind];
  const button = 'inline-flex items-center gap-2 rounded-xl border border-ink-line bg-cream px-3 py-2 text-sm font-semibold text-ink break-all text-left';
  if (failed) return <div className="text-xs opacity-70">The {name} could not be loaded.</div>;
  if (!wanted || !url) {
    return (
      <button className={button} disabled={wanted} onClick={() => setWanted(true)}>
        {wanted ? 'Loading…' : `${a.kind === 'AUDIO' || a.kind === 'VIDEO' ? 'Play' : 'Open'} ${name}`}
      </button>
    );
  }
  if (a.kind === 'AUDIO') return <audio src={url} controls autoPlay className="w-64 max-w-full" />;
  if (a.kind === 'VIDEO') return <video src={url} controls playsInline className="max-w-full max-h-72 rounded-xl" />;
  return (
    <a href={url} download={a.fileName ?? 'customer-file'} className={button}>
      <Download size={16} className="shrink-0" /> Save {name}
    </a>
  );
}

export function Attachments({ files }: { files: ChatAttachment[] | undefined }) {
  if (!files || files.length === 0) return null;
  return <div className="flex flex-col items-start gap-2 mb-1">{files.map((a) => (a.kind === 'IMAGE' ? <Photo key={a.id} a={a} /> : <OtherFile key={a.id} a={a} />))}</div>;
}
