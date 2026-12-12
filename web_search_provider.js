import Gio from 'gi://Gio';
import St from 'gi://St';
import GLib from 'gi://GLib';
import Clutter from 'gi://Clutter';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

let Soup = null;
let _soupInitDone = false;

async function ensureSoup() {
  if (_soupInitDone) return Soup;
  _soupInitDone = true;
  try {
    const mod = await import('gi://Soup?version=3.0');
    Soup = mod?.default ?? mod;
    try {
      if (Soup?.Session?.prototype?.send_and_read_async) {
        Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');
      }
    } catch (_e) {
      // Already promisified / not needed.
    }
  } catch (_e) {
    Soup = null;
  }
  return Soup;
}

const WEB_SEARCH_PREFIX = 'search-light-web:';
const BRAVE_SUGGEST_URL = 'https://search.brave.com/api/suggest';

export class WebSearchProvider {
  constructor() {
    this._enabled = false;
    // Must be a real Gio.AppInfo GObject (GNOME Shell parental controls checks this).
    this.appInfo = this._resolveAppInfo();
    // Last-resort guard: GNOME Shell expects a GAppInfo object.
    if (!this.appInfo) {
      try {
        this.appInfo = Gio.AppInfo.create_from_commandline('xdg-open https://search.brave.com', 'Web Browser', Gio.AppInfoCreateFlags.SUPPORTS_URIS);
      } catch (_e) {
        this.appInfo = null;
      }
    }
    // GNOME Shell search provider properties.
    this.id = 'search-light-brave-web-provider';
    this.canLaunchSearch = true;
    this.isRemoteProvider = false;
    this._session = null;
    this._onActivate = null;
  }

  setOnActivate(callback) {
    this._onActivate = callback;
  }

  async _getSession() {
    const soup = await ensureSoup();
    if (!soup) return null;
    if (!this._session) {
      try {
        this._session = new soup.Session();
        this._session.timeout = 2;
        this._session.user_agent = 'SearchLight-GNOME-Extension/1.0';
      } catch (_e) {
        this._session = null;
      }
    }
    return this._session;
  }

  _resolveAppInfo() {
    // Use the system https handler / browser as provider appInfo.
    // Brave browser is NOT required (we only open Brave Search website).
    // Prefer default handler first (works with Brave Beta as default browser).
    try {
      const app = Gio.AppInfo.get_default_for_uri_scheme('https');
      if (app) return app;
    } catch (_e) {}

    try {
      const app = Gio.AppInfo.get_default_for_type('x-scheme-handler/https', true);
      if (app) return app;
    } catch (_e) {}

    try {
      const apps = Gio.AppInfo.get_all_for_type('x-scheme-handler/https');
      if (apps && apps.length > 0) return apps[0];
    } catch (_e) {}

    // No GioUnix/DesktopAppInfo fallback needed: https handler should resolve on GNOME.

    try {
      return Gio.AppInfo.create_from_commandline(
        'xdg-open about:blank',
        'Web Browser',
        Gio.AppInfoCreateFlags.SUPPORTS_URIS
      );
    } catch (_e) {}

    return null;
  }

  setEnabled(enabled) {
    this._enabled = !!enabled;
  }

  _getQuery(terms) {
    return (terms || []).join(' ').trim();
  }

  _makeId(query) {
    return WEB_SEARCH_PREFIX + encodeURIComponent(query);
  }

  _parseId(id) {
    if (!id || !id.startsWith(WEB_SEARCH_PREFIX)) return '';
    try {
      return decodeURIComponent(id.slice(WEB_SEARCH_PREFIX.length));
    } catch (_e) {
      return id.slice(WEB_SEARCH_PREFIX.length);
    }
  }

  async _fetchSuggestions(query, cancellable) {
    const session = await this._getSession();
    if (!session || !Soup) return [];

    try {
      const encoded = GLib.uri_escape_string(query, null, true);
      const url = `${BRAVE_SUGGEST_URL}?q=${encoded}&source=web&rich=false`;
      const msg = Soup.Message.new('GET', url);
      if (!msg) return [];

      msg.request_headers.append('Accept', 'application/json');

      const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable ?? null);
      if (!bytes) return [];

      const status = msg.get_status ? msg.get_status() : msg.status_code;
      if (status !== Soup.Status.OK) return [];

      const data = bytes.get_data();
      if (!data) return [];

      let text = '';
      try {
        text = new TextDecoder('utf-8').decode(data);
      } catch (_e) {
        // Minimal fallback
        text = String.fromCharCode(...Array.from(data));
      }

      const parsed = JSON.parse(text);
      // Brave suggest format: ["query", ["s1","s2",...]]
      if (Array.isArray(parsed) && Array.isArray(parsed[1])) {
        return parsed[1]
          .filter((s) => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 5);
      }
      return [];
    } catch (_e) {
      return [];
    }
  }

  async getInitialResultSet(terms, cancellable) {
    if (!this._enabled) return [];
    const query = this._getQuery(terms);
    if (!query || query.length < 2) return [];

    // Avoid showing for pure URI scheme input.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\S+/.test(query)) return [];

    // Debug (visible in journal) to confirm provider is queried.
    // log(`Search Light web provider query: ${query}`);

    const results = [];
    const seen = new Set();
    const add = (q) => {
      const norm = String(q || '').trim();
      if (!norm) return;
      const key = norm.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      results.push(this._makeId(norm));
    };

    // Always show the direct query result first so the web option is visible
    // even when Brave suggestion API is unavailable.
    add(query);

    // Best-effort Brave suggestions (previews).
    try {
      const suggestions = await this._fetchSuggestions(query, cancellable);
      for (const s of suggestions) add(s);
    } catch (_e) {
      // ignore; direct result already added
    }

    return results.slice(0, 6);
  }

  async getSubsearchResultSet(_previousResults, terms, cancellable) {
    return this.getInitialResultSet(terms, cancellable);
  }

  filterResults(results, maxNumber) {
    return (results || []).slice(0, maxNumber);
  }

  async getResultMetas(ids, _cancellable) {
    return (ids || [])
      .map((id) => {
        const query = this._parseId(id);
        if (!query) return null;
        return {
          id,
          name: query,
          description: _('Search on Brave Search'),
          createIcon: (size) =>
            new St.Icon({
              gicon: new Gio.ThemedIcon({ name: 'web-browser-symbolic' }),
              icon_size: size,
            }),
        };
      })
      .filter(Boolean);
  }

  activateResult(result, terms, _timestamp) {
    const query = this._parseId(result) || this._getQuery(terms);
    if (!query) return;
    this._launchBraveSearch(query);
  }

  launchSearch(terms, _timestamp) {
    const query = this._getQuery(terms);
    if (!query) return;
    this._launchBraveSearch(query);
  }

  _launchBraveSearch(query) {
    const url = `https://search.brave.com/search?q=${encodeURIComponent(query)}`;

    // Defer launch to avoid crashing GNOME Shell during activation on GNOME 51.
    // Use xdg-open (respects system default browser) via subprocess; avoids
    // GAppInfo/launch-context calls inside the shell process.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
      try {
        Gio.Subprocess.new(['xdg-open', url], Gio.SubprocessFlags.NONE);
      } catch (e) {
        log(`Search Light: xdg-open failed: ${e}`);
        try {
          GLib.spawn_command_line_async(`xdg-open ${GLib.shell_quote(url)}`);
        } catch (e2) {
          log(`Search Light: xdg-open fallback failed: ${e2}`);
        }
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  destroy() {
    if (this._session) {
      try {
        this._session.abort();
      } catch (_e) {}
      this._session = null;
    }
  }
}
