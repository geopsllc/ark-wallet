// Update check: asks GitHub for the newest published release of this app and, when it is newer than
// the running version, shows "Update available" in the sidebar and in Settings. Nothing downloads or
// installs by itself: the link opens the release page. On by default; Settings turns it off.
import { getVersion } from "@tauri-apps/api/app";
import { backend } from "./backend";
import { app } from "./state.svelte";

/** The GitHub repository the releases are published in */
export const RELEASE_REPO = "geopsllc/ark-wallet";
const EVERY_MS = 6 * 60 * 60 * 1000;

/** [major, minor, patch] of "v1.2.3" / "1.2.3", or null */
function parse(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? m.slice(1).map(Number) : null;
}
export function newer(a: string, b: string): boolean {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

class Updates {
  current = $state("");
  /** the newer release, when there is one */
  available = $state<{ version: string; url: string; date: string } | null>(null);
  checking = $state(false);
  lastChecked = $state<number | null>(null);
  /** the result of the last check, in words (for Settings) */
  status = $state("");
  private timer: ReturnType<typeof setInterval> | null = null;

  get enabled() {
    return app.settings.checkUpdates !== false;
  }

  async start() {
    this.current = await getVersion().catch(() => "0.0.0");
    if (this.enabled) this.check();
    this.timer ??= setInterval(() => this.enabled && this.check(), EVERY_MS);
  }

  setEnabled(on: boolean) {
    app.settings.checkUpdates = on;
    app.persist();
    if (on) this.check();
    else this.available = null;
  }

  async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      const r = await backend.httpGet(`https://api.github.com/repos/${RELEASE_REPO}/releases/latest`);
      this.lastChecked = Date.now();
      if (r.status === 404) {
        this.available = null;
        this.status = "No releases are published yet";
        return;
      }
      if (r.status !== 200 || typeof r.body !== "object") throw new Error(`GitHub answered ${r.status}`);
      const tag = String((r.body as any).tag_name ?? "");
      if (newer(tag, this.current)) {
        this.available = { version: tag.replace(/^v/, ""), url: String((r.body as any).html_url), date: String((r.body as any).published_at ?? "") };
        this.status = `Version ${this.available.version} is available`;
      } else {
        this.available = null;
        this.status = "You have the latest version";
      }
    } catch (e: any) {
      this.status = `Could not check: ${String(e?.message ?? e).replace(/^Network error: /, "")}`;
    } finally {
      this.checking = false;
    }
  }
}

export const updates = new Updates();
