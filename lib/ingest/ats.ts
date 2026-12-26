/**
 * Public job-board APIs (no auth, no scraping): Greenhouse, Lever, Ashby, Recruitee. Each normalizer
 * turns a raw posting into one `NormalizedJob`; fetchers are thin and injectable for tests.
 */

import { jsonArrayItems } from "./json-stream";
import { isUsLocation, jdSponsorship, type JdSponsorship } from "../jd-signals";
import { countriesIn, remoteScope, type RemoteScope } from "../geo";
import { seniority, type Seniority } from "../titles";
import { fromAshbyCompensation, fromGreenhousePay, fromLeverSalary, fromRecruiteeSalary, parseSalaryText, type Salary } from "../salary";

export type AtsKind = "greenhouse" | "lever" | "ashby" | "recruitee";
/** Aggregated remote-job feeds; every job from them is shown with a credit link to the source. */
export type FeedKind = "himalayas" | "remoteok";
export type JobSource = AtsKind | FeedKind;

export type NormalizedJob = {
  source: JobSource;
  sourceId: string; // `${board}:${id}` — unique per source
  board: string;
  company: string;
  title: string;
  location: string;
  remote: boolean;
  url: string;
  description: string; // plain text, trimmed to MAX_DESC
  postedAt: string | null;
  jdSponsorship: JdSponsorship;
  isUs: boolean;
  /** GB / NL / IE / US when the location names one; for remote jobs, the one country they're limited to. */
  country: string | null;
  /** Where a remote job can be done from; null for on-site jobs. */
  remoteScope: RemoteScope | null;
  seniority: Seniority;
  /** Posted pay: the board's own salary field when it has one, else read from the description. */
  salary: Salary | null;
};

