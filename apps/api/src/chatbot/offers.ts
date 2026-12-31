import { ownerAmounts } from './reply';

export interface OfferText {
  title: string;
  details: string;
  startsOn: string | null;
  endsOn: string | null;
  endAssumed: boolean;
}

/** A post that gives no end date is used for this long, then the bot stops mentioning it. */
export const ASSUMED_DAYS = 14;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isDay = (v: unknown): v is string => typeof v === 'string' && DAY.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const localDay = (at: Date, timezone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);

const prettyDay = (day: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${day}T00:00:00Z`));

/** One offer as the bot reads it. An assumed end date is never told to customers. */
export function offerLine(o: OfferText): string {
  const dates = [o.startsOn ? `from ${prettyDay(o.startsOn)}` : null, o.endsOn && !o.endAssumed ? `until ${prettyDay(o.endsOn)}` : null].filter(Boolean).join(' ');
  return `- ${o.title}: ${o.details.replace(/\s*\n\s*/g, ' ')}${dates ? ` (${dates})` : ''}`;
}

export interface ReadOffer {
  isOffer: boolean;
  title: string;
  details: string;
  startsOn: string | null;
  endsOn: string | null;
}

/** The AI's reading of a post. Null when unreadable. */
export function parseOffer(raw: string): ReadOffer | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof o.offer !== 'boolean') return null;
    const title = typeof o.title === 'string' ? o.title.trim().slice(0, 120) : '';
    const details = typeof o.details === 'string' ? o.details.trim().slice(0, 1000) : '';
    if (o.offer && (!title || !details)) return null;
    return { isOffer: o.offer, title, details, startsOn: isDay(o.startsOn) ? o.startsOn : null, endsOn: isDay(o.endsOn) ? o.endsOn : null };
  } catch {
    return null;
  }
}

/**
 * True when every figure in the offer is also in the caption the restaurant
 * typed. A price or percentage read only from the picture could be misread,
 * so a person checks those before customers hear them.
 */
export function figuresInCaption(offer: ReadOffer, caption: string | null): boolean {
  const known = ownerAmounts(caption);
  return [...ownerAmounts(offer.title, offer.details)].every((n) => known.has(n));
}

export function buildOfferPrompt(brand: string, today: string, postedOn: string): string {
  return `You read posts from the Facebook page of ${brand}, a restaurant in Bangladesh, and pick out offers a customer could use: a discount, a bank card or bKash offer, buy one get one, a free item, a special price or package, a happy hour, or a festival deal. A post that only shows a dish, gives its normal price, greets people, or announces hours is not an offer.

This post was published on ${postedOn}. Today is ${today}.

Write only what the caption or the picture says. Never guess a price, a percentage, a date or a condition; leave out what is not there. Write in simple English, but keep dish, bank and card names as written. Put everything a customer needs in "details": what they get, the price or percentage, which days and times, who can use it (for example which bank's cards), any minimum bill, and any condition.

Respond with one JSON object and nothing else:
{"offer": true or false, "title": "short name of the offer", "details": "...", "startsOn": "YYYY-MM-DD or null", "endsOn": "YYYY-MM-DD or null"}
Give a date only when the post states one. When it is not an offer, answer {"offer": false}.`;
}
