import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Plus, RefreshCw } from 'lucide-react';

import { api } from '../../lib/api';
import { CARD, Dialog, fmtTime, friendly, GHOST, HINT, INPUT, LABEL, PRIMARY } from './shared';

type OfferState = 'REVIEW' | 'RUNNING' | 'UPCOMING' | 'OFF' | 'ENDED';
interface Offer {
  id: string;
  title: string;
  details: string;
  startsOn: string | null;
  endsOn: string | null;
  endAssumed: boolean;
  isActive: boolean;
  source: 'ADMIN' | 'FACEBOOK';
  permalink: string | null;
  postedAt: string | null;
  state: OfferState;
}
interface OfferList { offers: Offer[]; pageConnected: boolean; learnFromPosts: boolean; checkedAt: string | null; checkError: string | null }

const GROUPS: { state: OfferState; title: string; hint: string }[] = [
  { state: 'REVIEW', title: 'Check before the bot uses it', hint: 'Read from a Facebook post, but a price or number was only in the picture, not in the caption. Compare it with the post, correct it if needed, then approve.' },
  { state: 'RUNNING', title: 'Running now', hint: 'The bot tells customers about these.' },
  { state: 'UPCOMING', title: 'Starting later', hint: 'The bot may say these are coming, with the start date.' },
  { state: 'OFF', title: 'Turned off', hint: 'The bot does not mention these.' },
  { state: 'ENDED', title: 'Ended', hint: 'The last day has passed. The bot stopped by itself.' },
];

