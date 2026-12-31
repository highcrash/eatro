import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, X } from 'lucide-react';

import { api } from '../../lib/api';
import { ChatAttachment, GHOST, HINT } from './shared';

/** Customer files need a login, so they are fetched with the token and shown from memory. */
function useFile(id: string, wanted: boolean) {
  const { data: blob, isError } = useQuery<Blob>({ queryKey: ['chat-file', id], queryFn: () => api.getBlob(`/chatbot/attachments/${id}`), enabled: wanted, staleTime: Infinity, retry: 1 });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return { url, isError };
}

const size = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);

function Photo({ a }: { a: ChatAttachment }) {
  const { url, isError } = useFile(a.id, true);
  const [open, setOpen] = useState(false);
  if (isError) return <p className={HINT}>This photo could not be loaded.</p>;
  if (!url) return <div className="w-48 h-32 bg-[#1F1F1F] animate-pulse" />;
  return (
    <>
      <button onClick={() => setOpen(true)} title="Open photo"><img src={url} alt="Photo from the customer" className="max-w-[240px] max-h-60 object-contain border border-[#2A2A2A]" /></button>
      {open && (
        <div className="fixed inset-0 bg-black/90 z-50 flex items-center justify-center p-4" onClick={() => setOpen(false)}>
          <img src={url} alt="Photo from the customer" className="max-w-full max-h-full object-contain" />
          <div className="absolute top-4 right-4 flex gap-2" onClick={(e) => e.stopPropagation()}>
            <a href={url} download={a.fileName ?? 'customer-photo.jpg'} className={`${GHOST} bg-black`} title="Download"><Download size={16} /></a>
            <button onClick={() => setOpen(false)} className={`${GHOST} bg-black`} title="Close"><X size={16} /></button>
          </div>
        </div>
      )}
    </>
  );
}

function OtherFile({ a }: { a: ChatAttachment }) {
  const [wanted, setWanted] = useState(false);
  const { url, isError } = useFile(a.id, wanted);
  const name = a.fileName ?? { AUDIO: 'Voice message', VIDEO: 'Video', FILE: 'File', IMAGE: 'Photo' }[a.kind];
  if (isError) return <p className={HINT}>{name} could not be loaded.</p>;
  if (!wanted || !url) {
    return (
      <button onClick={() => setWanted(true)} disabled={wanted} className={`${GHOST} !px-3 !py-1.5 text-xs`}>
        {wanted ? 'Loading…' : a.kind === 'AUDIO' ? 'Play voice message' : a.kind === 'VIDEO' ? 'Play video' : `Open ${name}`} <span className="text-[#666]">({size(a.size)})</span>
      </button>
    );
  }
  if (a.kind === 'AUDIO') return <audio src={url} controls autoPlay className="max-w-full" />;
  if (a.kind === 'VIDEO') return <video src={url} controls className="max-w-full max-h-72" />;
  return <a href={url} download={a.fileName ?? 'customer-file'} className={`${GHOST} !px-3 !py-1.5 text-xs inline-flex items-center gap-1`}><Download size={12} />Save {name}</a>;
}

export default function Attachments({ files }: { files: ChatAttachment[] | undefined }) {
  if (!files || files.length === 0) return null;
  return <div className="flex flex-wrap gap-2 my-1">{files.map((a) => (a.kind === 'IMAGE' ? <Photo key={a.id} a={a} /> : <OtherFile key={a.id} a={a} />))}</div>;
}
