import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Refusal, releaseTag, sha256, type NasManifest } from './contracts.js';

const require = createRequire(import.meta.url);
const { MANAGER_ASSETS } = require('../../.github/frameleaf-release.cjs') as { MANAGER_ASSETS: string[] };
const REPOSITORY = 'https://api.github.com/repos/Frameleaf/frameleaf-app';
export type VerifiedRelease = {
  directory: string;
  nas: NasManifest;
  release: Record<string, unknown>;
};
export function offered(body: string, seed: string, tag: string): boolean {
  if (/^[ \t]*withdrawn:[ \t]*\S/im.test(body)) return false;
  const line = /^[ \t]*rollout:[ \t]*(.*?)[ \t]*$/im.exec(body)?.[1];
  if (line === undefined) return true;
  const raw = /^(\d{1,3})\s*%?$/.exec(line)?.[1];
  const percent = raw === undefined ? 0 : Number(raw);
  const version = tag.replace(/^frameleaf-v/, '').replace(/-\d+$/, '');
  return percent <= 100 && parseInt(sha256(`${seed}:${version}`).slice(0, 8), 16) % 100 < percent;
}
/** GitHub allows 60 unsigned requests an hour per network address and answers 403 or 429 once they are used. */
function limited(response: Response): string {
  if (response.status !== 429 && response.headers.get('x-ratelimit-remaining') !== '0') return '';
  const minutes = Math.ceil((Number(response.headers.get('x-ratelimit-reset')) * 1000 - Date.now()) / 60_000);
  const when = minutes > 0 && minutes <= 60 ? `in about ${minutes} minute${minutes === 1 ? '' : 's'}` : 'within the hour';
  return ` This network address has used up GitHub's hourly allowance of requests; it is available again ${when}.`;
}
/** Classify removed tags as ineligible so saved updates can recover through the withdrawn-release path. */
async function github(path: string, [wait, ...later]: number[] = []): Promise<any> {
  const again = async () => {
    await delay(wait);
    return github(path, later);
  };
  let response: Response;
  try {
    response = await fetch(`${REPOSITORY}/${path}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Frameleaf-Manager' },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    if (wait === undefined) throw error;
    return again();
  }
  // GitHub's own hiccup; a rate limit does not clear in seconds.
  if (response.status >= 500 && wait !== undefined) return again();
  if (response.status === 404 && path.startsWith('releases/tags/'))
    throw new Refusal('release_not_eligible', 409, 'This release is no longer available on GitHub (HTTP 404).');
  if (!response.ok)
    throw new Refusal('release_service_unavailable', 503, `GitHub returned HTTP ${response.status}.${limited(response)}`);
  const text = await response.text();
  if (text.length > 4_000_000) throw new Refusal('invalid_release_response');
  return JSON.parse(text);
}
export class Releases {
  constructor(
    private root: string,
    private seed: string,
    /** Waits before asking GitHub about one release again after a brief failure. */
    private retries = [1000, 4000],
  ) {}
  private listed?: { at: number; releases: { tag: string; publishedAt: string; notes: string }[] };
  /**
   * Every eligible release, asked of GitHub at most once in ten minutes: each page is one of the 60 requests an
   * hour GitHub allows this network address. When GitHub refuses, the last list it gave is still offered;
   * `eligible` asks about the chosen release again before anything is installed.
   */
  async available(): Promise<{ tag: string; publishedAt: string; notes: string }[]> {
    if (this.listed && Date.now() - this.listed.at < 600_000) return this.listed.releases;
    try {
      this.listed = { at: Date.now(), releases: await this.list() };
    } catch (error) {
      if (!this.listed || !(error instanceof Refusal) || error.code !== 'release_service_unavailable') throw error;
    }
    return this.listed.releases;
  }
  /** The last list GitHub gave, without asking again. */
  known(): { tag: string }[] {
    return this.listed?.releases ?? [];
  }
  /** GitHub pages by creation, not version, so a late patch can sit on any page. */
  private async list(): Promise<{ tag: string; publishedAt: string; notes: string }[]> {
    const releases: any[] = [];
    for (let page = 1; ; page++) {
      const batch = await github(`releases?per_page=100&page=${page}`);
      releases.push(...batch);
      if (batch.length < 100) break;
      // ponytail: 600-release ceiling keeps a misbehaving API from looping; raise it if releases ever get near it.
      if (page === 6) throw new Refusal('invalid_release_response');
    }
    return releases
      .filter(
        (r: any) =>
          !r.draft &&
          !r.prerelease &&
          releaseTag.safeParse(r.tag_name).success &&
          offered(r.body ?? '', this.seed, r.tag_name) &&
          MANAGER_ASSETS.every((name) => r.assets?.some((asset: any) => asset.name === name)),
      )
      // GitHub does not list releases in publication order.
      .sort((a: any, b: any) => String(b.published_at).localeCompare(String(a.published_at)))
      .map((r: any) => ({ tag: r.tag_name, publishedAt: r.published_at, notes: String(r.body ?? '').slice(0, 32000) }));
  }
  async eligible(tag: string): Promise<any> {
    releaseTag.parse(tag);
    const release = await github(`releases/tags/${tag}`, this.retries);
    if (release.draft || release.prerelease || !offered(release.body ?? '', this.seed, tag))
      throw new Refusal('release_not_eligible');
    return release;
  }
  /**
   * FL-1885: `registry` is where the installation already has this release's images. Asking for the installed
   * release again then names the same images, so nothing is downloaded or recreated because the other registry
   * answered this time.
   */
  async acquire(tag: string, registry?: 'docker.io' | 'ghcr.io'): Promise<VerifiedRelease> {
    const metadata = await this.eligible(tag);
    const directory = join(this.root, randomUUID());
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      // verifyForInstall keeps the registry it finds written beside the bundle.
      if (registry) await writeFile(join(directory, 'registry'), registry, { mode: 0o600, flag: 'wx' });
      for (const name of MANAGER_ASSETS) {
        const asset = metadata.assets?.find((a: any) => a.name === name);
        if (
          !asset ||
          asset.size > 4_000_000 ||
          !String(asset.browser_download_url).startsWith(
            `https://github.com/Frameleaf/frameleaf-app/releases/download/${tag}/`,
          )
        )
          throw new Refusal('release_bundle_missing');
        const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Refusal('release_download_failed', 503);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== asset.size || bytes.length > 4_000_000) throw new Refusal('release_asset_size_mismatch');
        await writeFile(join(directory, name), bytes, { mode: 0o600, flag: 'wx' });
      }
      return await this.verify(directory, tag);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async verify(directory: string, tag: string): Promise<VerifiedRelease> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../release-worker.cjs', import.meta.url), {
        workerData: { directory, tag },
      });
      const timeout = setTimeout(() => {
        void worker.terminate();
        reject(new Refusal('release_verification_timeout', 503));
      }, 600_000);
      worker.once('message', (data) => {
        clearTimeout(timeout);
        if (data.error) reject(new Refusal(data.error));
        else resolve({ directory, ...data });
      });
      worker.once('error', () => {
        clearTimeout(timeout);
        reject(new Refusal('release_verification_failed'));
      });
      // Messages are delivered before 'exit'; an exit without one (even code 0) is a failed verification.
      worker.once('exit', () => {
        clearTimeout(timeout);
        reject(new Refusal('release_verification_failed'));
      });
    });
  }
}