const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export default function OffersTab() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Partial<Offer> | null>(null);
  const { data, error } = useQuery<OfferList>({ queryKey: ['chat-offers'], queryFn: () => api.get('/chatbot/offers'), refetchInterval: 60_000 });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['chat-offers'] });
  const check = useMutation({ mutationFn: () => api.post('/chatbot/offers/check', {}), onSettled: refresh });
  const learning = useMutation({ mutationFn: (on: boolean) => api.post('/chatbot/offers/learning', { on }), onSuccess: refresh });
  const update = useMutation({ mutationFn: (v: { id: string; body: object }) => api.patch(`/chatbot/offers/${v.id}`, v.body), onSuccess: refresh });
  const failed = error ?? check.error ?? learning.error ?? update.error;

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <div className="flex items-end justify-between gap-4">
          <div>
            <h2 className="font-display text-2xl text-white tracking-wide">OFFERS</h2>
            <p className={HINT}>Discounts, card offers and packages the bot may tell customers about, on every channel. It stops by itself after the last day. Discounts set on menu items are already known to the bot; no need to add them here.</p>
          </div>
          <button onClick={() => setEditing({})} className={`${PRIMARY} shrink-0`}><Plus size={14} className="inline mr-1" />Add offer</button>
        </div>
        <div className={`${CARD} p-4 flex flex-wrap items-center gap-4`}>
          <label className="flex items-start gap-3 flex-1 min-w-[260px] cursor-pointer">
            <input type="checkbox" checked={data?.learnFromPosts ?? false} disabled={!data || learning.isPending} onChange={(e) => learning.mutate(e.target.checked)} className="mt-1 accent-[#D62B2B]" />
            <span>
              <span className="text-white text-sm font-body block">Learn offers from our Facebook posts</span>
              <span className={HINT}>New posts are read every 15 minutes, caption and picture. A post with no end date is used for 14 days. Deleting the post stops its offer.</span>
              {data && !data.pageConnected && <span className="text-[#FFA726] text-xs font-body block mt-1">Connect the Facebook Page in the Connect tab first.</span>}
              {data?.checkedAt && <span className={`${HINT} block mt-1`}>Last checked {fmtTime(data.checkedAt)}</span>}
              {data?.checkError && <span className="text-[#FFA726] text-xs font-body block mt-1">{data.checkError}</span>}
            </span>
          </label>
          <button onClick={() => check.mutate()} disabled={!data?.pageConnected || check.isPending} className={GHOST}>
            <RefreshCw size={14} className={`inline mr-1 ${check.isPending ? 'animate-spin' : ''}`} />{check.isPending ? 'Reading posts…' : 'Check Facebook now'}
          </button>
        </div>
        {failed && <p className="text-[#F03535] text-xs font-body">{friendly(failed)}</p>}
      </section>

      {data && data.offers.length === 0 && <p className={HINT}>No offers yet. Add one, or check Facebook.</p>}
      {GROUPS.map((g) => {
        const rows = data?.offers.filter((o) => o.state === g.state) ?? [];
        if (rows.length === 0) return null;
        return (
          <section key={g.state} className="space-y-2">
            <div>
              <h3 className={`font-body text-sm font-medium ${g.state === 'REVIEW' ? 'text-[#FFA726]' : 'text-white'}`}>{g.title} ({rows.length})</h3>
              <p className={HINT}>{g.hint}</p>
            </div>
            <div className={`${CARD} divide-y divide-[#222]`}>
              {rows.map((o) => (
                <div key={o.id} className="p-3 flex flex-wrap items-start gap-3">
                  <div className="flex-1 min-w-[240px]">
                    <p className="text-white text-sm font-body">{o.title}</p>
                    <p className="text-[#aaa] text-xs font-body whitespace-pre-wrap mt-1">{o.details}</p>
                    <p className={`${HINT} mt-1`}>
                      {[
                        o.startsOn && `From ${day(o.startsOn)}`,
                        o.endsOn && (o.endAssumed ? `No end date in the post; the bot stops after ${day(o.endsOn)}` : `Last day ${day(o.endsOn)}`),
                        !o.endsOn && 'No end date',
                        o.source === 'FACEBOOK' ? `From Facebook${o.postedAt ? `, posted ${fmtTime(o.postedAt)}` : ''}` : 'Added here',
                      ].filter(Boolean).join(' · ')}
                      {o.permalink && <a href={o.permalink} target="_blank" rel="noreferrer" className="text-[#999] hover:text-white ml-2 inline-flex items-center gap-1">See post <ExternalLink size={10} /></a>}
                    </p>
                  </div>
                  {o.state === 'REVIEW' && <button onClick={() => update.mutate({ id: o.id, body: { approve: true, isActive: true } })} disabled={update.isPending} className={`${PRIMARY} !px-3 !py-1 text-xs`}>Approve</button>}
                  {(o.state === 'RUNNING' || o.state === 'UPCOMING') && <button onClick={() => update.mutate({ id: o.id, body: { isActive: false } })} disabled={update.isPending} className={`${GHOST} !px-2 !py-1 text-xs`}>Turn off</button>}
                  {o.state === 'OFF' && <button onClick={() => update.mutate({ id: o.id, body: { isActive: true } })} disabled={update.isPending} className={`${GHOST} !px-2 !py-1 text-xs`}>Turn on</button>}
                  <button onClick={() => setEditing(o)} className={`${GHOST} !px-2 !py-1 text-xs`}>Edit</button>
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {editing && <OfferDialog offer={editing} onClose={() => setEditing(null)} onSaved={() => { refresh(); setEditing(null); }} />}
    </div>
  );
}

function OfferDialog({ offer, onClose, onSaved }: { offer: Partial<Offer>; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({ title: offer.title ?? '', details: offer.details ?? '', startsOn: offer.startsOn ?? '', endsOn: offer.endsOn ?? '' });
  const save = useMutation({ mutationFn: () => (offer.id ? api.patch(`/chatbot/offers/${offer.id}`, form) : api.post('/chatbot/offers', form)), onSuccess: onSaved });
  const remove = useMutation({ mutationFn: () => api.delete(`/chatbot/offers/${offer.id}`), onSuccess: onSaved });
  return (
    <Dialog title={offer.id ? 'EDIT OFFER' : 'NEW OFFER'} onClose={onClose} wide>
      <div>
        <label className={LABEL}>Offer name</label>
        <input value={form.title} maxLength={120} onChange={(e) => setForm({ ...form, title: e.target.value })} className={`w-full ${INPUT}`} placeholder="e.g. City Bank card discount" />
      </div>
      <div>
        <label className={LABEL}>What the customer gets, and any conditions</label>
        <textarea value={form.details} maxLength={1000} onChange={(e) => setForm({ ...form, details: e.target.value })} rows={5} className={`w-full ${INPUT}`}
          placeholder={'15% off the food bill with City Bank Amex cards.\nDine-in only, up to ৳1,000 off, minimum bill ৳2,000.\nSunday to Thursday. Not with other offers.'} />
        <p className={`${HINT} mt-1`}>English or Bangla. The bot answers in the customer's own language.</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className={LABEL}>First day (optional)</label>
          <input type="date" value={form.startsOn} onChange={(e) => setForm({ ...form, startsOn: e.target.value })} className={`w-full ${INPUT} [color-scheme:dark]`} />
        </div>
        <div>
          <label className={LABEL}>Last day (optional)</label>
          <input type="date" value={form.endsOn} onChange={(e) => setForm({ ...form, endsOn: e.target.value })} className={`w-full ${INPUT} [color-scheme:dark]`} />
        </div>
      </div>
      {(save.error || remove.error) && <p className="text-[#F03535] text-xs font-body">{friendly(save.error ?? remove.error)}</p>}
      <div className="flex gap-3">
        {offer.id && <button onClick={() => { if (confirm('Delete this offer? The bot stops mentioning it.')) remove.mutate(); }} disabled={remove.isPending} className={GHOST}>Delete</button>}
        <button onClick={onClose} className={`flex-1 ${GHOST}`}>Cancel</button>
        <button onClick={() => save.mutate()} disabled={save.isPending || !form.title.trim() || !form.details.trim()} className={`flex-1 ${PRIMARY}`}>Save</button>
      </div>
    </Dialog>
  );
}
