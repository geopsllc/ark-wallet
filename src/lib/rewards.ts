// What a vote pays: the explorers' reward calculator (their hidden #/shares page), for this wallet.
//
// The shares are measured from the validators' real payouts by the explorers every 6 hours and
// published as shares.json: public pools that pay at least daily and share 50% or more. A vote earns
//
//   share × forged a day × your weight (up to the pool's cap) / the validator's votes, yours included
//
// A wallet votes for one validator, so the best vote is simply the one that pays the most.
import { backend } from "./backend";
import { sameAddress } from "./chain";
import { arkToNumber } from "./format";
import { NETWORKS, type Delegate, type NetworkId } from "./types";

/** One validator in shares.json (the fields used here) */
export interface Sharing {
  username: string;
  address: string;
  status: "sharing" | "irregular" | "stopped";
  /** % of all forged, rounded down to a whole percent */
  share: number;
  shareRaw: number;
  forgedPerDay: number;
  /** unix seconds */
  lastPayout: number;
  capArk: number | null;
  minArk: number | null;
  /** hours the payouts run behind the blocks they pay for; null = no new voter to measure it from */
  delayH: number | null;
  /** hours between payouts */
  intervalH: number;
  flags: string[];
}

const TTL = 10 * 60_000;
const RETRY = 60_000;
/** the crawl runs every 6 hours: figures older than this are not shown */
const MAX_AGE = 3 * 86_400;
const cache = new Map<NetworkId, { at: number; p: Promise<Sharing[] | null> }>();

/** The validators measured to share; null when the data can't be read or is out of date. Cached 10 minutes. */
export function sharingList(network: NetworkId): Promise<Sharing[] | null> {
  const hit = cache.get(network);
  if (hit && Date.now() - hit.at < TTL) return hit.p;
  const entry = {
    at: Date.now(),
    p: backend
      .httpGet(`${NETWORKS[network].explorer}/shares.json`)
      .then(({ status, body }) => {
        if (status !== 200 || !Array.isArray(body?.delegates)) throw new Error(`HTTP ${status}`);
        return Date.now() / 1000 - Number(body.generated) < MAX_AGE ? (body.delegates as Sharing[]) : null;
      })
      .catch(() => {
        entry.at = Date.now() - TTL + RETRY; // ask again in a minute, and keep the last answer meanwhile
        return hit?.p ?? null;
      }),
  };
  cache.set(network, entry);
  return entry.p;
}

export const sharingOf = (list: Sharing[] | null, address: string) => list?.find((s) => sameAddress(s.address, address));

/** Stopped paying: nothing for 48 hours */
export const notPaying = (s: Sharing) => s.status === "stopped" && Date.now() / 1000 - s.lastPayout > 48 * 3600;

/**
 * ARK a day for `weight` ARK voting for `d`. `voting`: the weight is already in its votes (your
 * current vote), otherwise it is added to them.
 */
export function perDay(s: Sharing | undefined, d: Delegate, weight: number, voting: boolean, seats: number): number {
  if (!s || !(weight > 0) || d.isResigned || !d.rank || d.rank > seats || notPaying(s)) return 0;
  if (s.minArk && weight < s.minArk) return 0;
  const votes = arkToNumber(d.votes);
  const total = voting ? Math.max(votes, weight) : votes + weight;
  return ((s.shareRaw / 100) * s.forgedPerDay * Math.min(weight, s.capArk ?? weight)) / total;
}

/** The validator among `producers` (those with a seat now) that would pay `weight` the most. */
export function bestVote(list: Sharing[], producers: Delegate[], weight: number, seats: number, isVoted: (d: Delegate) => boolean): { d: Delegate; s: Sharing; day: number } | null {
  let best: { d: Delegate; s: Sharing; day: number } | null = null;
  for (const d of producers) {
    const s = sharingOf(list, d.address);
    if (s?.status !== "sharing") continue; // irregular payers are never suggested
    const day = perDay(s, d, weight, isVoted(d), seats);
    if (day > (best?.day ?? 0)) best = { d, s, day };
  }
  return best;
}

/** What a new voter should know about a pool's payouts: `short` for the badge, `text` in full. */
export function payoutNotes(s: Sharing): { short: string; text: string }[] {
  const out: { short: string; text: string }[] = [];
  // the explorers' rule: whole days, and under 12 hours is no delay
  const days = s.delayH === null || s.delayH < 12 ? 0 : Math.round(s.delayH / 24);
  if (days > 0) {
    const first = Math.ceil(days + s.intervalH / 24 - 0.17);
    out.push({ short: `Pays ${days} day${days > 1 ? "s" : ""} late`, text: `Payouts run about ${days} day${days > 1 ? "s" : ""} behind: your first one can take up to ${first} days.` });
  }
  if (s.flags?.some((f) => f.startsWith("pays only current voters")))
    out.push({ short: "Unpaid if you leave early", text: "Pays only wallets still voting at payout time: if you switch away before a payout, you lose what you earned since the last one." });
  return out;
}

export const rewardText = (v: number) => (v >= 100 ? v.toFixed(0) : v >= 1 || v === 0 ? v.toFixed(2) : v >= 0.001 ? v.toFixed(3) : "<0.001");