const MAX_DESC = 12_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  const decoded = html.replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e) => ENTITIES[e]);
  return decoded
    .replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, e) => ENTITIES[e])
    .replace(/[ \t ]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

type Raw = Omit<NormalizedJob, "jdSponsorship" | "isUs" | "country" | "remoteScope" | "seniority" | "salary"> & { country?: string | null; salary?: Salary | null };

export function finish(j: Raw): NormalizedJob {
  const description = j.description.slice(0, MAX_DESC);
  const countries = countriesIn(j.location);
  const isUs = isUsLocation(j.location) || (j.remote && /\b(us|usa|united states)\b/i.test(j.location));
  const country = j.country ?? (countries.length === 1 ? countries[0] : countries.find((c) => c !== "US") ?? (isUs && !j.remote ? "US" : null));
  return {
    ...j, title: j.title.trim(), description, jdSponsorship: jdSponsorship(description), isUs,
    country, remoteScope: j.remote ? remoteScope(j.location) : null, seniority: seniority(j.title),
    salary: j.salary ?? parseSalaryText(description),
  };
}

/** Jobs worth keeping: the US (existing users), our European markets, and remote roles open to Europe. */
export const MARKET_COUNTRIES = new Set(["GB", "NL", "IE"]);
export function keepJob(j: NormalizedJob): boolean {
  if (j.isUs) return true;
  if (j.country && MARKET_COUNTRIES.has(j.country)) return true;
  return j.remote && (j.remoteScope === "anywhere" || j.remoteScope === "europe");
}

type GhJob = { id: number | string; title: string; absolute_url: string; location?: { name?: string }; content?: string; first_published?: string; updated_at?: string; company_name?: string; pay_input_ranges?: { min_cents?: number; max_cents?: number; currency_type?: string }[] };
export function fromGreenhouse(board: string, company: string, j: GhJob): NormalizedJob {
  const location = j.location?.name ?? "";
  return finish({
    source: "greenhouse", sourceId: `${board}:${j.id}`, board, company: j.company_name || company, title: j.title, location,
    remote: /remote/i.test(location), url: j.absolute_url, description: htmlToText(j.content ?? ""), postedAt: j.first_published ?? j.updated_at ?? null,
    salary: fromGreenhousePay(j.pay_input_ranges),
  });
}

type LeverJob = { id: string; text: string; hostedUrl: string; categories?: { location?: string; commitment?: string }; workplaceType?: string; createdAt?: number; descriptionPlain?: string; additionalPlain?: string; lists?: { text: string; content: string }[]; salaryRange?: { min?: number; max?: number; currency?: string; interval?: string } };
export function fromLever(board: string, company: string, j: LeverJob): NormalizedJob {
  const location = j.categories?.location ?? "";
  const lists = (j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`).join("\n");
  return finish({
    source: "lever", sourceId: `${board}:${j.id}`, board, company, title: j.text, location,
    remote: j.workplaceType === "remote" || /remote/i.test(location), url: j.hostedUrl,
    description: [j.descriptionPlain, lists, j.additionalPlain].filter(Boolean).join("\n"), postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
    salary: fromLeverSalary(j.salaryRange),
  });
}

type AshbyJob = { id: string; title: string; jobUrl: string; location?: string; isRemote?: boolean; workplaceType?: string; publishedAt?: string; descriptionPlain?: string; isListed?: boolean; compensation?: Parameters<typeof fromAshbyCompensation>[0] };
export function fromAshby(board: string, company: string, j: AshbyJob): NormalizedJob {
  const location = j.location ?? "";
  return finish({
    source: "ashby", sourceId: `${board}:${j.id}`, board, company, title: j.title, location,
    remote: Boolean(j.isRemote) || j.workplaceType === "Remote", url: j.jobUrl, description: j.descriptionPlain ?? "", postedAt: j.publishedAt ?? null,
    salary: fromAshbyCompensation(j.compensation),
  });
}

type RecruiteeOffer = {
  id: number; title: string; careers_url: string; location?: string; city?: string; country_code?: string; remote?: boolean;
  description?: string; requirements?: string; published_at?: string; company_name?: string; status?: string; salary?: Parameters<typeof fromRecruiteeSalary>[0];
};
export function fromRecruitee(board: string, company: string, j: RecruiteeOffer): NormalizedJob {
  const location = j.location || [j.city, j.country_code].filter(Boolean).join(", ");
  const code = j.country_code?.toUpperCase() || null;
  return finish({
    source: "recruitee", sourceId: `${board}:${j.id}`, board, company: j.company_name || company, title: j.title, location,
    remote: Boolean(j.remote) || /remote/i.test(location), url: j.careers_url,
    description: [htmlToText(j.description ?? ""), htmlToText(j.requirements ?? "")].filter(Boolean).join("\n"),
    postedAt: j.published_at ? new Date(j.published_at.replace(" UTC", "Z").replace(" ", "T")).toISOString() : null,
    country: code === "UK" ? "GB" : code,
    salary: fromRecruiteeSalary(j.salary),
  });
}

export const BOARD_URL: Record<AtsKind, (board: string) => string> = {
  greenhouse: (b) => `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(b)}/jobs?content=true&pay_transparency=true`,
  lever: (b) => `https://api.lever.co/v0/postings/${encodeURIComponent(b)}?mode=json`,
  ashby: (b) => `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(b)}?includeCompensation=true`,
  recruitee: (b) => `https://${encodeURIComponent(b)}.recruitee.com/api/offers/`,
};

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
type StreamFetch = (url: string) => Promise<{ ok: boolean; status: number; body: unknown }>;

/** The property holding the postings; null when the response is the list itself. */
const LIST_KEY: Record<AtsKind, string | null> = { greenhouse: "jobs", lever: null, ashby: "jobs", recruitee: "offers" };

/** One raw posting → NormalizedJob, or null when the board marks it as not published. */
function normalize(kind: AtsKind, board: string, company: string, raw: unknown): NormalizedJob | null {
  if (kind === "greenhouse") return fromGreenhouse(board, company, raw as GhJob);
  if (kind === "lever") return fromLever(board, company, raw as LeverJob);
  if (kind === "recruitee") {
    const j = raw as RecruiteeOffer;
    return !j.status || j.status === "published" ? fromRecruitee(board, company, j) : null;
  }
  const j = raw as AshbyJob;
  return j.isListed !== false ? fromAshby(board, company, j) : null;
}

/** Fetches and normalizes one board. Returns null when the board doesn't exist (404). */
export async function fetchBoard(kind: AtsKind, board: string, company: string, f: Fetch = fetch): Promise<NormalizedJob[] | null> {
  const res = await f(BOARD_URL[kind](board));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${kind}:${board} HTTP ${res.status}`);
  const body = (await res.json()) as unknown;
  const key = LIST_KEY[kind];
  const list = key ? (body as Record<string, unknown>)[key] : body;
  return (Array.isArray(list) ? list : []).map((j) => normalize(kind, board, company, j)).filter((j) => j !== null);
}

/**
 * Same as fetchBoard, but hands over one posting at a time as the response arrives, so memory stays flat
 * however big the board is (Anduril's is 48 MB). Returns null on 404; throws midway if the response is cut short.
 */
export async function streamBoard(kind: AtsKind, board: string, company: string, f: StreamFetch = (u) => fetch(u, { cache: "no-store" })): Promise<AsyncGenerator<NormalizedJob> | null> {
  const res = await f(BOARD_URL[kind](board));
  if (res.status === 404) return null;
  if (!res.ok || !res.body) throw new Error(`${kind}:${board} HTTP ${res.status}`);
  const body = res.body as AsyncIterable<Uint8Array>;
  return (async function* () {
    for await (const raw of jsonArrayItems(body, LIST_KEY[kind])) {
      const j = normalize(kind, board, company, raw);
      if (j) yield j;
    }
  })();
}

/** Candidate board slugs to probe for a company name: "Scale AI" → ["scaleai", "scale-ai", "scale"]. */
export function boardSlugs(company: string): string[] {
  const words = company.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
  const out = [words.join(""), words.join("-"), words[0]];
  return [...new Set(out.filter((s) => s && s.length >= 2))];
}
