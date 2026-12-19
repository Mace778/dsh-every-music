/**
 * dsh-every-music — client half (browser).
 *
 * Registers five surfaces, all driven by one shared player:
 *   1. `main` (key `music`)          — the player page: search, local library,
 *                                      now playing with lyrics.
 *   2. `sidebar.panellist`           — the music icon in the left rail.
 *   3. `sidebarRightTabs` + body     — the library manager in the RIGHT sidebar:
 *                                      playlists, favorites, local library.
 *   4. `settings.section`            — the plugin's settings page: quality,
 *                                      sources (.js import), local folders.
 *   5. `shell.overlay`               — the floating capsule at the bottom right
 *                                      with transport controls, current track,
 *                                      lyrics, quality and playback source.
 *
 * Everything talks to the host half over /dsh-every-music (see lib/index.js).
 */
window.__ModuleLoader__.load({
  id: 'dsh-every-music',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const {
      useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore, useContext, createContext,
    } = React;

    const NS = 'dsh-every-music';
    const PANEL_ID = 'music';
    const TAB_KIND = 'every-music-library';
    const TAB_ID = 'dsh-every-music/library';
    const CAPSULE_ID = 'dsh-every-music-capsule';
    const HEADER_ID = 'dsh-every-music-header';
    const SETTINGS_ID = 'every-music';

    // The page may be mounted under a path prefix (reverse proxies); keep every
    // request relative to the document's own base.
    const ROUTE = (() => {
      try {
        const url = new URL(document.baseURI);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          return url.pathname.replace(/\/+$/, '') + '/dsh-every-music';
        }
      } catch {
        /* file:// — fall through */
      }
      return '/dsh-every-music';
    })();

    // ------------------------------------------------------------------ http

    async function api(path, options = {}) {
      const init = { method: options.method || 'GET', credentials: 'same-origin' };
      if (options.body !== undefined) {
        init.headers = { 'content-type': 'application/json' };
        init.body = JSON.stringify(options.body);
      }
      const response = await fetch(ROUTE + path, init);
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!response.ok) {
        throw new Error((data && data.error) || `HTTP ${response.status}`);
      }
      return data || {};
    }

    // ----------------------------------------------------------------- store

    /** Minimal observable store; `useStore(selector)` is the React binding. */
    function createStore(initial) {
      let snapshot = initial;
      const listeners = new Set();
      return {
        get: () => snapshot,
        set(patch) {
          const next = typeof patch === 'function' ? patch(snapshot) : { ...snapshot, ...patch };
          if (next === snapshot) return;
          snapshot = next;
          for (const listener of [...listeners]) {
            try {
              listener();
            } catch (error) {
              console.error('[dsh-every-music] listener failed', error);
            }
          }
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }

    const LIBRARY_INITIAL = {
      favorites: [],
      playlists: [],
      local: [],
      localDirs: [],
      loading: false,
      error: '',
      scanning: false,
    };

    const library = createStore(LIBRARY_INITIAL);

    function useStore(store, selector) {
      return useSyncExternalStore(
        store.subscribe,
        () => (selector ? selector(store.get()) : store.get()),
        () => (selector ? selector(store.get()) : store.get()),
      );
    }

    async function refreshLibrary() {
      // Five surfaces can mount at once and each of them asks for the library
      // on mount, so the same three requests would be sent several times over.
      // One in-flight promise is shared instead.
      if (libraryRefresh) return libraryRefresh;
      library.set({ loading: true, error: '' });
      libraryRefresh = (async () => {
        try {
          const [favorites, playlists, local] = await Promise.all([
            api('/api/favorites'),
            api('/api/playlists'),
            api('/api/local/library'),
          ]);
          library.set({
            favorites: favorites.songs || [],
            playlists: playlists.playlists || [],
            local: local.tracks || [],
            localDirs: local.dirs || [],
            loading: false,
          });
        } catch (error) {
          library.set({ loading: false, error: error.message });
        } finally {
          libraryRefresh = null;
        }
      })();
      return libraryRefresh;
    }

    /** The in-flight library refresh, shared by every caller. */
    let libraryRefresh = null;

    // ---------------------------------------------------------------- status

    const statusStore = createStore({ ready: false, status: null, error: '' });

    /** The in-flight status refresh, shared by every caller. */
    let statusRefresh = null;

    async function refreshStatus() {
      if (statusRefresh) return statusRefresh;
      statusRefresh = (async () => {
        try {
          const status = await api('/api/status');
          statusStore.set({ ready: true, status, error: '' });
          return status;
        } catch (error) {
          statusStore.set({ ready: true, status: null, error: error.message });
          return null;
        } finally {
          statusRefresh = null;
        }
      })();
      return statusRefresh;
    }

    // ---------------------------------------------------------------- player

    const PLAYER_INITIAL = {
      current: null,
      queue: [],
      index: -1,
      playing: false,
      loading: false,
      position: 0,
      duration: 0,
      /** True while the element reports Infinity and we are showing the declared length. */
      durationPending: false,
      /** True while the element is resolving a seek; its time is stale then. */
      seeking: false, quality: '320k',
      /** `best` (highest available) or `custom` (the named `quality` tier). */
      qualityMode: 'best',
      effectiveQuality: '',
      scriptName: '',
      providerName: '',
      error: '',
      lyrics: [],
      lyricIndex: -1,
      /** The translated lyric line, when the platform supplied one. */
      lyricTranslation: '',
      /** The romanised lyric line, when the platform supplied one. */
      lyricRomanization: '',
      volume: 0.85,
      muted: false,
      liked: false,
      /** Playback order: `order` | `shuffle` | `repeat-one` | `repeat-all`. */
      mode: 'order',
      /** A-B loop: the two positions the loop is confined to, or null. */
      loopA: null,
      loopB: null,
    };

    const playerStore = createStore(PLAYER_INITIAL);

    /**
     * Which page of the music panel is showing.
     *
     * The capsule is a separate surface from the main panel, so it cannot
     * reach the panel's own `useState`. This store is the shared handle: the
     * panel follows it, and the capsule writes to it. It lives at module scope
     * because `PanelRoot` is a module-level function and cannot see anything
     * declared inside `apply`.
     */
    const panelNav = createStore({ tab: 'search', nonce: 0 });

    /**
     * Whether a conversation is the page on screen.
     *
     * The header player only exists inside a conversation, so the floating
     * capsule is hidden only while integration mode is on AND a conversation
     * is showing. Every other page (the music panel, settings) has no header
     * player, so the capsule stays there.
     */
    const conversationStore = createStore({ visible: false });
    let audio = null;

    /**
     * The position a seek is heading for, or null when no seek is in flight.
     *
     * A network-backed element reports its OLD time for a while after
     * `currentTime` is assigned, and the `seeking` event does not arrive before
     * the first of those stale `timeupdate`s. Relying on `seeking` alone let one
     * stale tick publish the pre-seek position, which is why dragging the slider
     * appeared to jump backwards even though the seek itself worked.
     *
     * So the target is recorded at commit time, and a `timeupdate` far from it
     * is ignored until the element actually arrives.
     */
    let seekTarget = null;
    let seekTargetAt = 0;

    /**
     * Report what the media element actually does, so a seek bug can be read
     * back instead of guessed at.
     *
     * A seek that "returns to 0" has several possible causes that look
     * identical from outside: the element rejecting the assignment, the URL
     * answering without Range support, or a state write overwriting the value.
     * These records separate them. Batched and fire-and-forget: a diagnostic
     * must never affect playback.
     */
    const diagQueue = [];
    let diagTimer = 0;
    function diag(kind, data) {
      // Diagnostics write a file on the host, so they only run when the user
      // asked for them. The setting arrives with the status; until it does,
      // the default is off.
      const settings = statusStore.get().status && statusStore.get().status.settings;
      if (!settings || settings.diagnostics !== true) return;
      diagQueue.push({ kind, ...data });
      if (diagTimer) return;
      diagTimer = setTimeout(() => {
        diagTimer = 0;
        const events = diagQueue.splice(0, diagQueue.length);
        api('/api/diag', { method: 'POST', body: { events } }).catch(() => {});
      }, 400);
    }

    function getAudio() {
      if (audio) return audio;
      audio = new Audio();
      audio.preload = 'auto';
      audio.addEventListener('timeupdate', () => {
        // Advance the lyric cursor here, not in a component: the capsule must keep
        // scrolling when the "now playing" page is unmounted, and the panel's own
        // effect used to be the only thing driving this index.
        const time = audio.currentTime || 0;
        const state = playerStore.get();
        const next = indexForTime(state.lyrics || [], time);
        // While the user drags a progress slider, the element still reports its
        // old position; publishing it would yank the thumb back under the finger.
        if (scrub.get().active) return;
        // A seek is in flight. The element keeps reporting the pre-seek time
        // until it has re-buffered, and `seeking` may not have fired yet, so the
        // target recorded at commit time is what decides: hold the published
        // position until the element agrees (or the seek is given up on).
        if (seekTarget !== null) {
          const arrived = Math.abs(time - seekTarget) < 1.5;
          const abandoned = Date.now() - seekTargetAt > 20000;
          if (!arrived && !abandoned) return;
          seekTarget = null;
        }
        if (playerStore.get().seeking) return;
        playerStore.set(next === state.lyricIndex
          ? { ...state, position: time }
          : { ...state, position: time, lyricIndex: next });
      });
      // The element's own seek lifecycle is the authoritative signal: while a seek
      // is in flight it reports the old time, and it clears this on `seeked`.
      audio.addEventListener('seeking', () => {
        diag('seeking', { t: audio.currentTime });
        playerStore.set({ seeking: true });
      });
      audio.addEventListener('seeked', () => {
        diag('seeked', { t: audio.currentTime });
        seekTarget = null;
        playerStore.set({ seeking: false });
      });
      audio.addEventListener('durationchange', () => {
        const raw = audio.duration;
        diag('durationchange', { raw: Number.isFinite(raw) ? raw : String(raw) });
        const state = playerStore.get();
        if (Number.isFinite(raw) && raw > 0) {
          playerStore.set({ duration: raw, durationPending: false });
          return;
        }
        // A streamed source can report `Infinity` until the whole resource is
        // known. Writing 0 there would collapse the progress bar to one second
        // and make every scrub land at 0:00, so fall back to the length the
        // search result declared and remember that the element has not agreed.
        const declared = Number(state.current && state.current.duration) || 0;
        if (declared > 0) playerStore.set({ duration: declared, durationPending: true });
      });
      audio.addEventListener('progress', () => {
        if (audio.buffered.length) {
          playerStore.set((state) => ({ ...state, buffered: audio.buffered.end(audio.buffered.length - 1) }));
        }
      });
      audio.addEventListener('play', () => playerStore.set({ playing: true }));
      audio.addEventListener('pause', () => playerStore.set({ playing: false }));
      audio.addEventListener('ended', () => {
        const state = playerStore.get();
        // A-B loop: when both ends are set, the track restarts at A instead of
        // moving on. This is checked before the playback mode, because a loop
        // is a deliberate region the user picked.
        const loopA = Number(state.loopA);
        const loopB = Number(state.loopB);
        if (Number.isFinite(loopA) && Number.isFinite(loopB) && loopB > loopA) {
          seek(loopA);
          getAudio().play().catch(() => {});
          return;
        }
        advance(1, 'ended');
      });
      audio.addEventListener('error', () => {
        const state = playerStore.get();
        if (!state.current) return;
        // `error` also fires for an aborted load, which happens routinely when a
        // new `src` replaces the old one. Only report a failure the element
        // actually has, and only while a load is still pending — otherwise a
        // stale abort would paint an error over a track that is playing fine.
        const mediaError = audio.error;
        if (!mediaError) return;
        if (!state.loading && state.playing) return;
        playerStore.set({
          loading: false,
          playing: false,
          error: '音频加载失败，试试切换音质或换一个音源',
        });
      });
      return audio;
    }

    /**
     * Quality tiers, best first.
     *
     * The picker's display order and the fallback ladder both derive from
     * this one list, so the two cannot drift apart. `spatial` is a surround
     * format rather than a size step: it sorts between flac and 320k for
     * display, but is the last resort when choosing a tier to request.
     */
    const QUALITY_TIERS = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit', 'flac', 'spatial', '320k', '192k', '128k'];
    /** The fallback ladder: the same tiers with `spatial` last. */
    const QUALITY_LADDER = [...QUALITY_TIERS.filter((tier) => tier !== 'spatial'), 'spatial'];

    function currentQualityFor(song, statusWrapper) {
      const state = playerStore.get();
      const snapshot = (statusWrapper && statusWrapper.status) || (statusStore.get() || {}).status;
      // The "最高" mode asks the host for whatever quality is highest; the
      // named tier only applies when the user chose a custom one.
      const settings = (snapshot && snapshot.settings) || {};
      if ((settings.qualityMode || 'best') !== 'custom') return 'best';
      const platform = snapshot
        ? (snapshot.platforms || []).find((p) => p.key === song.source)
        : null;
      const offered = (platform && platform.qualitys) || song.qualitys || [];
      if (!offered.length) return state.quality;
      if (offered.includes(state.quality)) return state.quality;
      // The fallback ladder follows the host's own quality order, best first,
      // so a track that cannot play the preferred tier still gets the best one
      // it actually offers. The list matches QUALITY_ORDER in lib/sandbox.js.
      for (const quality of QUALITY_LADDER) {
        if (offered.includes(quality)) return quality;
      }
      return offered[0];
    }

    function formatTime(seconds) {
      const value = Number(seconds) || 0;
      const total = Math.max(0, Math.floor(value));
      return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
    }

    // ------------------------------------------------------------------ lrc

    const LRC_LINE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;

    /**
     * Split one lyric line into word runs when the source supplied them.
     *
     * KuGou's KRC (and Luoxue's `lxlyric`) writes `<offset,duration>` before each
     * run, offset relative to the line start. Without these the line is returned
     * as a single run so both shapes render through one code path.
     */
    const WORD_RUN = /<(\d+),(\d+)>/g;

    /**
     * Split one timed line into per-word runs.
     *
     * KRC marks every glyph, including spaces and punctuation, which produces a
     * run per character. Painting that as karaoke looks broken: the active "word"
     * is a single letter and the highlight flickers across punctuation. Adjacent
     * runs are therefore merged into words — a boundary is a whitespace run or
     * punctuation — and punctuation is attached to the word before it.
     *
     * @param {string} content line text with `<offset,duration>` markers
     * @param {number} lineStart line start time in seconds
     * @returns {Array<{time:number,text:string}>} word runs
     */
    function parseWordRuns(content, lineStart) {
      const markers = [];
      WORD_RUN.lastIndex = 0;
      let m;
      while ((m = WORD_RUN.exec(content)) !== null) {
        markers.push({ index: m.index, end: WORD_RUN.lastIndex, offset: Number(m[1]) });
      }
      if (!markers.length) return [{ time: lineStart, text: content }];

      const glyphs = [];
      for (let i = 0; i < markers.length; i += 1) {
        const from = markers[i].end;
        const to = i + 1 < markers.length ? markers[i + 1].index : content.length;
        const text = content.slice(from, to);
        if (!text) continue;
        glyphs.push({ time: lineStart + markers[i].offset / 1000, text });
      }
      if (!glyphs.length) return [{ time: lineStart, text: content.replace(WORD_RUN, '') }];

      const isBlank = (text) => text.trim().length === 0;
      const isPunctOnly = (text) => /^[!-/:-@\[-\`{-~\u3000-\u303f\uff00-\uffef]+$/.test(text.trim());

      const cleaned = [];
      for (const glyph of glyphs) {
        if (isBlank(glyph.text)) {
          // A space closes the current word; the next glyph opens a new one.
          if (cleaned.length) cleaned[cleaned.length - 1].closed = true;
          continue;
        }
        const previous = cleaned[cleaned.length - 1];
        if (!previous || previous.closed) {
          cleaned.push({ time: glyph.time, text: glyph.text, closed: false });
          continue;
        }
        // Punctuation rides along with the word it follows.
        previous.text += glyph.text;
        if (isPunctOnly(glyph.text)) previous.closed = true;
      }
      const words = cleaned.map(({ time, text }) => ({ time, text }));
      return words.length ? words : [{ time: lineStart, text: content.replace(WORD_RUN, '') }];
    }

    function parseLrc(text) {
      const rows = [];
      if (!text) return rows;
      for (const raw of String(text).split(/\r?\n/)) {
        LRC_LINE.lastIndex = 0;
        const stamps = [];
        let match;
        while ((match = LRC_LINE.exec(raw)) !== null) {
          const minutes = Number(match[1]);
          const seconds = Number(match[2]);
          const fraction = match[3] ? Number(`0.${match[3].padEnd(3, '0')}`) : 0;
          stamps.push(minutes * 60 + seconds + fraction);
        }
        const rawContent = raw.replace(/\[[^\]]*\]/g, '');
        const content = rawContent.replace(WORD_RUN, '').trim();
        if (!stamps.length) continue;
        const hasWords = /<\d+,\d+>/.test(rawContent);
        for (const time of stamps) {
          rows.push({
            time,
            text: content,
            words: hasWords ? parseWordRuns(rawContent, time) : null,
          });
        }
      }
      rows.sort((a, b) => a.time - b.time);
      return rows;
    }

    function indexForTime(rows, time) {
      let low = 0;
      let high = rows.length - 1;
      let found = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (rows[mid].time <= time + 0.15) {
          found = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return found;
    }

    /**
     * The translated or romanised line that belongs at `time`.
     *
     * The translation is a separate timed list, so it needs its own cursor.
     * When it has no line at that moment (a platform sometimes translates only
     * some lines) the previous line is kept, which reads better than a blank.
     *
     * @param {Array<{time:number,text:string}>|string} rows the parsed lines
     * @param {number} time the playback position
     * @returns {string} the line to show
 */
    function lineAt(rows, time) {
      if (!rows || rows === '' || !Array.isArray(rows) || rows.length === 0) return '';
      const index = indexForTime(rows, time);
      if (index < 0) return '';
      const row = rows[index];
      return row && row.text ? row.text : '';
    }

    let lyricRequest = 0;
    async function loadLyrics(song) {
      if (!song) {
        playerStore.set({ lyrics: [], lyricIndex: -1, lyricTranslation: '', lyricRomanization: '' });
        return;
      }
      if (song.source === 'local') {
        playerStore.set({ lyrics: [], lyricIndex: -1, lyricTranslation: '', lyricRomanization: '' });
        return;
      }
      const token = ++lyricRequest;
      try {
        const data = await api('/api/lyric', { method: 'POST', body: { song } });
        if (token !== lyricRequest) return;
        // Prefer the word-timed variant: it carries the same text plus per-run timing.
        const rows = parseLrc(data.lxlyric || data.lyric);
        // The host already returns the translated and romanised lines when the
        // platform provides them (NetEase and QQ for translations, Kugou for
        // both). They are parsed with the same reader so they can be shown
        // line by line, in step with the original.
        const translationRows = parseLrc(data.tlyric || '');
        const romanizationRows = parseLrc(data.rlyric || '');
        playerStore.set({
          lyrics: rows,
          lyricIndex: rows.length ? 0 : -1,
          lyricText: data.lyric || '',
          lyricTranslation: translationRows.length ? translationRows : '',
          lyricRomanization: romanizationRows.length ? romanizationRows : '',
        });
      } catch {
        if (token !== lyricRequest) return;
        playerStore.set({ lyrics: [], lyricIndex: -1, lyricTranslation: '', lyricRomanization: '' });
      }
    }

    // -------------------------------------------------------------- playback

    function applyLiked(song) {
      const favorites = library.get().favorites;
      playerStore.set({ liked: Boolean(song && favorites.some((row) => row.id === song.id)) });
    }

    /**
     * Increases whenever a play is requested. A resolved /api/play response is
     * only applied while its token is still current, so clicking song B while A
     * is still resolving cannot make A's URL replace B's.
     */
    let playToken = 0;

    async function playSong(song, queue, index) {
      if (!song) return;
      const token = ++playToken;
      // One progress entry per attempt: it shows the resolve, then the cache
      // download, and is removed whatever the outcome.
      const taskId = `play:${token}`;
      taskStart(taskId, `加载：${song.name || '曲目'}`);
      // A superseded attempt's bar would linger until its request settles;
      // remove it now that this one owns the slot.
      taskStore.set((entry) => ({
        tasks: entry.tasks.filter((task) => task.id === taskId
          || !(task.id.startsWith('play:') || task.id.startsWith('quality:'))),
      }));
      let stopCacheWatch = () => {};
      const quality = currentQualityFor(song, statusStore.get());
      const nextQueue = Array.isArray(queue) && queue.length ? queue : [song];
      const nextIndex = Number.isInteger(index) ? index : Math.max(0, nextQueue.findIndex((row) => row.id === song.id));
      // Only the loading flag changes now: the capsule and the now-playing
      // views keep showing the previous song until the new one is loaded.
      // Its metadata is not readable until the cache download finishes, so
      // flipping `current` early would display a track that is not playing.
      playerStore.set({ loading: true, error: '' });
      try {
        const result = await api('/api/play', {
          method: 'POST',
          body: { song, quality, alternatives: song.alternatives || [] },
        });
        // A newer request superseded this one: drop the answer.
        if (token !== playToken) return;
        // First play of a track: the host downloads it into its cache while
        // the media element waits, so follow that with a real percentage.
        if (result.mediaKey && !result.cached) {
          taskUpdate(taskId, { label: `缓存：${song.name || '曲目'}`, percent: 0 });
          stopCacheWatch = watchCacheProgress(result.mediaKey, taskId);
        }
        const element = getAudio();
        const blob = await attachResolvedAudio(element, result, token);
        stopCacheWatch();
        if (!blob) return;
        element.volume = playerStore.get().muted ? 0 : playerStore.get().volume;
        await element.play().catch(() => {});
        // The host may have switched platforms when this one refused; show the
        // track that is actually playing, and say where it came from.
        const playing = result.song || song;
        // A seek guard left over from the previous track would suppress the new
        // track's progress until it expired: clear it with the rest of the state.
        seekTarget = null;
        playerStore.set({
          loading: false,
          current: playing,
          queue: nextQueue,
          index: nextIndex,
          position: 0,
          // Seed the length from the search result: the element may report
          // Infinity for a while on a streamed source, and a 0 here would make the
          // progress bar unusable until metadata settles.
          duration: Number(playing.duration) || 0,
          durationPending: true,
          // A new track starts with no seek in flight and no pending jump.
          seeking: false,
          lyrics: [],
          lyricIndex: -1,
          lyricTranslation: '',
          lyricRomanization: '',
          effectiveQuality: result.quality || quality,
          scriptName: result.sourceName || (result.stream === 'local' ? '本地文件' : ''),
          providerName: providerLabel(playing.source),
          switchedFrom: result.switchedFrom || null,
          error: '',
        });
        applyLiked(playing);
        loadLyrics(playing);
      } catch (error) {
        // Same guard as the success path: a superseded failure must not paint an
        // error over the track the user actually asked for.
        if (token !== playToken) return;
        // The previous song is still the one on screen, and it may still be
        // playing: leave `playing` alone and only report the failure.
        playerStore.set({ loading: false, error: error.message });
      } finally {
        stopCacheWatch();
        taskEnd(taskId);
      }
    }

    function providerLabel(source, statusWrapper) {
      const wrapper = statusWrapper || statusStore.get();
      const status = wrapper && wrapper.status;
      if (!status) return source === 'local' ? '本地文件' : String(source || '').toUpperCase();
      const platform = (status.platforms || []).find((p) => p.key === source);
      if (platform) return platform.name;
      const search = (status.searchPlatforms || []).find((p) => p.key === source);
      if (search) return search.name;
      if (source === 'local') return '本地文件';
      return String(source || '').toUpperCase();
    }

    function playAt(index) {
      const state = playerStore.get();
      const song = state.queue[index];
      if (!song) return;
      playSong(song, state.queue, index);
    }

    function togglePlay() {
      const state = playerStore.get();
      if (!state.current) {
        const queue = state.queue.length ? state.queue : library.get().favorites;
        if (queue.length) playSong(queue[0], queue, 0);
        return;
      }
      const element = getAudio();
      if (state.playing) element.pause();
      else element.play().catch(() => {});
    }

    function nextTrack() {
      advance(1, 'manual');
    }

    function prevTrack() {
      const state = playerStore.get();
      if (state.position > 3 || state.index <= 0) {
        getAudio().currentTime = 0;
        return;
      }
      advance(-1, 'manual');
    }

    /**
     * Move to another track in the queue, honouring the playback mode.
     *
     * The four modes differ only in which index they pick:
     *  - `order` walks the queue forward, wrapping at the end;
     *  - `shuffle` picks a random other track, avoiding the immediate repeat;
     *  - `repeat-one` stays on the current track;
     *  - `repeat-all` is `order` with the wrap-around kept.
     *
     * A manual skip ignores `repeat-one`: that mode is about what happens when
     * a track *ends*, and a user pressing "next" means "something else".
     *
     * @param {number} direction `1` for forward, `-1` for backward
     * @param {'manual'|'ended'} cause who asked for the move
     */
    function advance(direction, cause) {
      const state = playerStore.get();
      const queue = state.queue || [];
      if (queue.length === 0) return;
      if (cause === 'ended' && state.mode === 'repeat-one') {
        const element = getAudio();
        element.currentTime = 0;
        element.play().catch(() => {});
        return;
      }
      if (state.mode === 'shuffle') {
        if (queue.length === 1) {
          playAt(0);
          return;
        }
        let target = state.index;
        // Avoid replaying the same track twice in a row, which reads as a
        // stuck player rather than a shuffle.
        while (target === state.index) target = Math.floor(Math.random() * queue.length);
        playAt(target);
        return;
      }
      const next = state.index + direction;
      if (next < 0) {
        playAt(queue.length - 1);
        return;
      }
      if (next >= queue.length) {
        // The end of the queue in `order` mode stops; `repeat-all` wraps.
        if (state.mode === 'repeat-all' || cause === 'manual') playAt(0);
        return;
      }
      playAt(next);
    }

    /** Cycle the playback mode through the four orders. */
    function cycleMode() {
      const modes = ['order', 'shuffle', 'repeat-one', 'repeat-all'];
      const state = playerStore.get();
      const index = modes.indexOf(state.mode);
      const mode = modes[(index + 1) % modes.length];
      playerStore.set({ mode });
      api('/api/settings', { method: 'POST', body: { settings: { playMode: mode } } }).catch(() => {});
      return mode;
    }

    /** The label a mode button shows. */
    function modeLabel(mode) {
      switch (mode) {
        case 'shuffle': return '随机';
        case 'repeat-one': return '单曲';
        case 'repeat-all': return '列表循环';
        default: return '顺序';
      }
    }

    /** The glyph a mode button shows. */
    function modeIcon(mode) {
      switch (mode) {
        case 'shuffle': return 'shuffle';
        case 'repeat-one': return 'repeatOne';
        case 'repeat-all': return 'repeatAll';
        default: return 'order';
      }
    }

    /**
     * Keyboard shortcuts, scoped to the plugin's own surfaces.
     *
     * The listener is attached to the panel and capsule roots rather than to
     * `document`: a document-level Space handler would steal the key from the
     * chat composer, which is the one field in this app where Space must
     * always mean "a literal space".
     *
     * Space toggles playback, the arrow keys change track. Anything focused
     * that has its own meaning for those keys — a text field, a button, the
     * progress slider — keeps it.
     */
    function handleMusicKey(event) {
      const target = event.target;
      if (target) {
        const tag = String(target.tagName || '').toLowerCase();
        // Text fields, selects, and contenteditable areas own the keyboard.
        if (tag === 'input' || tag === 'textarea' || tag === 'select'
          || tag === 'button' || tag === 'a' || target.isContentEditable === true) return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const state = playerStore.get();
      if (event.code === 'Space' || event.key === ' ') {
        event.preventDefault();
        if (state.current) togglePlay();
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        nextTrack();
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        prevTrack();
      }
    }

    /**
     * Set the playback position on a freshly-assigned `src`.
     *
     * A media element drops a `currentTime` write that happens before its
     * metadata is known, which is exactly the state right after `src = url`.
     * Writing it eagerly therefore silently restarts the track at 0 — the
     * "quality switch / scrub jumps back to the beginning" bug. Wait for
     * `loadedmetadata` (or apply immediately when metadata is already there).
     */
    function seekWhenReady(element, time) {
      const target = Math.max(0, Number(time) || 0);
      if (!target) return;
      // A quality switch replaces `src`, so the element reports the new
      // stream's position (usually 0) until the restore lands. Guard it the
      // same way as a scrub, or the bar jumps to the start of the track.
      seekTarget = target;
      seekTargetAt = Date.now();
      if (element.readyState >= 1 && Number.isFinite(element.duration)) {
        try { element.currentTime = target; } catch { /* element detached */ }
        return;
      }
      const apply = () => {
        element.removeEventListener('loadedmetadata', apply);
        try { element.currentTime = target; } catch { /* element detached */ }
      };
      element.addEventListener('loadedmetadata', apply, { once: true });
    }

    /**
     * Scrub state for the progress sliders.
     *
     * Writing \`currentTime\` on every \`input\` event fights the element: each
     * write is asynchronous, so the value read back is still the old position and
     * the controlled slider snaps back — which reads as "the track restarted".
     * Instead the drag is tracked locally (\`scrubbing\`) so the slider follows the
     * pointer, and the seek is committed once on release.
     */
    const scrub = createStore({ active: false, value: 0 });


    /** Follow the pointer while dragging; does not touch the media element. */
    function beginScrub(time) {
      if (!Number.isFinite(time)) return;
      scrub.set({ active: true, value: Math.max(0, time) });
    }

    /**
     * Commit the seek and let the element drive \`position\` again.
     *
     * The target always comes from the scrub store, never from the DOM input.
     * The slider is controlled, so once \`scrub.active\` is cleared the next
     * render writes the *old* playback position back into the element's value.
     * A release handler that then reads \`event.currentTarget.value\` picks up
     * that stale value and seeks to it — which is exactly the "the bar stays
     * where I dropped it but the audio starts over" symptom.
     *
     * @param {number} [time] explicit target; defaults to the dragged value
     */
    function commitScrub(time) {
      const element = getAudio();
      const dragged = scrub.get().value;
      const target = Math.max(0, Number.isFinite(time) ? time : dragged);
      diag('commitScrub', {
        arg: Number.isFinite(time) ? time : null,
        dragged,
        target,
        before: element.currentTime,
        src: String(element.src || '').slice(0, 60),
        readyState: element.readyState,
        seekable: element.seekable && element.seekable.length ? element.seekable.end(0) : null,
        duration: Number.isFinite(element.duration) ? element.duration : String(element.duration),
      });
      scrub.set({ active: false, value: target });
      if (!element.src) return;
      // Record the target BEFORE assigning currentTime: the element starts
      // emitting stale timeupdates immediately, and they must be recognised as
      // stale rather than published.
      seekTarget = target;
      seekTargetAt = Date.now();
      try {
        element.currentTime = target;
        diag('afterAssign', { target, actual: element.currentTime });
      } catch {
        diag('assignFailed', { target, message: 'currentTime assignment threw' });
        /* a detached element cannot seek */
      }
      playerStore.set({ position: target });
    }

    /**
     * Jump straight to a position (a lyric line click, for example).
     *
     * This is a deliberate jump, not a gesture: it must land even while no
     * slider is being dragged, and the value has to survive the \`timeupdate\`
     * that fires before the element has actually moved. So the target is
     * recorded and re-asserted once, rather than relying on the immediate read.
     */
    function seek(time) {
      const element = getAudio();
      const target = Math.max(0, Number(time) || 0);
      if (!element.src) return;
      scrub.set({ active: false, value: target });
      // Same guard as the slider: the element reports its old time for a while,
      // so the target has to be on record before the first stale tick arrives.
      seekTarget = target;
      seekTargetAt = Date.now();
      try {
        element.currentTime = target;
      } catch {
        /* a detached element cannot seek */
      }
      playerStore.set({ position: target });
    }

    function setVolume(value) {
      const volume = Math.min(1, Math.max(0, value));
      const element = getAudio();
      element.volume = volume;
      element.muted = false;
      playerStore.set({ volume, muted: false });
      api('/api/settings', { method: 'POST', body: { settings: { volume } } }).catch(() => {});
    }

    async function changeQuality(quality) {
      const state = playerStore.get();
      // A quality switch resolves a new URL asynchronously. Without this
      // guard a slow first switch could land after a fast second one and
      // replace its `src`, so the player would end up on the earlier quality.
      const token = ++playToken;
      // 'best' is a mode, not a tier: the named tier is kept for the custom
      // mode but not used while "最高" is selected.
      const mode = quality === 'best' ? 'best' : 'custom';
      const named = quality === 'best' ? state.quality : quality;
      playerStore.set({ quality: named, qualityMode: mode });
      api('/api/settings', { method: 'POST', body: { settings: { quality: named, qualityMode: mode } } }).catch(() => {});
      if (!state.current || state.current.source === 'local') return;
      const song = state.current;
      const wasPlaying = state.playing;
      const at = state.position;
      const taskId = `quality:${token}`;
      taskStart(taskId, `切换音质：${song.name || '曲目'}`);
      // A superseded attempt's bar would linger until its request settles;
      // remove it now that this one owns the slot.
      taskStore.set((entry) => ({
        tasks: entry.tasks.filter((task) => task.id === taskId
          || !(task.id.startsWith('play:') || task.id.startsWith('quality:'))),
      }));
      let stopCacheWatch = () => {};
      try {
        const result = await api('/api/play', { method: 'POST', body: { song, quality } });
        if (token !== playToken) return;
        // The new tier may not be cached yet; follow its download like the
        // first play does.
        if (result.mediaKey && !result.cached) {
          taskUpdate(taskId, { label: `缓存：${song.name || '曲目'}`, percent: 0 });
          stopCacheWatch = watchCacheProgress(result.mediaKey, taskId);
        }
        const element = getAudio();
        const blob = await attachResolvedAudio(element, result, token);
        stopCacheWatch();
        if (!blob) return;
        seekWhenReady(element, at);
        if (wasPlaying) await element.play().catch(() => {});
        playerStore.set({
          effectiveQuality: result.quality || quality,
          scriptName: result.sourceName || '',
          providerName: providerLabel(song.source),
          error: '',
        });
      } catch (error) {
        if (token !== playToken) return;
        playerStore.set({ error: `切换音质失败：${error.message}` });
      } finally {
        stopCacheWatch();
        taskEnd(taskId);
      }
    }

    async function toggleFavorite(song) {
      const target = song || playerStore.get().current;
      if (!target) return;
      const favorites = library.get().favorites;
      const exists = favorites.some((row) => row.id === target.id);
      try {
        if (exists) await api('/api/favorites', { method: 'DELETE', body: { id: target.id } });
        else await api('/api/favorites', { method: 'POST', body: { song: target } });
        await refreshLibrary();
        applyLiked(playerStore.get().current);
      } catch (error) {
        // A silent failure leaves the heart looking like it worked. Say so.
        console.error('[dsh-every-music] favorite failed', error);
        playerStore.set({ error: `${exists ? '取消收藏' : '收藏'}失败：${error.message}` });
      }
    }

    /**
     * A short message shown above everything (download results, errors).
     *
     * It is a store rather than component state because the action that
     * produces it can happen on any surface and the message must still be
     * visible when that surface is not.
     */
    const noticeStore = createStore({ text: '', kind: 'info' });
    let noticeTimer = 0;
    function notify(text, kind = 'info') {
      noticeStore.set({ text, kind });
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        noticeTimer = 0;
        noticeStore.set({ text: '', kind: 'info' });
      }, 5000);
    }

    /** Ids of tracks with a download in flight, so a double click does not repeat it. */
    const downloadBusy = createStore({ ids: [] });

    /**
     * Long-running operations shown with a progress bar.
     *
     * `percent` is null while the total is unknown; the bar is then painted as
     * an indeterminate one rather than frozen at zero.
     */
    const taskStore = createStore({ tasks: [] });
    function taskStart(id, label) {
      taskStore.set((state) => ({
        tasks: [...state.tasks.filter((task) => task.id !== id), { id, label, percent: null }],
      }));
    }
    function taskUpdate(id, patch) {
      taskStore.set((state) => ({
        tasks: state.tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)),
      }));
    }
    function taskEnd(id) {
      taskStore.set((state) => ({ tasks: state.tasks.filter((task) => task.id !== id) }));
    }
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    /**
     * Follow the host's playback cache for one media key.
     *
     * The media element's first request triggers the host to download the
     * whole track before it answers, so the bar would otherwise sit empty for
     * the whole wait. Returns a stop function.
     */
    function watchCacheProgress(mediaKey, taskId) {
      if (!mediaKey) return () => {};
      let stopped = false;
      let timer = 0;
      const tick = async () => {
        if (stopped) return;
        try {
          const entry = await api(`/api/progress?key=${encodeURIComponent(mediaKey)}`);
          if (stopped) return;
          if (entry && entry.status === 'running' && typeof entry.percent === 'number') {
            taskUpdate(taskId, { percent: entry.percent });
          } else if (entry && entry.status === 'done') {
            taskUpdate(taskId, { percent: 100 });
          }
        } catch {
          /* progress is best-effort; it must never break playback */
        }
        if (!stopped) timer = setTimeout(tick, 400);
      };
      timer = setTimeout(tick, 150);
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    }

    /** Poll a named host job until it ends; resolves its result or throws. */
    async function waitJob(jobId, onProgress) {
      for (;;) {
        await sleep(350);
        const job = await api(`/api/progress?id=${encodeURIComponent(jobId)}`);
        if (onProgress) onProgress(job);
        if (job && job.status === 'done') return job.result || {};
        if (job && job.status === 'error') throw new Error(job.error || '操作失败');
      }
    }

    /**
     * Save one track as a file.
     *
     * The host resolves the same URL playback uses and writes the audio to the
     * download directory, so the file is the same audio the player streams.
     *
     * @param {object} song the track to save
     */
    async function downloadSong(song) {
      if (!song) return;
      const id = song.id || `${song.source}:${song.songmid}`;
      const busy = downloadBusy.get().ids || [];
      if (busy.includes(id)) return;
      downloadBusy.set({ ids: [...busy, id] });
      const taskId = `download:${id}`;
      taskStart(taskId, `下载：${song.name || '曲目'}`);
      try {
        const started = await api('/api/download', {
          method: 'POST',
          body: { song, quality: currentQualityFor(song) },
        });
        if (!started || !started.jobId) throw new Error('下载任务没有启动');
        const result = await waitJob(started.jobId, (job) => {
          if (job && typeof job.percent === 'number') taskUpdate(taskId, { percent: job.percent });
        });
        // When the preferred directory is denied by the OS the host saves the
        // file elsewhere and reports it; say so instead of pretending it was
        // the configured place.
        notify(result.fellBack
          ? `已下载：${result.name}（下载目录不可写，已保存到 ${result.dir}）`
          : `已下载：${result.name}（${result.dir}）`, 'ok');
      } catch (error) {
        notify(`下载失败：${error.message}`, 'error');
      } finally {
        taskEnd(taskId);
        const left = (downloadBusy.get().ids || []).filter((row) => row !== id);
        downloadBusy.set({ ids: left });
      }
    }

    async function addToPlaylist(playlistId, song) {
      const target = song || playerStore.get().current;
      if (!target) return;
      await api('/api/playlists/add', { method: 'POST', body: { id: playlistId, song: target } });
      await refreshLibrary();
    }

    // Wire library changes back into the "liked" flag of the current track.
    library.subscribe(() => applyLiked(playerStore.get().current));

    // ----------------------------------------------------------------- icons

    const ICON_PATHS = {
      play: ['M8 5.14v13.72L19 12z'],
      pause: ['M7 5h4v14H7z', 'M13 5h4v14h-4z'],
      next: ['M6 18l8.5-6L6 6z', 'M16 6h2v12h-2z'],
      prev: ['M18 6l-8.5 6 8.5 6z', 'M6 6h2v12H6z'],
      search: ['M10 4a6 6 0 104.472 10.004l4.262 4.262 1.414-1.414-4.262-4.262A6 6 0 0010 4zm0 2a4 4 0 110 8 4 4 0 010-8z'],
      folder: ['M3 6a2 2 0 012-2h4l2 2h8a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2z'],
      heart: ['M12 20.3l-1.1-1C6 14.9 3 12.2 3 8.9 3 6.1 5.1 4 7.8 4c1.6 0 3.1.7 4.2 2 1.1-1.3 2.6-2 4.2-2C18.9 4 21 6.1 21 8.9c0 3.3-3 6-7.9 10.4z'],
      heartOutline: ['M12 20.3l-1.1-1C6 14.9 3 12.2 3 8.9 3 6.1 5.1 4 7.8 4c1.6 0 3.1.7 4.2 2 1.1-1.3 2.6-2 4.2-2C18.9 4 21 6.1 21 8.9c0 3.3-3 6-7.9 10.4zM7.8 6C6.2 6 5 7.3 5 8.9c0 2.3 2.4 4.5 7 8.4 4.6-3.9 7-6.1 7-8.4 0-1.6-1.2-2.9-2.8-2.9-1.1 0-2.2.6-3 1.8l-1.2 1.6-1.2-1.6C10 6.6 8.9 6 7.8 6z'],
      list: ['M4 6h16v2H4z', 'M4 11h16v2H4z', 'M4 16h10v2H4z'],
      music: ['M9 19a3 3 0 103-3V7l7-2v9a3 3 0 103 3V3l-13 4z'],
      settings: ['M12 8a4 4 0 100 8 4 4 0 000-8zm0 2a2 2 0 110 4 2 2 0 010-4z', 'M19.4 13a7.6 7.6 0 000-2l2-1.5-2-3.4-2.3 1a7.6 7.6 0 00-1.7-1L15 3.6h-6l-.4 2.5a7.6 7.6 0 00-1.7 1l-2.3-1-2 3.4L4.6 11a7.6 7.6 0 000 2L2.6 14.5l2 3.4 2.3-1c.5.4 1.1.8 1.7 1l.4 2.5h6l.4-2.5c.6-.2 1.2-.6 1.7-1l2.3 1 2-3.4z'],
      close: ['M6.4 4.9L4.9 6.4 10.5 12l-5.6 5.6 1.5 1.5L12 13.5l5.6 5.6 1.5-1.5L13.5 12l5.6-5.6-1.5-1.5L12 10.5z'],
      plus: ['M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z'],
      trash: ['M9 3h6l1 2h4v2H4V5h4zM6 8h12l-1 12H7z'],
      edit: ['M4 17.2V20h2.8L18 8.8 15.2 6z', 'M16.9 3.3l3.8 3.8-1.9 1.9-3.8-3.8z'],
      refresh: ['M12 5V2L8 6l4 4V7a5 5 0 11-5 5H5a7 7 0 107-7z'],
      upload: ['M12 3l5 5h-3v6h-4V8H7z', 'M5 18h14v2H5z'],
      volume: ['M4 9h4l5-4v14l-5-4H4z', 'M16 8.5a4.5 4.5 0 010 7', 'M18.5 6a8 8 0 010 12'],
      chevronDown: ['M6 9l6 6 6-6z'],
      chevronUp: ['M6 15l6-6 6 6z'],
      library: ['M4 5h3v14H4z', 'M9 5h3v14H9z', 'M14.5 6.2l3 .8-3.4 12.6-3-.8z'],
      expand: ['M4 4h6v2H6v4H4zM14 4h6v6h-2V6h-4zM4 14h2v4h4v2H4zM18 14h2v6h-6v-2h4z'],
      disc: ['M12 3a9 9 0 100 18 9 9 0 000-18zm0 6a3 3 0 110 6 3 3 0 010-6z'],
      source: ['M4 6h16v3H4z', 'M4 11h16v3H4z', 'M4 16h10v3H4z'],
      check: ['M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z'],
      // Playback-order glyphs. `order` is the plain list arrow; the other
      // three are the conventional shuffle / repeat marks.
      order: ['M3 6h13l-2-2 1.4-1.4L20 7l-4.6 4.4L14 10l2-2H3z', 'M3 11h13l-2-2 1.4-1.4L20 12l-4.6 4.4L14 15l2-2H3z', 'M3 16h10v2H3z'],
      shuffle: ['M17 3l4 4-4 4V8h-2.2l-3 3-1.4-1.4L13.8 6H17z', 'M3 6h4.2l9.8 12H21v-3l4 4-4 4v-3h-4.2L7 8H3z'],
      repeatOne: ['M7 7h10v3l4-4-4-4v3H5v6h2z', 'M17 17H7v-3l-4 4 4 4v-3h12v-6h-2z', 'M11.5 10.5h1v5h-1z'],
      repeatAll: ['M7 7h10v3l4-4-4-4v3H5v6h2z', 'M17 17H7v-3l-4 4 4 4v-3h12v-6h-2z'],
      // Download: an arrow into a tray.
      download: ['M11 4h2v7.2l2.6-2.6 1.4 1.4L12 15l-5-5 1.4-1.4L11 11.2z', 'M5 18h14v2H5z'],
    };

    function Icon({ name, size = 18, style, className }) {
      const paths = ICON_PATHS[name] || ICON_PATHS.music;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'currentColor',
        'aria-hidden': 'true',
        className,
        style: { display: 'block', flex: 'none', ...style },
      }, paths.map((d, index) => h('path', { key: index, d })));
    }

    // ------------------------------------------------------------------- css

    const CSS = `
.em-root{--em-radius:14px;--em-radius-sm:10px;
  /* This DSH build maps --dsw-alias-brand-primary to a near-black/white neutral,
     not to an accent. The real accent is the "new color" alias; fall back to its
     light-mode value so the surface still reads correctly without the theme. */
  --em-accent:var(--dsw-alias-brand-primary-new-color,#4176e6);
  --em-on-accent:var(--dsw-alias-label-primary-foreground,#ffffff);
  --em-bg:var(--dsw-alias-bg-base,#0e1015);--em-layer:var(--dsw-alias-bg-layer-1,#161922);
  --em-layer2:var(--dsw-alias-bg-layer-2,#1d212c);--em-line:var(--dsw-alias-border-l1,rgba(255,255,255,.09));
  --em-line2:var(--dsw-alias-border-l2,rgba(255,255,255,.16));
  --em-text:var(--dsw-alias-label-primary,#eef1f7);--em-dim:var(--dsw-alias-label-secondary,#98a2b8);
  color:var(--em-text);font-size:13px;line-height:1.55;-webkit-font-smoothing:antialiased}
.em-root *{box-sizing:border-box}
.em-root ::selection{background:color-mix(in srgb,var(--em-accent) 32%,transparent)}
.em-row{display:flex;align-items:center;gap:8px;min-width:0}
.em-col{display:flex;flex-direction:column;min-width:0}
.em-scroll{overflow:auto;scrollbar-width:thin}
.em-scroll::-webkit-scrollbar{width:8px;height:8px}
.em-scroll::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--em-text) 18%,transparent);border-radius:8px}
/* The lyric list follows the playing line by itself, so a scrollbar that
   surfaces on every auto-scroll is just noise. It stays scrollable. */
.em-lyrics{scrollbar-width:none;-ms-overflow-style:none}
.em-lyrics::-webkit-scrollbar{display:none;width:0;height:0}
.em-btn{appearance:none;border:1px solid var(--em-line);background:transparent;color:inherit;cursor:pointer;
  border-radius:10px;padding:6px 10px;font:inherit;display:inline-flex;align-items:center;gap:6px;
  white-space:nowrap;flex:none;
  transition:background .16s ease,border-color .16s ease,transform .16s ease,color .16s ease}
.em-btn:hover{background:color-mix(in srgb,var(--em-text) 8%,transparent);border-color:var(--em-line2)}
.em-btn:active{transform:scale(.97)}
.em-btn[data-variant=primary]{background:var(--em-accent);border-color:transparent;color:var(--em-on-accent)}
.em-btn[data-variant=primary]:hover{background:color-mix(in srgb,var(--em-accent) 88%,#000);border-color:transparent}
.em-btn[data-variant=ghost]{border-color:transparent;padding:5px 7px}
.em-btn[data-variant=ghost]:hover{background:color-mix(in srgb,var(--em-text) 9%,transparent)}
.em-btn[data-variant=danger]{color:var(--dsw-alias-state-error-primary,#ff6b6b)}
.em-btn:disabled{opacity:.45;cursor:not-allowed}
.em-iconbtn{appearance:none;border:none;background:transparent;color:inherit;cursor:pointer;border-radius:999px;
  width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;flex:none;
  transition:background .16s ease,transform .16s ease}
.em-iconbtn:hover{background:color-mix(in srgb,var(--em-text) 10%,transparent)}
.em-iconbtn:active{transform:scale(.92)}
.em-chip{border:1px solid var(--em-line);border-radius:999px;padding:3px 9px;font-size:11.5px;cursor:pointer;
  background:transparent;color:var(--em-dim);transition:all .16s ease;white-space:nowrap;flex:none}
.em-chip:hover{color:var(--em-text);border-color:var(--em-line2)}
.em-chip[data-active=true]{background:color-mix(in srgb,var(--em-accent) 24%,transparent);
  border-color:color-mix(in srgb,var(--em-accent) 62%,transparent);color:var(--em-text)}
.em-input{width:100%;border:1px solid var(--em-line);background:color-mix(in srgb,var(--em-layer2) 70%,transparent);
  color:var(--em-text);border-radius:var(--em-radius-sm);padding:8px 11px;font:inherit;outline:none;
  transition:border-color .16s ease,box-shadow .16s ease}
.em-input:focus{border-color:color-mix(in srgb,var(--em-accent) 70%,transparent);box-shadow:0 0 0 3px color-mix(in srgb,var(--em-accent) 18%,transparent)}
.em-input::placeholder{color:var(--em-dim)}
.em-card{background:var(--em-layer);border:1px solid var(--em-line);border-radius:var(--em-radius);padding:14px;min-width:0}
/* One settings row: label column never collapses below a readable width and the
   control column wraps instead of squeezing the text into a vertical stripe. */
.em-setting{display:grid;grid-template-columns:minmax(180px,1fr) auto;align-items:center;gap:12px 18px;
  padding:11px 2px;border-bottom:1px solid var(--em-line)}
.em-setting>div:first-child{min-width:180px}
.em-setting>div:last-child{display:flex;align-items:center;justify-content:flex-end;gap:6px;
  flex-wrap:wrap;min-width:0;max-width:100%}
@media (max-width:640px){.em-setting{grid-template-columns:minmax(0,1fr)}.em-setting>div:last-child{justify-content:flex-start}}
.em-song{display:grid;grid-template-columns:28px 40px minmax(0,1fr) 44px auto;align-items:center;gap:10px;
  padding:6px 8px;border-radius:10px;cursor:default;transition:background .14s ease}
.em-song:hover{background:color-mix(in srgb,var(--em-text) 6%,transparent)}
.em-song[data-active=true]{background:color-mix(in srgb,var(--em-accent) 15%,transparent)}
.em-song .em-actions{display:flex;gap:2px;opacity:0;transition:opacity .14s ease}
.em-song:hover .em-actions,.em-song[data-active=true] .em-actions{opacity:1}
.em-ellipsis{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.em-clamp2{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.em-fade-in{animation:em-fade .26s ease both}
@keyframes em-fade{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
.em-pulse{animation:em-pulse 1.6s ease-in-out infinite}
@keyframes em-pulse{0%,100%{opacity:.45}50%{opacity:1}}
.em-spin{animation:em-spin 1s linear infinite}
@keyframes em-spin{to{transform:rotate(360deg)}}
/* Unknown total: the fill slides across the track instead of freezing. */
.em-progress-indet{animation:em-indet 1.2s ease-in-out infinite}
@keyframes em-indet{0%{left:-34%}100%{left:100%}}
.em-capsule{transition:transform .22s cubic-bezier(.25,1,.5,1),box-shadow .22s ease,background .22s ease}
.em-capsule[data-expanded=true]{transform:translateY(-2px)}
.em-lyric-line{transition:color .2s ease,opacity .2s ease,transform .2s ease}
/* A caption that does not fit scrolls instead of being cut off mid-word. The
   distance and speed are per-line custom properties, set from the measured
   overflow, so short lines never animate. */
@keyframes em-marquee{
  0%,10%{transform:translateX(0)}
  55%,65%{transform:translateX(var(--em-scroll,0px))}
  100%{transform:translateX(0)}
}
.em-marquee{
  display:inline-block;white-space:nowrap;
  animation:em-marquee var(--em-dur,10s) ease-in-out infinite;
}
.em-range{-webkit-appearance:none;appearance:none;height:4px;border-radius:999px;
  background:color-mix(in srgb,var(--em-text) 18%,transparent);outline:none;cursor:pointer;min-width:80px}
.em-range::-webkit-slider-thumb{-webkit-appearance:none;width:11px;height:11px;border-radius:50%;
  background:var(--em-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--em-accent) 28%,transparent);cursor:pointer}
.em-range::-moz-range-thumb{width:11px;height:11px;border:none;border-radius:50%;background:var(--em-accent);cursor:pointer}
.em-switch{position:relative;width:38px;height:21px;border-radius:999px;border:1px solid var(--em-line);
  background:color-mix(in srgb,var(--em-text) 16%,transparent);cursor:pointer;padding:0;flex:none;
  transition:background .18s ease,border-color .18s ease}
.em-switch[data-on=true]{background:var(--em-accent);border-color:transparent}
.em-switch i{position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;background:#fff;
  box-shadow:0 1px 2px rgba(0,0,0,.32);transition:transform .18s cubic-bezier(.25,1,.5,1)}
.em-switch[data-on=true] i{transform:translateX(17px)}
.em-hoverable{transition:background .16s ease,border-color .16s ease}
.em-hoverable:hover{background:color-mix(in srgb,var(--em-text) 7%,transparent)}
@media (prefers-reduced-motion:reduce){.em-root *{animation:none!important;transition:none!important}}
`;

    function ensureStyles() {
      const id = `${NS}/styles`;
      if (document.querySelector(`style[data-plugin-css="${id}"]`)) return () => {};
      const style = document.createElement('style');
      style.dataset.plugin = NS;
      style.dataset.pluginCss = id;
      style.textContent = CSS;
      document.head.appendChild(style);
      return () => style.remove();
    }

    // ------------------------------------------------------------- primitives

    function Btn({ variant, style, children, ...rest }) {
      return h('button', {
        type: 'button',
        className: 'em-btn',
        'data-variant': variant,
        style,
        ...rest,
      }, children);
    }

    function IconBtn({ icon, size = 16, label, style, ...rest }) {
      return h('button', {
        type: 'button',
        className: 'em-iconbtn',
        'aria-label': label,
        title: label,
        style,
        ...rest,
      }, h(Icon, { name: icon, size }));
    }

    function Switch({ on, onChange, label, disabled = false }) {
      return h('button', {
        type: 'button',
        className: 'em-switch',
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': label,
        'data-on': on ? 'true' : 'false',
        disabled: disabled || undefined,
        style: disabled ? { opacity: .45, cursor: 'not-allowed' } : undefined,
        onClick: () => { if (!disabled) onChange(!on); },
      }, h('i'));
    }

    /**
     * The plugin's own mark: a record with a highlight arc.
     *
     * Every glyph that used to be a generic music note (empty covers, the panel
     * header, the library footer, the now-playing placeholder) draws this
     * instead, so the plugin never falls back to the host's note icon.
     */
    function BrandMark({ size = 18, filled = false, style }) {
      const stroke = filled ? 'none' : 'currentColor';
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke,
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { display: 'block', flex: 'none', ...style },
      },
        filled ? h('circle', { cx: 12, cy: 12, r: 9.4, fill: 'currentColor', opacity: 0.16 }) : null,
        h('circle', { cx: 12, cy: 12, r: 8.4 }),
        h('circle', { cx: 12, cy: 12, r: 3.2 }),
        h('circle', { cx: 12, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }),
        h('path', { d: 'M12 3.6a8.4 8.4 0 0 1 7.6 4.8', opacity: 0.6 }));
    }

    function Cover({ song, size = 40, radius = 8 }) {
      const src = song
        ? (song.source === 'local'
          ? (song.coverUrl ? withRoute(song.coverUrl) : '')
          : song.img || song.picUrl || '')
        : '';
      const [broken, setBroken] = useState(false);
      useEffect(() => { setBroken(false); }, [src]);
      if (!src || broken) {
        return h('div', {
          style: {
            width: size,
            height: size,
            borderRadius: radius,
            flex: 'none',
            display: 'grid',
            placeItems: 'center',
            background: 'linear-gradient(135deg, color-mix(in srgb, var(--em-accent) 34%, transparent), color-mix(in srgb, var(--em-accent) 8%, transparent))',
            color: 'var(--em-text)',
            opacity: .9,
          },
        }, h(BrandMark, { size: Math.round(size * 0.52) }));
      }
      return h('img', {
        src,
        alt: '',
        loading: 'lazy',
        onError: () => setBroken(true),
        style: { width: size, height: size, borderRadius: radius, objectFit: 'cover', flex: 'none', background: 'var(--em-layer2)' },
      });
    }

    /** Host routes come back as `/dsh-every-music/...`; honour a mount prefix. */
    function withRoute(path) {
      if (!path) return '';
      if (/^https?:/i.test(path)) return path;
      const prefix = ROUTE.slice(0, ROUTE.length - '/dsh-every-music'.length);
      return prefix + path;
    }

    /**
     * Absolute http(s) URL for a host-route path.
     *
     * The page may be served over `dsh-app://`, an Electron custom protocol
     * whose handler ignores Range. A media element loaded from such a URL
     * reports `seekable = 0` and silently rejects every `currentTime`
     * assignment, so seeking looks broken however correct the client logic is
     * (confirmed with an on-device diagnostic: `seekable: 0`, and
     * `currentTime = 17.5` reading back as 0).
     *
     * Audio must therefore be requested over real HTTP. The host reports the
     * origin it is listening on; fall back to the page's own origin when the
     * page is already http(s), and to the relative path when neither is known
     * (a same-origin http page needs no prefix).
     *
     * @param {string} path host route, beginning with `/dsh-every-music`
     */
    function audioUrl(path) {
      if (!path) return '';
      if (/^https?:/i.test(path)) return path;
      // Keep the page's own base. An absolute `http://127.0.0.1:PORT` URL is
      // rejected with 401 (the listener requires the app's credentials), and a
      // media element has no way to present them — measured: readyState 0,
      // duration NaN. Same-base requests go through the app's own protocol and
      // carry the session.
      return withRoute(path);
    }

    /**
     * Load a track into a Blob and hand the element a blob: URL.
     *
     * This is what makes seeking work. The page runs on `dsh-app://`, an Electron
     * custom protocol whose response handler does not implement range requests:
     * the element plays the body but reports `seekable = 0` permanently (observed
     * at readyState 4 with the full length known), and every `currentTime`
     * assignment is rejected — assigning 23 read back 0.
     *
     * A `blob:` URL carries the bytes in memory, so the element knows the whole
     * resource and can seek freely. The host already caches tracks on disk, so
     * this is one local read rather than a fresh network download.
     *
     * @param {string} path host route for the audio
     * @returns {Promise<{url:string, revoke:Function}>}
     */
    async function loadBlobUrl(path) {
      const response = await fetch(audioUrl(path), { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`音频获取失败（HTTP ${response.status}）`);
      const blob = await response.blob();
      if (!blob.size) throw new Error('音频为空');
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        revoke: () => {
          try {
            URL.revokeObjectURL(objectUrl);
          } catch {
            /* already revoked */
          }
        },
      };
    }

    /**
     * Point the media element at the audio.
     *
     * The preferred path is the host's absolute http URL with a signed token:
     * the element can then issue range requests, so seeking works and the
     * whole track is not pulled into memory before playback starts.
     *
     * The fallback is a blob. It is kept because the direct URL depends on the
     * webserver's origin being reachable from the page, which is not true in
     * every deployment — a blob always works, at the cost of memory and of
     * losing range support.
     *
     * @param {string} path the host route for the audio
     * @param {string} directUrl the absolute http URL, when the host gave one
     * @returns {Promise<{url:string, revoke:Function, direct:boolean}>}
     */
    async function loadAudioUrl(path, directUrl) {
      if (directUrl) {
        try {
          // A cheap probe: a HEAD request must be accepted before the element
          // is pointed at the URL, or it would fail silently with no audio.
          const probe = await fetch(directUrl, { method: 'GET', headers: { range: 'bytes=0-1' } });
          if (probe.ok || probe.status === 206) {
            // The body is not needed; the element will fetch it again with
            // its own range requests.
            try { await probe.arrayBuffer(); } catch { /* ignore */ }
            return { url: directUrl, revoke: () => {}, direct: true };
          }
        } catch {
          /* fall through to the blob path */
        }
      }
      const blob = await loadBlobUrl(path);
      return { ...blob, direct: false };
    }

    /**
     * The blob URL currently attached to the element, revoked on replacement.
     *
     * A direct (token-signed http) URL has nothing to revoke — its `revoke`
     * is a no-op — so it can sit here unchanged.
     */
    let activeBlob = null;
    function releaseBlob() {
      if (!activeBlob) return;
      try {
        activeBlob.revoke();
      } catch {
        /* already revoked */
      }
      activeBlob = null;
    }

    /**
     * Attach the resolved audio to the shared element.
     *
     * The three playback paths (a new track, a quality switch, a source
     * switch) perform the same load and must honour the same supersession
     * rule: a load whose play token is no longer current revokes its blob and
     * leaves the element untouched.
     *
     * @param {HTMLAudioElement} element the shared audio element
     * @param {{url:string, directUrl?:string}} result the /api/play answer
     * @param {number} token the caller's play token
     * @returns {Promise<object|null>} the attached blob, or null when a newer
     *   play superseded this one
     */
    async function attachResolvedAudio(element, result, token) {
      const blob = await loadAudioUrl(result.url, result.directUrl);
      if (token !== playToken) {
        blob.revoke();
        return null;
      }
      releaseBlob();
      activeBlob = blob;
      element.src = blob.url;
      return blob;
    }

    /**
     * Empty state. `mark` draws the plugin's own record glyph; `icon` is kept for
     * the non-brand glyphs (folder / search / list) that carry a different meaning.
     */
    function Empty({ icon = 'disc', mark = true, title, hint, action }) {
      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          gap: 8, padding: '46px 20px', color: 'var(--em-dim)', textAlign: 'center',
        },
      },
        h('div', {
          style: {
            width: 52, height: 52, borderRadius: 16, display: 'grid', placeItems: 'center',
            background: 'color-mix(in srgb, var(--em-text) 7%, transparent)',
            color: 'var(--em-accent)',
          },
        }, mark ? h(BrandMark, { size: 26 }) : h(Icon, { name: icon, size: 24 })),
        h('div', { style: { color: 'var(--em-text)', fontWeight: 600 } }, title),
        hint ? h('div', { style: { maxWidth: 380, fontSize: 12 } }, hint) : null,
        action || null);
    }

    /**
     * The transient message strip.
     *
     * It is painted by the overlay surface rather than by one page, so a
     * download started from the capsule reports back even while the music page
     * is closed.
     */
    function Notice() {
      const notice = useStore(noticeStore);
      if (!notice.text) return null;
      return h('div', {
        className: 'em-root em-notice',
        role: 'status',
        'data-kind': notice.kind,
        title: notice.text,
        style: {
          position: 'fixed', left: '50%', bottom: 26, transform: 'translateX(-50%)',
          zIndex: 1400, maxWidth: 'min(560px, 86vw)', padding: '9px 14px',
          borderRadius: 12, fontSize: 12.5, lineHeight: 1.4,
          background: 'color-mix(in srgb, var(--dsw-alias-bg-overlay, #12151d) 92%, transparent)',
          border: '1px solid var(--em-line2)',
          boxShadow: '0 14px 40px rgba(0,0,0,.4)',
          color: notice.kind === 'error'
            ? 'var(--dsw-alias-state-error-primary, #ff6b6b)'
            : (notice.kind === 'ok' ? 'var(--em-text)' : 'var(--em-dim)'),
          wordBreak: 'break-all',
        },
      }, notice.text);
    }

    /**
     * Progress bars for running tasks (quality switch, caching, download).
     *
     * Painted by the overlay surface so a switch started from the capsule
     * reports even while the music page is closed.
     */
    function TaskProgress() {
      const { tasks } = useStore(taskStore);
      if (!tasks || tasks.length === 0) return null;
      return h('div', {
        className: 'em-root',
        role: 'status',
        style: {
          position: 'fixed', left: '50%', transform: 'translateX(-50%)',
          bottom: 78, zIndex: 1400, display: 'flex', flexDirection: 'column', gap: 6,
          width: 'min(420px, 86vw)',
        },
      }, tasks.map((task) => h('div', {
        key: task.id,
        style: {
          padding: '8px 12px', borderRadius: 12,
          background: 'color-mix(in srgb, var(--dsw-alias-bg-overlay, #12151d) 92%, transparent)',
          border: '1px solid var(--em-line2)', boxShadow: '0 14px 40px rgba(0,0,0,.4)',
          fontSize: 12, color: 'var(--em-text)',
        },
      },
        h('div', { className: 'em-row', style: { justifyContent: 'space-between', gap: 10, marginBottom: 6 } },
          h('span', { className: 'em-ellipsis', style: { fontWeight: 550 } }, task.label),
          h('span', { style: { color: 'var(--em-dim)', flex: 'none' } },
            typeof task.percent === 'number' ? `${task.percent}%` : '处理中…')),
        h('div', {
          style: {
            position: 'relative', height: 4, borderRadius: 999, overflow: 'hidden',
            background: 'color-mix(in srgb, var(--em-text) 14%, transparent)',
          },
        },
          h('div', {
            className: typeof task.percent === 'number' ? undefined : 'em-progress-indet',
            style: {
              height: '100%', borderRadius: 999, background: 'var(--em-accent)',
              width: typeof task.percent === 'number' ? `${task.percent}%` : '34%',
              transition: typeof task.percent === 'number' ? 'width .25s ease' : undefined,
              position: typeof task.percent === 'number' ? 'static' : 'absolute',
              left: 0, top: 0,
            },
          })))));
    }

    function SourceBadge({ song, sourceLabel }) {
      const label = sourceLabel || song?.provider || (song?.source || '').toUpperCase();
      if (!label) return null;
      return h('span', {
        style: {
          fontSize: 10.5, padding: '1px 7px', borderRadius: 999, whiteSpace: 'nowrap',
          background: 'color-mix(in srgb, var(--em-accent) 16%, transparent)',
          border: '1px solid color-mix(in srgb, var(--em-accent) 30%, transparent)',
          color: 'color-mix(in srgb, var(--em-text) 88%, transparent)',
        },
      }, label);
    }

    function PlaylistMenu({ song, onClose }) {
      const playlists = useStore(library, (state) => state.playlists);
      const [busy, setBusy] = useState('');
      const [done, setDone] = useState('');
      return h('div', {
        style: {
          position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 40, minWidth: 190,
          background: 'var(--dsw-alias-bg-overlay, var(--em-layer2))',
          border: '1px solid var(--em-line2)', borderRadius: 12, padding: 6,
          boxShadow: '0 16px 40px rgba(0,0,0,.34)',
        },
        onClick: (event) => event.stopPropagation(),
      },
        h('div', { style: { fontSize: 11, color: 'var(--em-dim)', padding: '4px 8px' } }, '加入歌单'),
        playlists.length === 0
          ? h('div', { style: { padding: '6px 8px', fontSize: 12, color: 'var(--em-dim)' } }, '还没有歌单，先在右侧音乐库创建')
          : playlists.map((playlist) => h('button', {
            key: playlist.id,
            type: 'button',
            className: 'em-btn',
            'data-variant': 'ghost',
            style: { width: '100%', justifyContent: 'space-between', borderRadius: 8 },
            disabled: Boolean(busy),
            onClick: async () => {
              setBusy(playlist.id);
              try {
                await addToPlaylist(playlist.id, song);
                setDone(playlist.id);
                setTimeout(() => onClose && onClose(), 400);
              } catch (error) {
                console.error(error);
              } finally {
                setBusy('');
              }
            },
          },
          h('span', { className: 'em-ellipsis' }, playlist.name),
          done === playlist.id ? h(Icon, { name: 'check', size: 14 }) : h('span', { style: { fontSize: 11, color: 'var(--em-dim)' } }, playlist.songs.length)),
          ),
      );
    }

    /**
     * One row in a song list.
     *
     * When the search merged the same recording from several platforms, the row
     * offers the choice right there: the `+N` badge opens a row of platform chips
     * and picking one plays that platform's copy. `onPlayVariant` supplies the
     * variant; without it the chooser is not shown, because a chip that silently
     * played the default copy would be a lie.
     */
    function SongRow({ song, index, active, playing, onPlay, onPlayVariant, showAlbum = true, trailing }) {
      const [menu, setMenu] = useState(false);
      const [platforms, setPlatforms] = useState(false);
      const liked = useStore(library, (state) => state.favorites.some((row) => row.id === song.id));
      const variants = onPlayVariant && song.alternatives && song.alternatives.length ? song.alternatives : null;
      return h('div', {
        className: 'em-song',
        'data-active': active ? 'true' : 'false',
        onDoubleClick: () => onPlay && onPlay(),
        style: { position: 'relative' },
      },
        h('div', {
          style: { fontSize: 11.5, color: active ? 'var(--em-accent)' : 'var(--em-dim)', textAlign: 'center', cursor: 'pointer' },
          onClick: () => onPlay && onPlay(),
        }, active && playing ? h(Icon, { name: 'volume', size: 14 }) : (index ?? '') + 1),
        h('div', { style: { cursor: 'pointer' }, onClick: () => onPlay && onPlay() }, h(Cover, { song, size: 38 })),
        h('div', { style: { minWidth: 0, cursor: 'pointer' }, onClick: () => onPlay && onPlay() },
          h('div', { className: 'em-row', style: { gap: 5, minWidth: 0 } },
            h('div', { className: 'em-ellipsis', style: { fontWeight: 500 } }, song.name || '未知曲目'),
            // The same recording was found on other platforms: say so, so a
            // failed source is visible as a choice instead of a dead end.
            variants
              ? h('button', {
                type: 'button',
                'aria-expanded': platforms ? 'true' : 'false',
                title: platforms ? '收起平台选择' : `选择播放平台（共 ${variants.length + 1} 个）`,
                onClick: (event) => { event.stopPropagation(); setPlatforms((value) => !value); },
                style: {
                  flex: 'none', fontSize: 9.5, padding: '0 5px', borderRadius: 999,
                  color: platforms ? 'var(--em-accent)' : 'var(--em-dim)',
                  border: '1px solid var(--em-line)', background: 'transparent',
                  cursor: 'pointer', lineHeight: 1.5,
                },
              }, `+${variants.length}`) : null,
          ),
          h('div', { className: 'em-ellipsis', style: { fontSize: 11.5, color: 'var(--em-dim)' } },
            [song.singer, showAlbum ? song.albumName : ''].filter(Boolean).join(' · ')),
          // Platform chooser: the row's own copy first, then the alternatives.
          platforms && variants
            ? h('div', {
              className: 'em-row',
              style: { gap: 4, flexWrap: 'wrap', marginTop: 4 },
              onClick: (event) => event.stopPropagation(),
            },
              h('span', { style: { fontSize: 10.5, color: 'var(--em-dim)', marginRight: 2 } }, '播放平台'),
              [{ source: song.source, song }, ...variants.map((alt) => ({ source: alt.source, song: alt }))]
                .map((option) => h('button', {
                  key: option.source,
                  type: 'button',
                  className: 'em-chip',
                  'data-active': option.source === song.source ? 'true' : 'false',
                  title: option.source === song.source ? '默认平台' : `改用 ${providerLabel(option.source)} 播放`,
                  onClick: () => { setPlatforms(false); onPlayVariant(option.song, option.source); },
                }, providerLabel(option.source))))
            : null,
        ),
        h('div', { style: { fontSize: 11.5, color: 'var(--em-dim)', textAlign: 'right' } }, song.interval || '--:--'),
        h('div', { className: 'em-actions', style: { justifyContent: 'flex-end' } },
          trailing || null,
          h(IconBtn, {
            icon: 'download',
            size: 14,
            label: '下载到本地',
            title: '下载到本地',
            onClick: (event) => { event.stopPropagation(); downloadSong(song); },
          }),
          h(IconBtn, {
            icon: liked ? 'heart' : 'heartOutline',
            size: 14,
            label: liked ? '取消收藏' : '收藏',
            style: liked ? { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' } : undefined,
            onClick: (event) => { event.stopPropagation(); toggleFavorite(song); },
          }),
          h('div', { style: { position: 'relative' } },
            h(IconBtn, {
              icon: 'plus',
              size: 15,
              label: '加入歌单',
              onClick: (event) => { event.stopPropagation(); setMenu((value) => !value); },
            }),
            menu ? h(PlaylistMenu, { song, onClose: () => setMenu(false) }) : null,
          ),
        ),
      );
    }

    // --------------------------------------------------------------- search

    // Every platform the host can search. Kept in step with SEARCH_PLATFORMS in
    // lib/providers.js; the host list is authoritative once status arrives, this
    // is only the fallback painted before the first round trip.
    // Only NetEase and Kuwo are searched. The other platforms stay listed so
    // the user can see they exist, but they are disabled and say "暂不支持".
    const SEARCH_SOURCES = [
      { key: 'wy', name: '网易云' },
      { key: 'kw', name: '酷我' },
      { key: 'tx', name: 'QQ', unsupported: true },
      { key: 'kg', name: '酷狗', unsupported: true },
      { key: 'mg', name: '咪咕', unsupported: true },
    ];

    /** The platforms a search actually asks. */
    const SUPPORTED_SOURCES = SEARCH_SOURCES.filter((s) => !s.unsupported).map((s) => s.key);

    function SearchPanel() {
      const [keyword, setKeyword] = useState('');
      const [selected, setSelected] = useState(SUPPORTED_SOURCES);
      const [songs, setSongs] = useState([]);
      const [errors, setErrors] = useState({});
      const [busy, setBusy] = useState(false);
      const [touched, setTouched] = useState(false);
      // Exact search: the query must match the chosen field completely. The
      // ordinary search ranks by relevance instead, so a singer name returns
      // every song that merely mentions it.
      const [exact, setExact] = useState(false);
      const [exactField, setExactField] = useState('name');
      // The row that is playing is marked, so the user can see where they are
      // in the results instead of hunting for the sound.
      const currentSong = useStore(playerStore, (state) => state.current);
      const isPlaying = useStore(playerStore, (state) => state.playing);
      // The last submitted term, so an identical repeat is skipped.
      const lastQuery = useRef('');

      const run = useCallback(async (term) => {
        const query = String(term || '').trim();
        if (!query) return;
        // A second identical query adds nothing and costs five platform
        // round-trips; the previous result is already on screen.
        // The mode is part of the query: the same term in exact mode is a
        // different search.
        const signature = `${exact ? 'exact:' + exactField : 'fuzzy'}:${query}`;
        if (signature === lastQuery.current && songs.length && !errors.all) return;
        lastQuery.current = signature;
        setBusy(true);
        setTouched(true);
        try {
          const result = await api('/api/search', {
            method: 'POST',
            body: {
              q: query,
              // Only the supported platforms are asked; an unsupported one the
              // host still sees in `sources` answers "暂不支持".
              sources: selected.filter((key) => SUPPORTED_SOURCES.includes(key)),
              limit: 12,
              exact,
              field: exactField,
            },
          });
          setSongs(result.songs || []);
          setErrors(result.errors || {});
        } catch (error) {
          setSongs([]);
          setErrors({ all: error.message });
        } finally {
          setBusy(false);
        }
      }, [selected, exact, exactField]);

      return h('div', { className: 'em-col', style: { gap: 12, minHeight: 0, flex: 1 } },
        h('div', { className: 'em-row', style: { gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { position: 'relative', flex: 1, minWidth: 220 } },
            h('span', { style: { position: 'absolute', left: 11, top: 9, color: 'var(--em-dim)' } }, h(Icon, { name: 'search', size: 16 })),
            h('input', {
              className: 'em-input',
              style: { paddingLeft: 34, height: 36 },
              placeholder: exact
                ? (exactField === 'singer' ? '精确匹配歌手名（回车搜索）' : '精确匹配歌名（回车搜索）')
                : '搜索歌曲、歌手、专辑（回车搜索）',
              value: keyword,
              onChange: (event) => setKeyword(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') run(keyword); },
            }),
          ),
          h(Btn, { variant: 'primary', onClick: () => run(keyword), disabled: busy, style: { height: 36 } },
            busy ? h(Icon, { name: 'refresh', size: 15, className: 'em-spin' }) : h(Icon, { name: 'search', size: 15 }),
            '搜索'),
        ),
        h('div', { className: 'em-row', style: { gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 11.5, color: 'var(--em-dim)', marginRight: 2 } }, '平台'),
          SEARCH_SOURCES.map((source) => h('button', {
            key: source.key,
            type: 'button',
            className: 'em-chip',
            'data-active': !source.unsupported && selected.includes(source.key) ? 'true' : 'false',
            disabled: source.unsupported || undefined,
            title: source.unsupported ? '暂不支持' : `在${source.name}搜索`,
            style: source.unsupported ? { opacity: .45, cursor: 'not-allowed' } : undefined,
            onClick: () => {
              if (source.unsupported) return;
              setSelected((current) => (current.includes(source.key)
                ? current.filter((key) => key !== source.key)
                : [...current, source.key]));
            },
          }, source.unsupported ? `${source.name} · 暂不支持` : source.name)),
          // Exact search: one toggle for the mode, and the field it matches
          // against when it is on.
          h('button', {
            type: 'button',
            className: 'em-chip',
            'data-active': exact ? 'true' : 'false',
            title: exact ? '精确匹配：只显示完全匹配的曲目' : '模糊搜索：按相关度排序',
            onClick: () => setExact((value) => !value),
          }, '精确'),
          exact
            ? h('div', { className: 'em-row', style: { gap: 4 } },
              h('button', {
                type: 'button',
                className: 'em-chip',
                'data-active': exactField === 'name' ? 'true' : 'false',
                title: '按歌名完全匹配',
                onClick: () => setExactField('name'),
              }, '按歌名'),
              h('button', {
                type: 'button',
                className: 'em-chip',
                'data-active': exactField === 'singer' ? 'true' : 'false',
                title: '按歌手完全匹配',
                onClick: () => setExactField('singer'),
              }, '按歌手'))
            : null,
          Object.keys(errors).length
            ? h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-state-warn-primary, #e0a030)', marginLeft: 'auto' } },
              '部分平台失败：' + Object.entries(errors).map(([key, value]) => `${key.toUpperCase()}(${String(value).slice(0, 26)})`).join(' '))
            : null,
        ),
        h('div', { className: 'em-scroll', style: { flex: 1, minHeight: 0, margin: '0 -6px' } },
          busy && songs.length === 0
            ? Array.from({ length: 6 }).map((_, index) => h('div', {
              key: index,
              style: { height: 52, margin: '6px 8px', borderRadius: 10, background: 'color-mix(in srgb, var(--em-text) 6%, transparent)' },
              className: 'em-pulse',
            }))
            : touched && songs.length === 0
              ? h(Empty, {
                icon: 'search',
                title: exact ? '没有完全匹配的曲目' : '没有找到结果',
                hint: exact
                  ? (exactField === 'singer'
                    ? '精确匹配要求歌手名完全一致（标点与空格不计）。可以换个写法，或关掉「精确」用模糊搜索。'
                    : '精确匹配要求歌名完全一致（括号里的「Live」「伴奏」等版本标记不计）。可以关掉「精确」用模糊搜索。')
                  : '换个关键词，或勾选更多平台再试一次。部分平台可能临时拒绝了请求。',
              })
              : songs.map((song, index) => h(SongRow, {
                key: `${song.source}:${song.songmid}:${index}`,
                song,
                index,
                active: Boolean(currentSong && currentSong.id === song.id),
                playing: Boolean(currentSong && currentSong.id === song.id && isPlaying),
                onPlay: () => playSong(song, songs, index),
                // Picking another platform swaps this row's entry in the queue,
                // so previous/next keep their place.
                onPlayVariant: (variant) => {
                  const next = songs.slice();
                  next[index] = variant;
                  playSong(variant, next, index);
                },
              })),
          !touched ? h(Empty, {
            icon: 'search',
            title: '搜索在线音乐',
            hint: '网易云 / QQ / 酷狗 / 酷我 同时搜索，选中曲目即可播放。播放地址由已导入的音源脚本解析。',
          }) : null,
        ),
      );
    }

    // ---------------------------------------------------------------- local

    function LocalPanel({ onPickFolder }) {
      const tracks = useStore(library, (state) => state.local);
      const dirs = useStore(library, (state) => state.localDirs);
      const [scanning, setScanning] = useState(false);
      const [filter, setFilter] = useState('');
      const [error, setError] = useState('');

      const scan = useCallback(async () => {
        setScanning(true);
        setError('');
        try {
          const result = await api('/api/local/scan', { method: 'POST', body: { dirs } });
          await refreshLibrary();
          const failures = (result.errors || []).map((row) => `${row.root}: ${row.error}`).join('；');
          if (failures) setError(failures);
        } catch (scanError) {
          setError(scanError.message);
        } finally {
          setScanning(false);
        }
      }, [dirs]);

      const visible = useMemo(() => {
        const term = filter.trim().toLowerCase();
        if (!term) return tracks;
        return tracks.filter((track) => `${track.name} ${track.singer} ${track.albumName}`.toLowerCase().includes(term));
      }, [tracks, filter]);

      return h('div', { className: 'em-col', style: { gap: 12, flex: 1, minHeight: 0 } },
        h('div', { className: 'em-row', style: { gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { position: 'relative', flex: 1, minWidth: 180 } },
            h('span', { style: { position: 'absolute', left: 11, top: 9, color: 'var(--em-dim)' } }, h(Icon, { name: 'search', size: 15 })),
            h('input', {
              className: 'em-input',
              style: { paddingLeft: 32, height: 34 },
              placeholder: '过滤本地曲目',
              value: filter,
              onChange: (event) => setFilter(event.target.value),
            }),
          ),
          h(Btn, { onClick: onPickFolder }, h(Icon, { name: 'folder', size: 15 }), '添加目录'),
          h(Btn, { variant: 'primary', onClick: scan, disabled: scanning || dirs.length === 0 },
            h(Icon, { name: scanning ? 'refresh' : 'disc', size: 15, className: scanning ? 'em-spin' : undefined }),
            scanning ? '扫描中…' : '扫描音乐'),
        ),
        dirs.length
          ? h('div', { className: 'em-row', style: { gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: 'var(--em-dim)' } },
            h(Icon, { name: 'folder', size: 13 }),
            dirs.join('   ·   '))
          : h('div', { style: { fontSize: 12, color: 'var(--em-dim)' } }, '还没有音乐目录。点「添加目录」选择一个文件夹，然后扫描。'),
        error ? h('div', { style: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' } }, error) : null,
        h('div', { className: 'em-scroll', style: { flex: 1, minHeight: 0, margin: '0 -6px' } },
          visible.length === 0
            ? h(Empty, {
              icon: 'folder',
              title: tracks.length ? '没有匹配的曲目' : '本地音乐库是空的',
              hint: '支持 mp3 / flac / m4a / wav / ogg / opus 等常见格式，会自动读取 ID3v2 与 FLAC 标签和封面。',
            })
            : visible.map((track, index) => h(SongRow, {
              key: track.id,
              song: track,
              index,
              active: false,
              playing: false,
              onPlay: () => playSong(track, visible, index),
            })),
        ),
      );
    }

    // ---------------------------------------------------------- now playing

    /**
     * Let the user pick which platform plays a merged track.
     *
     * A merged result carries `alternatives` — the same recording on other
     * platforms. Switching re-resolves through the chosen platform's source
     * script, keeping the current position, so the choice is explicit instead of
     * left to whichever source happens to answer first.
     */
    function SourcePicker({ song }) {
      const [busy, setBusy] = useState('');
      const current = song;
      const options = [
        { source: current.source, song: current, label: providerLabel(current.source) },
        ...(current.alternatives || []).map((alt) => ({
          source: alt.source,
          song: alt,
          label: providerLabel(alt.source),
        })),
      ];

      const switchTo = async (option) => {
        if (busy || option.source === current.source) return;
        // Same guard as `playSong` and `changeQuality`: a superseded answer
        // must not replace the track the user actually asked for.
        const token = ++playToken;
        setBusy(option.source);
        try {
          const state = playerStore.get();
          const at = state.position;
          const wasPlaying = state.playing;
          const result = await api('/api/play', {
            method: 'POST',
            body: {
              song: option.song,
              quality: state.quality,
              alternatives: options.filter((row) => row.source !== option.source).map((row) => row.song),
            },
          });
          if (token !== playToken) return;
          const element = getAudio();
          const blob = await attachResolvedAudio(element, result, token);
          if (!blob) return;
          seekWhenReady(element, at);
          if (wasPlaying) await element.play().catch(() => {});
          const playing = result.song || option.song;
          playerStore.set({
            current: playing,
            queue: state.queue.map((row) => (row.id === current.id ? playing : row)),
            providerName: providerLabel(playing.source),
            scriptName: result.sourceName || '',
            effectiveQuality: result.quality || state.quality,
            switchedFrom: option.source === current.source ? null : { source: current.source, name: current.name },
            error: '',
          });
          applyLiked(playing);
          loadLyrics(playing);
        } catch (error) {
          if (token !== playToken) return;
          playerStore.set({ error: `换源到 ${option.label} 失败：${error.message}` });
        } finally {
          setBusy('');
        }
      };

      return h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', marginTop: 6 } },
        h('span', { style: { fontSize: 10.5, color: 'var(--em-dim)', marginRight: 2 } }, '播放平台'),
        options.map((option) => h('button', {
          key: option.source,
          type: 'button',
          className: 'em-chip',
          'data-active': option.source === current.source ? 'true' : 'false',
          disabled: Boolean(busy),
          title: option.source === current.source ? '当前播放平台' : `改用 ${option.label} 播放`,
          onClick: () => switchTo(option),
        }, busy === option.source
          ? h(Icon, { name: 'refresh', size: 11, className: 'em-spin' })
          : option.label)));
    }

    /**
     * The scrolling lyric list, shared by the music page's now-playing panel
     * and the right sidebar's narrow version. `compact` only changes spacing
     * and type sizes, never the behaviour.
     */
    function LyricsPanel({ compact = false } = {}) {
      const position = useStore(playerStore, (state) => state.position);
      const lyrics = useStore(playerStore, (state) => state.lyrics);
      const lyricIndex = useStore(playerStore, (state) => state.lyricIndex);
      const translationRows = useStore(playerStore, (state) => state.lyricTranslation);
      const romanizationRows = useStore(playerStore, (state) => state.lyricRomanization);
      const settings = useStore(statusStore, (state) => state.status && state.status.settings) || {};
      // The translated and romanised lines are opt-in: they are extra lines
      // under every lyric line, so they are only shown when the user asked.
      const showTranslation = settings.lyricTranslation === true;
      const showRomanization = settings.lyricRomanization === true;
      const translation = showTranslation ? lineAt(translationRows, position) : '';
      const romanization = showRomanization ? lineAt(romanizationRows, position) : '';
      const currentRef = useRef(null);

      useEffect(() => {
        if (!currentRef.current) return;
        const node = currentRef.current.querySelector('[data-current=true]');
        if (node) node.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }, [lyricIndex]);

      const activeSize = compact ? 14 : 15;
      const idleSize = compact ? 12.5 : 13;

      return h('div', {
        ref: currentRef,
        className: 'em-scroll em-lyrics',
        style: {
          flex: 1,
          minHeight: compact ? 90 : 120,
          padding: compact ? '4px 0 10px' : '4px 4px 12px',
        },
      },
        lyrics.length === 0
          ? h(Empty, { title: '这首歌没有歌词', hint: '本地文件不会去匹配歌词；在线曲目由内置接口按平台抓取。' })
          : lyrics.map((line, index) => h('div', {
            key: `${line.time}-${index}`,
            'data-current': index === lyricIndex ? 'true' : 'false',
            className: 'em-lyric-line',
            style: {
              padding: compact ? '4px 8px' : '5px 10px',
              borderRadius: 8,
              fontSize: index === lyricIndex ? activeSize : idleSize,
              fontWeight: index === lyricIndex ? 600 : 400,
              color: index === lyricIndex ? 'var(--em-text)' : 'var(--em-dim)',
              opacity: index === lyricIndex ? 1 : 0.72,
              transform: index === lyricIndex ? 'translateX(4px)' : 'none',
              cursor: 'pointer',
            },
            onClick: () => seek(line.time),
          },
            // Word-timed lines paint run by run on the active line only. Runs are
            // whole words (see parseWordRuns), so the highlight sweeps across
            // words instead of strobing once per character.
            line.words && line.words.length > 1 && index === lyricIndex
              ? line.words.map((run, runIndex) => {
                const next = line.words[runIndex + 1];
                const isCurrent = position >= run.time && (!next || position < next.time);
                const isSung = position + 0.12 >= run.time;
                return h('span', {
                  key: runIndex,
                  style: {
                    color: isCurrent
                      ? 'var(--em-accent)'
                      : (isSung ? 'var(--em-text)' : 'color-mix(in srgb, var(--em-text) 52%, transparent)'),
                  },
                }, run.text);
              })
              : (line.text || '♪'),
            // The translated and romanised lines sit under their original.
            // They are separate timed lists, so each one is looked up by the
            // playback position rather than by the original line's index.
            showTranslation && translation
              ? h('div', {
                style: {
                  fontSize: 12, color: 'var(--em-dim)', opacity: index === lyricIndex ? 0.95 : 0.6,
                  marginTop: 1,
                },
              }, translation)
              : null,
            showRomanization && romanization
              ? h('div', {
                style: {
                  fontSize: 11.5, color: 'var(--em-dim)', opacity: index === lyricIndex ? 0.8 : 0.5,
                  fontStyle: 'italic', marginTop: 1,
                },
              }, romanization)
              : null)),
      );
    }

    function NowPlayingPanel({ onOpenLibrary } = {}) {
      const current = useStore(playerStore, (state) => state.current);
      const position = useStore(playerStore, (state) => state.position);
      const duration = useStore(playerStore, (state) => state.duration);
      const playing = useStore(playerStore, (state) => state.playing);
      const sourceName = useStore(playerStore, (state) => state.scriptName);
      const switchedFrom = useStore(playerStore, (state) => state.switchedFrom);
      const provider = useStore(playerStore, (state) => state.providerName);
      const quality = useStore(playerStore, (state) => state.effectiveQuality);
      const liked = useStore(playerStore, (state) => state.liked);
      // Subscribed so the mode button repaints when the order changes; a bare
      // `playerStore.get()` only refreshes when some other subscribed field does.
      const mode = useStore(playerStore, (state) => state.mode);

      if (!current) {
        return h(Empty, {
          icon: 'disc',
          title: '还没有正在播放的曲目',
          hint: '在「搜索」里挑一首在线歌曲，或者去「本地」播放自己的文件。',
        });
      }

      return h('div', { className: 'em-col', style: { gap: 16, flex: 1, minHeight: 0 } },
        h('div', { className: 'em-row', style: { gap: 18, alignItems: 'flex-end', flexWrap: 'wrap' } },
          h('div', {
            style: {
              width: 132, height: 132, borderRadius: 18, overflow: 'hidden', flex: 'none',
              boxShadow: '0 18px 40px rgba(0,0,0,.35)',
            },
          }, h(Cover, { song: current, size: 132, radius: 18 })),
          h('div', { className: 'em-col', style: { gap: 6, minWidth: 200, flex: 1 } },
            h('div', { style: { fontSize: 22, fontWeight: 700, letterSpacing: '-.01em' }, className: 'em-ellipsis' }, current.name),
            h('div', { style: { color: 'var(--em-dim)', fontSize: 13 }, className: 'em-ellipsis' },
              [current.singer, current.albumName].filter(Boolean).join(' · ')),
            h('div', { className: 'em-row', style: { gap: 6, flexWrap: 'wrap', marginTop: 2 } },
              h(SourceBadge, { song: current, sourceLabel: provider || current.provider }),
              sourceName ? h('span', {
                style: { fontSize: 10.5, color: 'var(--em-dim)', padding: '1px 7px', borderRadius: 999, border: '1px solid var(--em-line)' },
              }, sourceName) : null,
              switchedFrom ? h('span', {
                title: `原平台 ${providerLabel(switchedFrom.source)} 未能取到播放地址，已自动换源`,
                style: {
                  fontSize: 10.5, padding: '1px 7px', borderRadius: 999,
                  color: 'var(--dsw-alias-state-warn-primary, #e0a030)',
                  border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a030) 40%, transparent)',
                },
              }, `换源自 ${providerLabel(switchedFrom.source)}`) : null,
              quality ? h('span', {
                style: { fontSize: 10.5, color: 'var(--em-dim)', padding: '1px 7px', borderRadius: 999, border: '1px solid var(--em-line)' },
              }, quality) : null,
            ),
            current && current.alternatives && current.alternatives.length
              ? h(SourcePicker, { song: current })
              : null,
            h('div', { className: 'em-row', style: { gap: 10, marginTop: 10 } },
              h(IconBtn, { icon: 'prev', size: 20, label: '上一首', onClick: prevTrack }),
              h('button', {
                type: 'button',
                onClick: togglePlay,
                'aria-label': playing ? '暂停' : '播放',
                style: {
                  width: 46, height: 46, borderRadius: '50%', border: 'none', cursor: 'pointer',
                  display: 'grid', placeItems: 'center', background: 'var(--em-accent)', color: '#fff',
                  boxShadow: '0 8px 20px color-mix(in srgb, var(--em-accent) 40%, transparent)',
                },
              }, h(Icon, { name: playing ? 'pause' : 'play', size: 22 })),
              h(IconBtn, { icon: 'next', size: 20, label: '下一首', onClick: nextTrack }),
              h(IconBtn, {
                icon: liked ? 'heart' : 'heartOutline',
                size: 20,
                label: liked ? '取消收藏' : '收藏',
                onClick: () => toggleFavorite(current),
              }),
              h(IconBtn, {
                icon: 'download',
                size: 18,
                label: '下载这首',
                title: '下载这首到本地',
                onClick: () => downloadSong(current),
              }),
              // The playback mode, next to the transport controls: it decides
              // what happens when a track ends.
              h(IconBtn, {
                icon: modeIcon(mode),
                size: 18,
                label: `播放模式：${modeLabel(mode)}`,
                title: `播放模式：${modeLabel(mode)}（点击切换）`,
                onClick: cycleMode,
              }),
              h('div', { style: { flex: 1 } }),
              // The library lives here now: the button sits with what is
              // playing, and opens the music page's own library.
              onOpenLibrary
                ? h(Btn, { onClick: onOpenLibrary, title: '打开音乐库' },
                  h(Icon, { name: 'library', size: 15 }), '音乐库')
                : null,
              h(QualityPicker, { song: current }),
            ),
          ),
        ),
          h(Scrubber),
        h(LyricsPanel),
      );
    }

    /**
     * The right sidebar's now-playing view.
     *
     * Same controls as the music page's panel, laid out for the sidebar's
     * narrow column: a compact cover row, transport row, progress, quality and
     * source pickers, then the lyric list filling the remaining height.
     */
    function SidebarNowPlaying() {
      const current = useStore(playerStore, (state) => state.current);
      const playing = useStore(playerStore, (state) => state.playing);
      const loading = useStore(playerStore, (state) => state.loading);
      const sourceName = useStore(playerStore, (state) => state.scriptName);
      const switchedFrom = useStore(playerStore, (state) => state.switchedFrom);
      const provider = useStore(playerStore, (state) => state.providerName);
      const quality = useStore(playerStore, (state) => state.effectiveQuality);
      const liked = useStore(playerStore, (state) => state.liked);
      const mode = useStore(playerStore, (state) => state.mode);

      if (!current) {
        return h('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } },
          h(Empty, { icon: 'disc', title: '还没有正在播放的曲目', hint: '在收藏、歌单或搜索里挑一首即可开始播放。' }));
      }

      const badge = {
        fontSize: 10.5, color: 'var(--em-dim)', padding: '1px 7px', borderRadius: 999,
        border: '1px solid var(--em-line)',
      };

      return h('div', { className: 'em-col', style: { gap: 8, flex: 1, minHeight: 0, padding: '10px 12px 8px' } },
        h('div', { className: 'em-row', style: { gap: 10, alignItems: 'center', flex: 'none' } },
          h(Cover, { song: current, size: 84, radius: 14 }),
          h('div', { className: 'em-col', style: { minWidth: 0, flex: 1, gap: 3 } },
            h('div', { className: 'em-ellipsis', style: { fontSize: 15, fontWeight: 650 } }, current.name),
            h('div', { className: 'em-ellipsis', style: { fontSize: 12, color: 'var(--em-dim)' } },
              [current.singer, current.albumName].filter(Boolean).join(' · ')),
            h('div', { className: 'em-row', style: { gap: 5, flexWrap: 'wrap', marginTop: 2 } },
              h(SourceBadge, { song: current, sourceLabel: provider || current.provider }),
              sourceName ? h('span', { style: badge }, sourceName) : null,
              switchedFrom ? h('span', {
                title: `原平台 ${providerLabel(switchedFrom.source)} 未能取到播放地址，已自动换源`,
                style: {
                  ...badge,
                  color: 'var(--dsw-alias-state-warn-primary, #e0a030)',
                  border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #e0a030) 40%, transparent)',
                },
              }, `换源自 ${providerLabel(switchedFrom.source)}`) : null,
              quality ? h('span', { style: badge }, quality) : null))),
        h('div', { className: 'em-row', style: { gap: 4, justifyContent: 'center', flex: 'none' } },
          h(IconBtn, { icon: 'prev', size: 18, label: '上一首', onClick: prevTrack }),
          h('button', {
            type: 'button',
            'aria-label': playing ? '暂停' : '播放',
            title: playing ? '暂停' : '播放',
            onClick: togglePlay,
            style: {
              width: 38, height: 38, borderRadius: '50%', border: 'none', cursor: 'pointer',
              display: 'grid', placeItems: 'center', background: 'var(--em-accent)', color: '#fff',
            },
          }, loading && !playing
            ? h(Icon, { name: 'refresh', size: 16, className: 'em-spin' })
            : h(Icon, { name: playing ? 'pause' : 'play', size: 18 })),
          h(IconBtn, { icon: 'next', size: 18, label: '下一首', onClick: nextTrack }),
          h(IconBtn, {
            icon: liked ? 'heart' : 'heartOutline',
            size: 16,
            label: liked ? '取消收藏' : '收藏',
            style: liked ? { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' } : undefined,
            onClick: () => toggleFavorite(current),
          }),
          h(IconBtn, { icon: 'download', size: 16, label: '下载这首', title: '下载这首到本地', onClick: () => downloadSong(current) }),
          h(IconBtn, {
            icon: modeIcon(mode),
            size: 15,
            label: `播放模式：${modeLabel(mode)}`,
            title: `播放模式：${modeLabel(mode)}（点击切换）`,
            onClick: cycleMode,
          })),
        h('div', { style: { flex: 'none' } }, h(Scrubber)),
        h('div', { style: { flex: 'none' } }, h(QualityPicker, { song: current })),
        current.alternatives && current.alternatives.length
          ? h('div', { style: { flex: 'none' } }, h(SourcePicker, { song: current }))
          : null,
        h(LyricsPanel, { compact: true }),
      );
    }

    function QualityPicker({ song }) {
      const status = useStore(statusStore, (state) => state.status);
      const quality = useStore(playerStore, (state) => state.quality);
      const qualityMode = useStore(playerStore, (state) => state.qualityMode);
      const effective = useStore(playerStore, (state) => state.effectiveQuality);
      const platform = status ? (status.platforms || []).find((row) => row.key === song?.source) : null;
      const offered = (platform && platform.qualitys) || (song && song.qualitys) || [];
      // The offered tiers are ranked by the host's quality order, best first,
      // so the picker shows the best one first instead of in the script's order.
      const list = (offered.length ? offered : ['128k', '320k', 'flac'])
        .slice()
        .sort((a, b) => {
          const left = QUALITY_TIERS.indexOf(a);
          const right = QUALITY_TIERS.indexOf(b);
          return (left < 0 ? 99 : left) - (right < 0 ? 99 : right);
        });
      // A tier that is not offered cannot be picked, but the current one must
      // stay visible even when the source does not advertise it (a fallback
      // can resolve at a lower tier than the platform lists).
      const shown = (effective || quality) && !list.includes(effective || quality)
        ? [(effective || quality), ...list]
        : list;
      return h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' } },
        // "最高" is the default: ask for whatever the source can deliver.
        h('button', {
          type: 'button',
          className: 'em-chip',
          'data-active': qualityMode !== 'custom' ? 'true' : 'false',
          title: '最高音质：自动选择能拿到的最高档位',
          onClick: () => changeQuality('best'),
        }, '最高'),
        shown.map((item) => h('button', {
          key: item,
          type: 'button',
          className: 'em-chip',
          'data-active': qualityMode === 'custom' && (effective || quality) === item ? 'true' : 'false',
          title: `切换到 ${item}`,
          onClick: () => changeQuality(item),
        }, item)),
      );
    }

    // ------------------------------------------------------------ main panel

    /**
     * The playback progress slider.
     *
     * The music page and the capsule both have one, and they must behave the
     * same: the same bound, the same drag handling and the same commit rules.
     * Keeping two copies meant a fix in one place silently missed the other.
     *
     * The upper bound is shared between `max` and `value`: if they disagree,
     * an unknown duration pins the thumb at the start and every scrub lands
     * at 0:00.
     */
    function Scrubber({ compact = false }) {
      const position = useStore(playerStore, (state) => state.position);
      const duration = useStore(playerStore, (state) => state.duration);
      const scrubbing = useStore(scrub, (state) => state.active);
      const scrubValue = useStore(scrub, (state) => state.value);
      const sliderMax = Math.max(30, duration || 0, scrubbing ? scrubValue : 0, position);
      const ratio = scrubbing ? (duration ? scrubValue / duration : 0) : (duration ? position / duration : 0);
      const input = h('input', {
        type: 'range',
        className: 'em-range',
        min: 0,
        max: sliderMax,
        step: 0.5,
        // While dragging the slider is driven by the pointer; otherwise by
        // playback. Committing only on release avoids fighting the element.
        value: Math.min(scrubbing ? scrubValue : position, sliderMax),
        onInput: (event) => beginScrub(Number(event.target.value)),
        // The commit reads the scrub store, not the input: the input is
        // controlled and may already show the pre-seek position.
        onChange: () => commitScrub(),
        onPointerUp: () => commitScrub(),
        onKeyUp: () => commitScrub(),
        'aria-label': '播放进度',
        style: compact
          ? { flex: 1 }
          : {
            width: '100%',
            background: `linear-gradient(to right, var(--em-accent) ${ratio * 100}%, color-mix(in srgb, var(--em-text) 18%, transparent) ${ratio * 100}%)`,
          },
      });
      if (compact) {
        return h('div', { className: 'em-row', style: { gap: 8, fontSize: 10.5, color: 'var(--em-dim)' } },
          h('span', null, formatTime(position)),
          input,
          h('span', null, formatTime(duration)));
      }
      return h('div', { className: 'em-col', style: { gap: 4 } },
        input,
        h('div', { className: 'em-row', style: { justifyContent: 'space-between', fontSize: 11, color: 'var(--em-dim)' } },
          h('span', null, formatTime(position)),
          h('span', null, formatTime(duration))));
    }

    /**
     * The queue the player is working through.
     *
     * The capsule's "查看当前播放列表" button asks for this page: it shows
     * what is queued, what is playing, and lets the user jump to any track.
     */
    function QueuePanel() {
      const queue = useStore(playerStore, (state) => state.queue);
      const index = useStore(playerStore, (state) => state.index);
      const current = useStore(playerStore, (state) => state.current);
      const playing = useStore(playerStore, (state) => state.playing);
      const mode = useStore(playerStore, (state) => state.mode);

      if (!queue || queue.length === 0) {
        return h(Empty, {
          icon: 'list',
          title: '播放列表是空的',
          hint: '在搜索结果或音乐库里选一首，播放列表就会出现在这里。',
        });
      }

      return h('div', { className: 'em-col', style: { gap: 10, flex: 1, minHeight: 0 } },
        h('div', { className: 'em-row', style: { gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { fontWeight: 650, fontSize: 13.5 } }, '当前播放列表'),
          h('span', { style: { fontSize: 11.5, color: 'var(--em-dim)' } }, `${queue.length} 首`),
          h('div', { style: { flex: 1 } }),
          h('span', {
            className: 'em-chip',
            'data-active': 'true',
            title: '点击切换播放模式',
            onClick: cycleMode,
          }, modeLabel(mode))),
        h('div', { className: 'em-scroll', style: { flex: 1, minHeight: 0, margin: '0 -6px' } },
          queue.map((song, rowIndex) => h(SongRow, {
            key: `${song.source}:${song.id || song.songmid}:${rowIndex}`,
            song,
            index: rowIndex,
            active: rowIndex === index,
            playing: rowIndex === index && playing,
            showAlbum: false,
            onPlay: () => playAt(rowIndex),
          }))),
      );
    }

    function PanelRoot() {
      // The tab lives in the shared navigation store so the capsule can send
      // the music panel to a page (the queue, the library).
      const nav = useStore(panelNav);
      const tab = nav.tab;
      // Writing to the store keeps the capsule and the panel in step: the
      // capsule sets a tab too, and the panel has to follow it.
      const setTab = useCallback((next) => {
        panelNav.set((state) => ({ tab: next, nonce: state.nonce + 1 }));
      }, []);
      const [ready, setReady] = useState(false);
      // The panel root, focused on click so the keyboard shortcuts work
      // without stealing focus from the chat composer on open.
      const panelRootRef = useRef(null);
      const status = useStore(statusStore, (state) => state.status);
      const current = useStore(playerStore, (state) => state.current);
      const playing = useStore(playerStore, (state) => state.playing);
      const error = useStore(playerStore, (state) => state.error);
      const workspace = window.__DSH_EVERY_MUSIC__ || {};

      useEffect(() => {
        let alive = true;
        (async () => {
          const loaded = await refreshStatus();
          await refreshLibrary();
          if (!alive) return;
          if (loaded && loaded.settings) {
            playerStore.set({
              quality: loaded.settings.quality || '320k',
              qualityMode: loaded.settings.qualityMode === 'custom' ? 'custom' : 'best',
              volume: loaded.settings.volume ?? 0.85,
            });
          }
          setReady(true);
        })();
        return () => { alive = false; };
      }, []);

      const pickFolder = useCallback(async () => {
        try {
          const picked = workspace.pickDirectory ? await workspace.pickDirectory() : null;
          if (!picked) return;
          const dirs = [...new Set([...(library.get().localDirs || []), picked])];
          await api('/api/settings', { method: 'POST', body: { settings: { localDirs: dirs } } });
          await refreshLibrary();
        } catch (pickError) {
          console.error('[dsh-every-music] pick folder failed', pickError);
        }
      }, [workspace]);

      const tabs = [
        { key: 'search', label: '搜索', icon: 'search' },
        { key: 'local', label: '本地音乐', icon: 'folder' },
        { key: 'now', label: '正在播放', icon: 'disc' },
        // The library is a page of its own now, so the music page can manage
        // favourites and playlists without leaving the music panel.
        { key: 'library', label: '音乐库', icon: 'library' },
        // The queue the capsule's "查看当前播放列表" button asks for. It is
        // not a tab in the switcher: it is reached from the capsule, and the
        // switcher stays where the user left it.
      ];

      // The queue page is reachable from the capsule, so it is not one of the
      // tabs in the switcher; it renders instead of them.
      const showingQueue = tab === 'queue';

      return h('div', {
        className: 'em-root',
        onKeyDown: handleMusicKey,
        // Focusable so the shortcuts work after the user clicks anywhere in
        // the panel. `-1` keeps it out of the page's tab order, so the panel
        // does not add a stop for keyboard users.
        //
        // Deliberately NOT `autoFocus`: that would pull focus out of the chat
        // composer the moment the panel opens, which is exactly where the
        // user is usually typing.
        tabIndex: -1,
        ref: panelRootRef,
        onMouseDown: (event) => {
          // Clicking the panel focuses its root, so Space works afterwards.
          // Text fields keep their own focus.
          const target = event.target;
          const tag = String(target && target.tagName || '').toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
          const node = panelRootRef.current;
          if (node && typeof node.focus === 'function') node.focus({ preventScroll: true });
        },
        style: {
          outline: 'none',
          display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
          background: 'radial-gradient(120% 90% at 12% -20%, color-mix(in srgb, var(--em-accent) 16%, transparent), transparent 60%), var(--em-bg)',
        },
      },
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', gap: 12, padding: '14px 18px',
            borderBottom: '1px solid var(--em-line)',
            background: 'color-mix(in srgb, var(--em-layer) 72%, transparent)',
            backdropFilter: 'blur(14px)',
          },
        },
          h('div', {
            style: {
              width: 30, height: 30, borderRadius: 9, display: 'grid', placeItems: 'center',
              background: 'linear-gradient(135deg, var(--em-accent), color-mix(in srgb, var(--em-accent) 40%, #7a4dff))',
              color: '#fff', boxShadow: '0 6px 16px color-mix(in srgb, var(--em-accent) 36%, transparent)',
            },
          }, h(BrandMark, { size: 18 })),
          h('div', { className: 'em-col', style: { gap: 0 } },
            h('div', { style: { fontWeight: 650, fontSize: 14 } }, '音乐'),
            h('div', { style: { fontSize: 11, color: 'var(--em-dim)' } },
              ready
                ? `${(status?.platforms || []).length} 个平台 · ${(status?.sources || []).filter((s) => s.enabled).length} 个音源`
                : '正在连接…'),
          ),
          h('div', { style: { flex: 1 } }),
        ),
        error ? h('div', {
          style: {
            margin: '10px 18px 0', padding: '8px 12px', borderRadius: 10, fontSize: 12,
            background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff6b6b) 14%, transparent)',
            border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #ff6b6b) 34%, transparent)',
            color: 'var(--dsw-alias-state-error-primary, #ff8a8a)',
          },
        }, error) : null,
        h('div', { style: { display: 'flex', gap: 4, padding: '10px 14px 2px' } },
          tabs.map((item) => h('button', {
            key: item.key,
            type: 'button',
            className: 'em-btn',
            'data-variant': tab === item.key ? 'primary' : 'ghost',
            style: { borderRadius: 999, padding: '5px 12px' },
            onClick: () => setTab(item.key),
          }, h(Icon, { name: item.icon, size: 14 }), item.label)),
        ),
        h('div', {
          className: 'em-fade-in',
          style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '10px 18px 16px' },
        },
          tab === 'search'
            ? h(SearchPanel)
            : tab === 'local'
              ? h(LocalPanel, { onPickFolder: pickFolder })
              : tab === 'library'
                // The in-page library can switch to the now-playing view, so
                // it needs to know how to get there.
                ? h(LibraryPanel, { embedded: true, onShowNowPlaying: () => setTab('now') })
                : showingQueue
                  // The capsule's queue button lands here.
                  ? h(QueuePanel)
                // The now-playing view opens the library in place, so the
                // user does not have to leave the music page for it.
                : h(NowPlayingPanel, { onOpenLibrary: () => setTab('library') }),
        ),
        current
          ? h('div', {
            style: {
              display: 'flex', alignItems: 'center', gap: 10, padding: '9px 18px',
              borderTop: '1px solid var(--em-line)',
              background: 'color-mix(in srgb, var(--em-layer) 84%, transparent)',
            },
          },
            h(Cover, { song: current, size: 34 }),
            h('div', { className: 'em-col', style: { minWidth: 0, flex: 1 } },
              h('div', { className: 'em-ellipsis', style: { fontSize: 12.5, fontWeight: 550 } }, current.name),
              h('div', { className: 'em-ellipsis', style: { fontSize: 11, color: 'var(--em-dim)' } }, current.singer),
            ),
            h(IconBtn, { icon: playing ? 'pause' : 'play', size: 18, label: playing ? '暂停' : '播放', onClick: togglePlay }),
            h(IconBtn, { icon: 'next', size: 16, label: '下一首', onClick: nextTrack }),
            h(QualityPicker, { song: current }))
          : null,
      );
    }

    // ------------------------------------------------------- right-sidebar

    function LibraryPanel({ embedded = false, onShowNowPlaying } = {}) {
      const favorites = useStore(library, (state) => state.favorites);
      const playlists = useStore(library, (state) => state.playlists);
      const local = useStore(library, (state) => state.local);
      const loading = useStore(library, (state) => state.loading);
      const [section, setSection] = useState('favorites');
      // Which screen the panel shows: the library lists, or the now-playing
      // view. The sidebar combines them in one tab; the embedded music page
      // switches to its own now-playing tab through `onShowNowPlaying`.
      const [view, setView] = useState('library');
      const [openPlaylist, setOpenPlaylist] = useState('');
      const [creating, setCreating] = useState(false);
      const [name, setName] = useState('');
      const [renaming, setRenaming] = useState('');
      const current = useStore(playerStore, (state) => state.current);
      const position = useStore(playerStore, (state) => state.position);
      const lyrics = useStore(playerStore, (state) => state.lyrics);
      const lyricIndex = useStore(playerStore, (state) => state.lyricIndex);
      const provider = useStore(playerStore, (state) => state.providerName);
      const effectiveQuality = useStore(playerStore, (state) => state.effectiveQuality);

      useEffect(() => { refreshLibrary(); }, []);

      const create = async () => {
        const title = name.trim();
        if (!title) { setCreating(false); return; }
        try {
          const result = await api('/api/playlists', { method: 'POST', body: { name: title } });
          setName('');
          setCreating(false);
          await refreshLibrary();
          if (result.playlist) setOpenPlaylist(result.playlist.id);
        } catch (error) {
          console.error(error);
        }
      };

      const sections = [
        { key: 'favorites', label: '收藏', icon: 'heart', count: favorites.length },
        { key: 'playlists', label: '歌单', icon: 'list', count: playlists.length },
        { key: 'local', label: '本地', icon: 'folder', count: local.length },
        { key: 'online', label: '导入歌单', icon: 'source', count: null },
      ];

      const activePlaylist = playlists.find((row) => row.id === openPlaylist);

      const openNow = () => {
        if (onShowNowPlaying) onShowNowPlaying();
        else setView('now');
      };

      if (view === 'now') {
        return h('div', {
          className: 'em-root',
          style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--em-bg)' },
        },
          h('div', { style: { padding: '12px 14px 10px', borderBottom: '1px solid var(--em-line)' } },
            h('div', { className: 'em-row', style: { gap: 8 } },
              h(IconBtn, { icon: 'chevronDown', size: 15, label: '返回音乐库', title: '返回音乐库', onClick: () => setView('library') }),
              h('div', { style: { fontWeight: 650, fontSize: 13.5 } }, '正在播放'),
              h('div', { style: { flex: 1 } }),
              loading ? h(Icon, { name: 'refresh', size: 14, className: 'em-spin' }) : null,
              h(IconBtn, { icon: 'refresh', size: 15, label: '刷新', onClick: refreshLibrary }),
            ),
          ),
          h(SidebarNowPlaying),
        );
      }

      return h('div', {
        className: 'em-root',
        style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: 'var(--em-bg)' },
      },
        h('div', { style: { padding: '12px 14px 10px', borderBottom: '1px solid var(--em-line)' } },
          h('div', { className: 'em-row', style: { gap: 8 } },
            h(Icon, { name: 'library', size: 16 }),
            h('div', { style: { fontWeight: 650, fontSize: 13.5 } }, '音乐库'),
            h('div', { style: { flex: 1 } }),
            loading ? h(Icon, { name: 'refresh', size: 14, className: 'em-spin' }) : null,
            h(IconBtn, { icon: 'disc', size: 15, label: '正在播放', title: '正在播放', onClick: openNow }),
            h(IconBtn, { icon: 'refresh', size: 15, label: '刷新', onClick: refreshLibrary }),
          ),
          h('div', { className: 'em-row', style: { gap: 4, marginTop: 10 } },
            sections.map((item) => h('button', {
              key: item.key,
              type: 'button',
              className: 'em-chip',
              'data-active': section === item.key ? 'true' : 'false',
              onClick: () => { setSection(item.key); setOpenPlaylist(''); },
            }, `${item.label} ${item.count}`)),
            h('div', { style: { flex: 1 } }),
            section === 'playlists'
              ? h(IconBtn, { icon: 'plus', size: 16, label: '新建歌单', onClick: () => setCreating(true) })
              : null,
          ),
        ),
        creating
          ? h('div', { className: 'em-row', style: { gap: 6, padding: '10px 14px 0' } },
            h('input', {
              className: 'em-input',
              autoFocus: true,
              placeholder: '歌单名称',
              value: name,
              onChange: (event) => setName(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') create();
                if (event.key === 'Escape') { setCreating(false); setName(''); }
              },
            }),
            h(Btn, { variant: 'primary', onClick: create }, '创建'))
          : null,
        h('div', { className: 'em-scroll', style: { flex: 1, minHeight: 0, padding: '10px 10px 16px' } },
          section === 'favorites'
            ? (favorites.length === 0
              ? h(Empty, { icon: 'heart', title: '还没有收藏', hint: '在歌曲行上点 ♥ 就能收藏，收藏的曲目会出现在这里。' })
              : favorites.map((song, index) => h(LibraryRow, {
                key: song.id,
                song,
                index,
                queue: favorites,
                current,
                onRemove: async () => {
                  await api('/api/favorites', { method: 'DELETE', body: { id: song.id } });
                  await refreshLibrary();
                },
                removeLabel: '取消收藏',
              })))
            : section === 'playlists'
              ? (openPlaylist && activePlaylist
                ? h(PlaylistDetail, {
                  playlist: activePlaylist,
                  current,
                  renaming,
                  setRenaming,
                  onBack: () => { setOpenPlaylist(''); setRenaming(''); },
                  onRename: async (value) => {
                    await api('/api/playlists', { method: 'PATCH', body: { id: activePlaylist.id, name: value } });
                    setRenaming('');
                    await refreshLibrary();
                  },
                  onDelete: async () => {
                    await api('/api/playlists', { method: 'DELETE', body: { id: activePlaylist.id } });
                    setOpenPlaylist('');
                    await refreshLibrary();
                  },
                  onRemoveSong: async (songId) => {
                    await api('/api/playlists/remove', { method: 'POST', body: { id: activePlaylist.id, songId } });
                    await refreshLibrary();
                  },
                })
                : (playlists.length === 0
                  ? h(Empty, { icon: 'list', title: '还没有歌单', hint: '点右上角 + 新建一个歌单，然后把喜欢的曲子加进去。' })
                  : playlists.map((playlist) => h('button', {
                    key: playlist.id,
                    type: 'button',
                    className: 'em-hoverable',
                    onClick: () => setOpenPlaylist(playlist.id),
                    style: {
                      width: '100%', textAlign: 'left', display: 'flex', alignItems: 'center', gap: 10,
                      padding: '9px 10px', borderRadius: 10, border: 'none', background: 'transparent',
                      color: 'inherit', cursor: 'pointer', font: 'inherit',
                    },
                  },
                    h('div', {
                      style: {
                        width: 38, height: 38, borderRadius: 9, display: 'grid', placeItems: 'center',
                        background: 'color-mix(in srgb, var(--em-accent) 16%, transparent)',
                      },
                    }, h(Icon, { name: 'list', size: 17 })),
                    h('div', { className: 'em-col', style: { minWidth: 0, flex: 1 } },
                      h('div', { className: 'em-ellipsis', style: { fontWeight: 550 } }, playlist.name),
                      h('div', { style: { fontSize: 11, color: 'var(--em-dim)' } }, `${playlist.songs.length} 首`)),
                    h(Icon, { name: 'chevronDown', size: 15, style: { transform: 'rotate(-90deg)', opacity: .5 } }))))
              )
              : section === 'online'
                ? h(OnlineImportPanel, { onImported: refreshLibrary })
                : section === 'local'
                ? (local.length === 0
                  ? h(Empty, {
                    icon: 'folder',
                    title: '本地库是空的',
                    hint: '在主面板的「本地音乐」里添加目录并扫描，扫描结果会同步到这里。',
                  })
                  : local.map((track, index) => h(LibraryRow, {
                    key: track.id,
                    song: track,
                    index,
                    queue: local,
                    current,
                  })))
                : null,
        ),
        // The footer carries what is playing, so the library is never a dead
        // end: the arrow next to it swaps the whole view for the now-playing
        // screen.
        h('div', {
          style: {
            borderTop: '1px solid var(--em-line)', padding: '9px 14px',
            display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--em-dim)',
          },
        },
          h(BrandMark, { size: 13 }),
          h('div', { className: 'em-col', style: { minWidth: 0, flex: 1, gap: 1 } },
            h('span', { className: 'em-ellipsis', style: { color: 'var(--em-text)' } },
              current ? current.name : '双击曲目即可播放'),
            // The current lyric line, when there is one.
            h('span', { className: 'em-ellipsis', style: { fontSize: 10.5 } },
              current && lyrics.length && lyricIndex >= 0 && lyrics[lyricIndex]
                ? (lyrics[lyricIndex].text || '♪')
                : (current ? `${provider || '—'}${effectiveQuality ? ' · ' + effectiveQuality : ''}` : '还没有播放任何内容'))),
          // The arrow always works: on the music page it switches to the page's
          // own now-playing tab; in the sidebar it swaps this panel's view.
          h(IconBtn, {
            icon: 'chevronUp',
            size: 16,
            label: '切换到正在播放',
            title: '切换到正在播放',
            onClick: openNow,
          }),
        ),
      );
    }

    /**
     * Online chart / playlist import (Luoxue's "Online list").
     *
     * Two ways in: pick a curated chart, or paste a NetEase playlist link. Both
     * import into a normal playlist, so playback still runs through the source
     * scripts exactly like a manual search result.
     */
    function OnlineImportPanel({ onImported }) {
      const [lists, setLists] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState('');
      const [url, setUrl] = useState('');
      // The chart that is open, and its tracks. A chart can be browsed and
      // played directly; importing it into a playlist is a separate action.
      const [openList, setOpenList] = useState(null);
      const [tracks, setTracks] = useState(null);

      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const data = await api('/api/online/lists');
            if (alive) setLists(data.lists || []);
          } catch (loadError) {
            if (alive) setError(loadError.message);
          }
        })();
        return () => { alive = false; };
      }, []);

      const importOne = async (id, label) => {
        setBusy(id);
        setError('');
        try {
          const result = await api('/api/online/import', { method: 'POST', body: { id } });
          if (onImported) await onImported();
          setUrl('');
          setError(`已导入「${result.playlist ? result.playlist.name : label}」${result.added} 首`);
        } catch (importError) {
          setError(`导入失败：${importError.message}`);
        } finally {
          setBusy('');
        }
      };

      /**
       * Open a chart and load its tracks.
       *
       * The host already knows how to read a playlist's tracks and convert
       * them into ordinary search rows, so the chart plays through the same
       * source path as everything else.
       */
      const browseList = async (list) => {
        setBusy(list.id);
        setError('');
        setOpenList(list);
        setTracks(null);
        try {
          const data = await api('/api/online/list', { method: 'POST', body: { id: list.id, limit: 100 } });
          setTracks(data.songs || []);
        } catch (loadError) {
          setError(`读取榜单失败：${loadError.message}`);
          setTracks([]);
        } finally {
          setBusy('');
        }
      };

      if (error && !lists) {
        return h(Empty, { icon: 'source', title: '导入歌单不可用', hint: error });
      }
      if (!lists) {
        return h('div', { className: 'em-col', style: { gap: 8, padding: '10px 4px' } },
          Array.from({ length: 4 }).map((_, index) => h('div', {
            key: index,
            className: 'em-pulse',
            style: { height: 44, borderRadius: 10, background: 'color-mix(in srgb, var(--em-text) 6%, transparent)' },
          })));
      }

      // An open chart takes over the panel: its tracks are browsable and
      // playable, and the header offers the way back.
      if (openList) {
        return h('div', { className: 'em-col', style: { gap: 10, flex: 1, minHeight: 0 } },
          h('div', { className: 'em-row', style: { gap: 8, flexWrap: 'wrap' } },
            h(IconBtn, { icon: 'chevronDown', size: 15, label: '返回榜单列表', onClick: () => { setOpenList(null); setTracks(null); } }),
            h(Cover, { song: { img: openList.cover }, size: 32, radius: 8 }),
            h('div', { className: 'em-col', style: { minWidth: 0, flex: 1, gap: 0 } },
              h('div', { className: 'em-ellipsis', style: { fontWeight: 600, fontSize: 13 } }, openList.name),
              h('div', { style: { fontSize: 11, color: 'var(--em-dim)' } },
                tracks ? `${tracks.length} 首` : '读取中…')),
            h(Btn, {
              disabled: Boolean(busy),
              onClick: () => importOne(openList.id, openList.name),
            }, busy === openList.id ? '导入中…' : '导入到歌单')),
          error ? h('div', { style: { fontSize: 11.5, color: 'var(--em-dim)' } }, error) : null,
          h('div', { className: 'em-scroll', style: { flex: 1, minHeight: 0, margin: '0 -6px' } },
            !tracks
              ? Array.from({ length: 6 }).map((_, index) => h('div', {
                key: index,
                className: 'em-pulse',
                style: { height: 52, margin: '6px 8px', borderRadius: 10, background: 'color-mix(in srgb, var(--em-text) 6%, transparent)' },
              }))
              : tracks.length === 0
                ? h(Empty, { icon: 'list', title: '这个榜单没有曲目', hint: '换个榜单试试。' })
                : tracks.map((song, index) => h(SongRow, {
                  key: `${song.source}:${song.songmid || song.id}:${index}`,
                  song,
                  index,
                  active: false,
                  playing: false,
                  onPlay: () => playSong(song, tracks, index),
                }))),
        );
      }

      return h('div', { className: 'em-col', style: { gap: 10 } },
        h('div', { className: 'em-row', style: { gap: 6 } },
          h('input', {
            className: 'em-input',
            placeholder: '粘贴网易云歌单链接或 ID',
            value: url,
            onChange: (event) => setUrl(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter' && url.trim()) importOne(url.trim(), url); },
          }),
          h(Btn, {
            variant: 'primary',
            disabled: !url.trim() || Boolean(busy),
            onClick: () => importOne(url.trim(), url),
          }, '导入')),
        error ? h('div', {
          style: { fontSize: 11.5, color: 'var(--em-dim)', padding: '2px 2px' },
        }, error) : null,
        h('div', { style: { fontSize: 11, color: 'var(--em-dim)', paddingTop: 2 } }, '热门榜单'),
        ...lists.map((list) => h('div', {
          key: list.id,
          className: 'em-hoverable',
          style: {
            display: 'flex', alignItems: 'center', gap: 10,
            padding: '7px 8px', borderRadius: 10,
          },
        },
          // Clicking the chart opens it; the import button is separate, so
          // browsing and importing are two deliberate actions.
          h('button', {
            type: 'button',
            disabled: Boolean(busy),
            onClick: () => browseList(list),
            style: {
              display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0,
              textAlign: 'left', border: 'none', background: 'transparent',
              color: 'inherit', cursor: busy ? 'progress' : 'pointer', font: 'inherit', padding: 0,
            },
          },
            h(Cover, { song: { img: list.cover }, size: 36, radius: 9 }),
            h('div', { className: 'em-col', style: { minWidth: 0, flex: 1 } },
              h('div', { className: 'em-ellipsis', style: { fontWeight: 550, fontSize: 12.5 } }, list.name),
              h('div', { style: { fontSize: 11, color: 'var(--em-dim)' } }, list.description || '榜单'))),
          h(IconBtn, {
            icon: 'plus',
            size: 15,
            label: `导入 ${list.name}`,
            title: `导入 ${list.name} 到歌单`,
            onClick: () => importOne(list.id, list.name),
          }),
        )),
      );
    }

    function LibraryRow({ song, index, queue, current, onRemove, removeLabel }) {
      const isCurrent = current && current.id === song.id;
      return h('div', {
        className: 'em-hoverable',
        'data-active': isCurrent ? 'true' : 'false',
        style: {
          display: 'flex', alignItems: 'center', gap: 9, padding: '7px 8px', borderRadius: 10,
          background: isCurrent ? 'color-mix(in srgb, var(--em-accent) 13%, transparent)' : 'transparent',
        },
      },
        h('div', { style: { cursor: 'pointer', flex: 'none' }, onClick: () => playSong(song, queue, index) },
          h(Cover, { song, size: 36 })),
        h('div', {
          className: 'em-col',
          style: { minWidth: 0, flex: 1, cursor: 'pointer' },
          onClick: () => playSong(song, queue, index),
        },
          h('div', { className: 'em-ellipsis', style: { fontSize: 12.5, fontWeight: isCurrent ? 600 : 500 } }, song.name),
          h('div', { className: 'em-ellipsis', style: { fontSize: 11, color: 'var(--em-dim)' } }, song.singer || '未知歌手')),
        h('div', { className: 'em-row', style: { gap: 0 } },
          h(IconBtn, {
            icon: 'download',
            size: 14,
            label: '下载到本地',
            title: '下载到本地',
            onClick: (event) => { event.stopPropagation(); downloadSong(song); },
          }),
          h(IconBtn, {
            icon: 'plus',
            size: 15,
            label: '加入歌单',
            onClick: async (event) => {
              event.stopPropagation();
              const list = library.get().playlists;
              if (!list.length) return;
              await addToPlaylist(list[0].id, song).catch(() => {});
            },
          }),
          onRemove
            ? h(IconBtn, {
              icon: 'close',
              size: 14,
              label: removeLabel || '移除',
              onClick: (event) => { event.stopPropagation(); onRemove(); },
            })
            : null,
        ),
      );
    }

    function PlaylistDetail({ playlist, current, renaming, setRenaming, onBack, onRename, onDelete, onRemoveSong }) {
      const [draft, setDraft] = useState(playlist.name);
      useEffect(() => { setDraft(playlist.name); }, [playlist.name]);
      return h('div', { className: 'em-col', style: { gap: 10 } },
        h('div', { className: 'em-row', style: { gap: 6 } },
          h(IconBtn, { icon: 'chevronDown', size: 16, label: '返回', style: { transform: 'rotate(90deg)' }, onClick: onBack }),
          renaming
            ? h('input', {
              className: 'em-input',
              value: draft,
              autoFocus: true,
              onChange: (event) => setDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') onRename(draft);
                if (event.key === 'Escape') setRenaming(false);
              },
            })
            : h('div', { className: 'em-col', style: { minWidth: 0, flex: 1 } },
              h('div', { className: 'em-ellipsis', style: { fontWeight: 650 } }, playlist.name),
              h('div', { style: { fontSize: 11, color: 'var(--em-dim)' } }, `${playlist.songs.length} 首`)),
          h(IconBtn, { icon: 'edit', size: 15, label: '重命名', onClick: () => setRenaming(true) }),
          h(IconBtn, { icon: 'trash', size: 15, label: '删除歌单', style: { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' }, onClick: onDelete }),
        ),
        playlist.songs.length === 0
          ? h(Empty, { icon: 'list', title: '歌单还是空的', hint: '在任意曲目行上点 + 选择这个歌单即可加入。' })
          : playlist.songs.map((song, index) => h(LibraryRow, {
            key: song.id,
            song,
            index,
            queue: playlist.songs,
            current,
            removeLabel: '从歌单移除',
            onRemove: () => onRemoveSong(song.id),
          })),
      );
    }

    // ---------------------------------------------------------- settings page

    function SettingsSection() {
      const status = useStore(statusStore, (state) => state.status);
      const [busy, setBusy] = useState('');
      const [message, setMessage] = useState('');
      const [sourcePath, setSourcePath] = useState('');
      const [pasted, setPasted] = useState('');
      const [showPaste, setShowPaste] = useState(false);
      const [manualDir, setManualDir] = useState('');
      const settings = (status && status.settings) || {};
      const fileInput = useRef(null);
      const workspace = window.__DSH_EVERY_MUSIC__ || {};

      // The download directory input is local because it is only saved on
      // Enter or the 保存 button; when the host reports a saved value it is
      // loaded back into the field.
      const [downloadDir, setDownloadDir] = useState('');
      const savedDownloadDir = settings.downloadDir || '';
      useEffect(() => { setDownloadDir(savedDownloadDir); }, [savedDownloadDir]);

      useEffect(() => { refreshStatus(); refreshLibrary(); }, []);

      const patch = async (next) => {
        try {
          await api('/api/settings', { method: 'POST', body: { settings: next } });
          await refreshStatus();
        } catch (error) {
          setMessage(error.message);
        }
      };

      const importFile = async (file) => {
        if (!file) return;
        setBusy('import');
        setMessage('');
        try {
          const content = await file.text();
          await api('/api/sources/import', { method: 'POST', body: { content, name: file.name.replace(/\.js$/i, '') } });
          await refreshStatus();
          setMessage(`已导入音源：${file.name}`);
        } catch (error) {
          setMessage(`导入失败：${error.message}`);
        } finally {
          setBusy('');
        }
      };

      const importPath = async () => {
        if (!sourcePath.trim()) return;
        setBusy('import');
        setMessage('');
        try {
          await api('/api/sources/import', { method: 'POST', body: { path: sourcePath.trim() } });
          setSourcePath('');
          await refreshStatus();
          setMessage('音源已导入');
        } catch (error) {
          setMessage(`导入失败：${error.message}`);
        } finally {
          setBusy('');
        }
      };

      const importPasted = async () => {
        if (!pasted.trim()) return;
        setBusy('import');
        setMessage('');
        try {
          await api('/api/sources/import', { method: 'POST', body: { content: pasted } });
          setPasted('');
          setShowPaste(false);
          await refreshStatus();
          setMessage('音源已导入');
        } catch (error) {
          setMessage(`导入失败：${error.message}`);
        } finally {
          setBusy('');
        }
      };

      /**
       * Move a source up or down the list, which is its priority.
       *
       * The host stores the order and walks it when it resolves a playback
       * URL, so the reorder is persisted there rather than kept locally.
       *
       * @param {number} index the row's current position
       * @param {number} delta `-1` to move up, `1` to move down
       */
      const moveSource = async (index, delta) => {
        const ids = sources.map((row) => row.id);
        const target = index + delta;
        if (target < 0 || target >= ids.length) return;
        const [moved] = ids.splice(index, 1);
        ids.splice(target, 0, moved);
        setBusy('reorder');
        try {
          await api('/api/sources/reorder', { method: 'POST', body: { ids } });
          await refreshStatus();
        } catch (error) {
          setMessage(`调整优先级失败：${error.message}`);
        } finally {
          setBusy('');
        }
      };

      const row = (label, hint, control) => h('div', { className: 'em-setting' },
        h('div', { className: 'em-col', style: { gap: 1 } },
          h('div', { style: { fontWeight: 550 } }, label),
          hint ? h('div', { style: { fontSize: 11.5, color: 'var(--em-dim)' } }, hint) : null),
        h('div', null, control));

      const qualities = (status && status.qualities) || ['128k', '320k', 'flac'];
      const qualityMode = settings.qualityMode === 'custom' ? 'custom' : 'best';
      const sources = (status && status.sources) || [];

      return h('div', { className: 'em-root', style: { padding: '4px 2px 24px', display: 'flex', flexDirection: 'column', gap: 18 } },
        h('div', { className: 'em-col', style: { gap: 4 } },
          h('div', { style: { fontSize: 16, fontWeight: 650 } }, '音乐'),
          h('div', { style: { fontSize: 12, color: 'var(--em-dim)' } },
            '本地音乐、洛雪自定义音源的在线播放、歌单与收藏。播放地址由音源脚本解析，插件本身不内置任何平台密钥。'),
        ),

        message ? h('div', {
          style: {
            padding: '8px 12px', borderRadius: 10, fontSize: 12,
            background: 'color-mix(in srgb, var(--em-accent) 12%, transparent)',
            border: '1px solid color-mix(in srgb, var(--em-accent) 28%, transparent)',
          },
        }, message) : null,

        h('div', { className: 'em-card' },
          h('div', { style: { fontWeight: 650, marginBottom: 4 } }, '播放'),
          row('默认音质', '「最高」自动取能拿到的最高音质；「自定义」可指定档位。',
              h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' } },
                h('button', {
                  type: 'button',
                  className: 'em-chip',
                  'data-active': qualityMode !== 'custom' ? 'true' : 'false',
                  title: '自动选择能拿到的最高音质',
                  onClick: () => { playerStore.set({ qualityMode: 'best' }); patch({ qualityMode: 'best' }); },
                }, '最高'),
                h('button', {
                  type: 'button',
                  className: 'em-chip',
                  'data-active': qualityMode === 'custom' ? 'true' : 'false',
                  title: '手动选择音质档位',
                  onClick: () => { playerStore.set({ qualityMode: 'custom' }); patch({ qualityMode: 'custom' }); },
                }, '自定义'))),
          qualityMode === 'custom'
            ? row('自定义音质', '「自定义」时请求的档位；音源不支持时按下方开关降级。',
              h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' } },
                qualities.map((quality) => h('button', {
                  key: quality,
                  type: 'button',
                  className: 'em-chip',
                  'data-active': settings.quality === quality ? 'true' : 'false',
                  onClick: () => {
                    playerStore.set({ quality, qualityMode: 'custom' });
                    patch({ quality, qualityMode: 'custom' });
                  },
                }, quality))))
            : null,
          row('音质自动降级', '首选音质拿不到时，依次尝试更低音质。',
            h(Switch, { on: settings.qualityFallback !== false, label: '音质自动降级', onChange: (value) => patch({ qualityFallback: value }) })),
          row('播放模式', '一首播完后如何继续：顺序、随机、单曲循环或列表循环。',
            h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' } },
              ((status && status.playModes) || ['order', 'shuffle', 'repeat-one', 'repeat-all']).map((mode) => h('button', {
                key: mode,
                type: 'button',
                className: 'em-chip',
                'data-active': (settings.playMode || 'order') === mode ? 'true' : 'false',
                title: modeLabel(mode),
                onClick: () => {
                  playerStore.set({ mode });
                  patch({ playMode: mode });
                },
              }, modeLabel(mode))))),
          row('歌词翻译', '在原歌词下方显示平台提供的翻译（网易云、QQ、酷狗支持）。',
            h(Switch, { on: settings.lyricTranslation === true, label: '歌词翻译', onChange: (value) => patch({ lyricTranslation: value }) })),
          row('歌词罗马音', '在原歌词下方显示罗马音（酷狗提供）。',
            h(Switch, { on: settings.lyricRomanization === true, label: '歌词罗马音', onChange: (value) => patch({ lyricRomanization: value }) })),
          row('音量', null,
            h('input', {
              type: 'range',
              className: 'em-range',
              min: 0,
              max: 1,
              step: 0.01,
              value: Number(settings.volume ?? 0.85),
              style: { width: 140 },
              onChange: (event) => {
                const volume = Number(event.target.value);
                playerStore.set({ volume });
                audio && (audio.volume = volume);
                patch({ volume });
              },
            })),
          row('下载目录', `下载的歌曲保存在这里；留空则用默认目录：${(status && status.downloadDir) || '自动选择'}`,
            h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap', justifyContent: 'flex-end' } },
              h('input', {
                className: 'em-input',
                style: { width: 240 },
                placeholder: (status && status.downloadDir) || '默认目录',
                value: downloadDir,
                onChange: (event) => setDownloadDir(event.target.value),
                onKeyDown: (event) => { if (event.key === 'Enter') patch({ downloadDir: downloadDir.trim() }); },
              }),
              h(Btn, { onClick: () => patch({ downloadDir: downloadDir.trim() }) }, '保存'),
              settings.downloadDir
                ? h(Btn, { onClick: () => { setDownloadDir(''); patch({ downloadDir: '' }); } }, '恢复默认')
                : null)),
        ),

        h('div', { className: 'em-card' },
          h('div', { className: 'em-row', style: { marginBottom: 6 } },
            h('div', { style: { fontWeight: 650 } }, '音源脚本'),
            h('div', { style: { flex: 1 } }),
            h('input', {
              ref: fileInput,
              type: 'file',
              accept: '.js,text/javascript',
              style: { display: 'none' },
              onChange: (event) => {
                const file = event.target.files && event.target.files[0];
                importFile(file);
                event.target.value = '';
              },
            }),
            h(Btn, { variant: 'primary', onClick: () => fileInput.current && fileInput.current.click(), disabled: busy === 'import' },
              h(Icon, { name: busy === 'import' ? 'refresh' : 'upload', size: 14, className: busy === 'import' ? 'em-spin' : undefined }),
              '导入 .js 音源'),
            h(Btn, { onClick: () => setShowPaste((value) => !value) }, showPaste ? '收起粘贴' : '粘贴源码'),
          ),
          h('div', { style: { fontSize: 11.5, color: 'var(--em-dim)', marginBottom: 8 } },
            '遵循洛雪音乐自定义源协议：脚本通过 globalThis.lx 注册，musicUrl 返回纯字符串地址。内置音源随插件提供，可禁用但不可删除。'
            + '列表顺序即优先级：靠上的音源先被尝试。'),
          showPaste ? h('div', { className: 'em-col', style: { gap: 6, marginBottom: 10 } },
            h('textarea', {
              className: 'em-input',
              rows: 6,
              placeholder: '把 .js 音源的全部内容粘贴到这里',
              value: pasted,
              style: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11.5, resize: 'vertical' },
              onChange: (event) => setPasted(event.target.value),
            }),
            h('div', { className: 'em-row', style: { gap: 6 } },
              h(Btn, { variant: 'primary', onClick: importPasted, disabled: !pasted.trim() || busy === 'import' }, '导入这段源码'),
              h(Btn, { onClick: () => { setPasted(''); setShowPaste(false); } }, '取消'))) : null,
          h('div', { className: 'em-row', style: { gap: 6, marginBottom: 10 } },
            h('input', {
              className: 'em-input',
              placeholder: '或者填写本机 .js 文件的绝对路径',
              value: sourcePath,
              onChange: (event) => setSourcePath(event.target.value),
              onKeyDown: (event) => { if (event.key === 'Enter') importPath(); },
            }),
            h(Btn, { onClick: importPath, disabled: !sourcePath.trim() || busy === 'import' }, '从路径导入')),
          sources.length === 0
            ? h('div', { style: { fontSize: 12, color: 'var(--em-dim)' } }, '没有音源，在线播放不可用。')
            : sources.map((source, sourceIndex) => h('div', {
              key: source.id,
              style: {
                display: 'flex', alignItems: 'center', gap: 10, padding: '9px 10px', marginTop: 6,
                borderRadius: 10, border: '1px solid var(--em-line)', background: 'var(--em-layer2)',
              },
            },
              // Priority: the list order is the order the sources are tried
              // in, so the first one that can answer a platform wins.
              h('div', { className: 'em-col', style: { gap: 0, flex: 'none' } },
                h(IconBtn, {
                  icon: 'chevronUp',
                  size: 12,
                  label: '上移（提高优先级）',
                  title: '上移（提高优先级）',
                  disabled: sourceIndex === 0,
                  style: { opacity: sourceIndex === 0 ? .3 : 1 },
                  onClick: () => moveSource(sourceIndex, -1),
                }),
                h(IconBtn, {
                  icon: 'chevronDown',
                  size: 12,
                  label: '下移（降低优先级）',
                  title: '下移（降低优先级）',
                  disabled: sourceIndex === sources.length - 1,
                  style: { opacity: sourceIndex === sources.length - 1 ? .3 : 1 },
                  onClick: () => moveSource(sourceIndex, 1),
                })),
              h('div', {
                style: {
                  width: 30, height: 30, borderRadius: 8, display: 'grid', placeItems: 'center',
                  background: source.enabled ? 'color-mix(in srgb, var(--em-accent) 18%, transparent)' : 'color-mix(in srgb, var(--em-text) 8%, transparent)',
                },
              }, h(Icon, { name: 'source', size: 15 })),
              h('div', { className: 'em-col', style: { minWidth: 0, flex: 1, gap: 1 } },
                h('div', { className: 'em-row', style: { gap: 6, minWidth: 0 } },
                  h('span', { className: 'em-ellipsis', style: { fontWeight: 550 } }, source.name),
                  source.builtin ? h('span', { style: { fontSize: 10, padding: '0 6px', borderRadius: 999, border: '1px solid var(--em-line2)', color: 'var(--em-dim)' } }, '内置') : null,
                  source.version ? h('span', { style: { fontSize: 10.5, color: 'var(--em-dim)' } }, source.version) : null),
                h('div', { style: { fontSize: 11, color: 'var(--em-dim)' }, className: 'em-ellipsis' },
                  source.error
                    ? `错误：${source.error}`
                    : (source.platforms || []).map((platform) => `${platform.name}(${platform.qualitys.length})`).join(' · ') || '未注册任何平台'),
              ),
              h(Switch, {
                on: source.enabled,
                label: `启用 ${source.name}`,
                onChange: async (value) => {
                  try {
                    await api('/api/sources/toggle', { method: 'POST', body: { id: source.id, enabled: value } });
                    await refreshStatus();
                  } catch (error) {
                    setMessage(`切换失败：${error.message}`);
                  }
                },
              }),
              h(IconBtn, {
                icon: 'refresh',
                size: 15,
                label: '重新加载',
                onClick: async () => {
                  try {
                    await api('/api/sources/reload', { method: 'POST', body: { id: source.id } });
                    await refreshStatus();
                    setMessage(`${source.name} 已重新加载`);
                  } catch (error) {
                    setMessage(`重新加载失败：${error.message}`);
                  }
                },
              }),
              source.builtin ? null : h(IconBtn, {
                icon: 'trash',
                size: 15,
                label: '删除音源',
                style: { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' },
                onClick: async () => {
                  try {
                    await api('/api/sources/remove', { method: 'POST', body: { id: source.id } });
                    await refreshStatus();
                  } catch (error) {
                    setMessage(`删除失败：${error.message}`);
                  }
                },
              }),
            )),
        ),

        h('div', { className: 'em-card' },
          h('div', { style: { fontWeight: 650, marginBottom: 6 } }, '本地音乐'),
          (settings.localDirs || []).length
            ? (settings.localDirs || []).map((dir) => h('div', {
              key: dir,
              className: 'em-row',
              style: { gap: 8, padding: '7px 0', borderBottom: '1px solid var(--em-line)' },
            },
              h(Icon, { name: 'folder', size: 15, style: { color: 'var(--em-dim)' } }),
              h('div', { className: 'em-ellipsis', style: { flex: 1, fontSize: 12 } }, dir),
              h(IconBtn, {
                icon: 'close',
                size: 14,
                label: '移除目录',
                onClick: async () => {
                  await patch({ localDirs: (settings.localDirs || []).filter((row) => row !== dir) });
                  await refreshLibrary();
                },
              })))
            : h('div', { style: { fontSize: 12, color: 'var(--em-dim)', padding: '4px 0 8px' } }, '还没有目录。'),
          h('div', { className: 'em-row', style: { gap: 6, marginTop: 10 } },
            h(Btn, {
              onClick: async () => {
                const picked = workspace.pickDirectory ? await workspace.pickDirectory() : null;
                if (!picked) return;
                await patch({ localDirs: [...new Set([...(settings.localDirs || []), picked])] });
                await refreshLibrary();
              },
            }, h(Icon, { name: 'folder', size: 14 }), '选择文件夹'),
            h('input', {
              className: 'em-input',
              placeholder: '或手动填写绝对路径',
              style: { flex: 1 },
              value: manualDir,
              onChange: (event) => setManualDir(event.target.value),
            }),
            h(Btn, {
              onClick: async () => {
                const value = manualDir.trim();
                if (!value) return;
                await patch({ localDirs: [...new Set([...(settings.localDirs || []), value])] });
                setManualDir('');
                await refreshLibrary();
              },
            }, '添加'),
            h(Btn, {
              variant: 'primary',
              onClick: async () => {
                setBusy('scan');
                try {
                  await api('/api/local/scan', { method: 'POST', body: { dirs: settings.localDirs || [] } });
                  await refreshLibrary();
                  await refreshStatus();
                  setMessage('扫描完成');
                } catch (error) {
                  setMessage(`扫描失败：${error.message}`);
                } finally {
                  setBusy('');
                }
              },
              disabled: busy === 'scan' || !(settings.localDirs || []).length,
            }, h(Icon, { name: busy === 'scan' ? 'refresh' : 'disc', size: 14, className: busy === 'scan' ? 'em-spin' : undefined }),
            busy === 'scan' ? '扫描中…' : '扫描'),
          ),
        ),

        h('div', { className: 'em-card' },
          h('div', { style: { fontWeight: 650, marginBottom: 4 } }, '悬浮胶囊'),
          row('集成到对话顶栏', '把播放器放进对话顶栏：在对话界面用顶栏的播放器，其他页面仍显示右下角的悬浮胶囊。',
            h(Switch, {
              on: settings.capsuleInHeader === true,
              label: '集成到对话顶栏',
              onChange: (value) => patch({ capsuleInHeader: value }),
            })),
          row('显示胶囊', '窗口右下角的漂浮播放器。',
            h(Switch, {
              on: settings.capsuleVisible !== false,
              label: '显示胶囊',
              onChange: (value) => patch({ capsuleVisible: value }),
            })),
          row('显示歌词', '在胶囊里显示当前的一句歌词。',
            h(Switch, { on: settings.capsuleLyrics !== false, label: '显示歌词', onChange: (value) => patch({ capsuleLyrics: value }) })),
          row('显示播放来源', '显示当前曲目的平台与解析它音源脚本。',
            h(Switch, { on: settings.showSourceBadge !== false, label: '显示播放来源', onChange: (value) => patch({ showSourceBadge: value }) })),
          row('播放诊断日志', '记录播放器的实际行为（如进度条跳转）到本机文件，用于排查问题。默认关闭。',
            h(Switch, {
              on: settings.diagnostics === true,
              label: '播放诊断日志',
              onChange: (value) => patch({ diagnostics: value }),
            })),
          row('位置', '胶囊可以直接拖动；这里选吸附的角落，或恢复吸附。',
            h('div', { className: 'em-row', style: { gap: 4, flexWrap: 'wrap' } },
              [
                { key: 'bottom-right', label: '右下' },
                { key: 'bottom-left', label: '左下' },
                { key: 'top-right', label: '右上' },
              ].map((item) => h('button', {
                key: item.key,
                type: 'button',
                className: 'em-chip',
                'data-active': (!Number.isFinite(settings.capsuleX) && (settings.capsulePosition || 'bottom-right') === item.key) ? 'true' : 'false',
                onClick: () => patch({ capsulePosition: item.key, capsuleX: null, capsuleY: null }),
              }, item.label)),
              Number.isFinite(settings.capsuleX)
                ? h('button', {
                  type: 'button',
                  className: 'em-chip',
                  'data-active': 'true',
                  title: '胶囊当前是拖动后的自由位置',
                  onClick: () => patch({ capsuleX: null, capsuleY: null }),
                }, '已拖动 · 重置')
                : null)),
        ),

        h('div', { style: { fontSize: 11, color: 'var(--em-dim)', textAlign: 'center', paddingTop: 4 } },
          `dsh-every-music ${(status && status.version) || '1.0.9'} · 状态：${status ? '已连接' : '未连接'}`),
      );
    }

    // ------------------------------------------------------------- dragging

    /**
     * Pointer drag for the floating capsule.
     *
     * Coordinates are viewport pixels; the panel is clamped so a corner of it
     * always stays reachable, and the final position is persisted through the
     * settings route. Buttons inside the header do not start a drag, and a
     * gesture that actually moved swallows the synthetic click that follows, so
     * dragging over a control never presses it.
     *
     * @returns {{x:number|null, y:number|null, dragging:boolean, handleProps:object}}
     */
    function useCapsuleDrag(ref, { enabled = true } = {}) {
      const [drag, setDrag] = useState({ x: null, y: null, dragging: false });
      // `width/height` of 0 means "not measured yet"; the render treats it as
      // unclamped rather than collapsing the capsule to the origin.
      const [viewport, setViewport] = useState({ width: 0, height: 0 });
      const gesture = useRef(null);

      const handleProps = useMemo(() => ({
        onPointerDown: (event) => {
          if (!enabled) return;
          if (event.button !== 0) return;
          const target = event.target;
          // Never hijack a control inside the header.
          if (target && typeof target.closest === 'function' && target.closest('button, input, a, [role="switch"]')) return;
          const element = ref.current;
          const rect = element
            ? element.getBoundingClientRect()
            : { left: event.clientX, top: event.clientY, width: 330, height: 120 };
          gesture.current = {
            pointerId: event.pointerId,
            offsetX: event.clientX - rect.left,
            offsetY: event.clientY - rect.top,
            moved: false,
            startX: event.clientX,
            startY: event.clientY,
            lastX: rect.left,
            lastY: rect.top,
            width: rect.width,
            height: rect.height,
          };
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            /* capture is best-effort */
          }
          setDrag({ x: rect.left, y: rect.top, dragging: false });
        },
        onPointerMove: (event) => {
          if (!enabled) return;
          const active = gesture.current;
          if (!active || active.pointerId !== event.pointerId) return;
          const dx = event.clientX - active.startX;
          const dy = event.clientY - active.startY;
          if (!active.moved && Math.hypot(dx, dy) < 4) return;
          active.moved = true;
          const maxX = Math.max(8, window.innerWidth - active.width - 8);
          const maxY = Math.max(8, window.innerHeight - active.height - 8);
          const x = Math.min(maxX, Math.max(8, event.clientX - active.offsetX));
          const y = Math.min(maxY, Math.max(8, event.clientY - active.offsetY));
          active.lastX = x;
          active.lastY = y;
          setDrag({ x, y, dragging: true });
        },
        onPointerUp: (event) => {
          if (!enabled) return;
          const active = gesture.current;
          if (!active || active.pointerId !== event.pointerId) return;
          gesture.current = null;
          try {
            event.currentTarget.releasePointerCapture(event.pointerId);
          } catch {
            /* already released */
          }
          if (!active.moved) {
            setDrag({ x: null, y: null, dragging: false });
            return;
          }
          // Persist the coordinates the gesture last produced. Reading the DOM
          // rect here would be stale (React has not committed the final move
          // yet), so the gesture keeps its own authoritative position.
          const x = Math.round(active.lastX ?? active.startX);
          const y = Math.round(active.lastY ?? active.startY);
          setDrag({ x, y, dragging: false });
          api('/api/settings', {
            method: 'POST',
            body: { settings: { capsuleX: x, capsuleY: y } },
          }).then(() => refreshStatus()).catch(() => {});
        },
        onPointerCancel: () => {
          gesture.current = null;
          setDrag((current) => ({ ...current, dragging: false }));
        },
        // A drag that moved must not also fire the click on whatever is beneath.
        onClickCapture: (event) => {
          if (!enabled) return;
          if (drag.dragging) {
            event.stopPropagation();
            event.preventDefault();
          }
        },
      }), [ref, drag.dragging, enabled]);

      /**
       * Track the viewport so the render can clamp what it draws.
       *
       * The clamp must NOT be written back into the stored position: doing that
       * turns a temporary window shrink into a permanent move, so the capsule
       * never returns to where the user put it when the window grows again.
       * Position stays the user's intent; the clamp is applied at paint time and
       * therefore disappears as soon as there is room again.
       */
      useEffect(() => {
        const sync = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
        sync();
        window.addEventListener('resize', sync);
        // The panel's own size changes on expand/collapse without a window resize.
        let observer;
        if (typeof ResizeObserver === 'function' && ref.current) {
          observer = new ResizeObserver(() => sync());
          observer.observe(ref.current);
        }
        return () => {
          window.removeEventListener('resize', sync);
          if (observer) observer.disconnect();
        };
      }, [ref]);

      return {
        // Raw intent: what the user dragged (or what was persisted).
        x: drag.x,
        y: drag.y,
        dragging: drag.dragging,
        /**
         * Where to paint: the intent clamped into the current viewport.
         * Recomputed on every render, so growing the window brings the capsule
         * back to its stored spot without touching the stored value.
         */
        clamp(nextX, nextY, size) {
          const width = size && size.width ? size.width : 330;
          const height = size && size.height ? size.height : 120;
          // Read the viewport live rather than from state: state only updates on
          // an event, so a render that happens between a resize and its listener
          // would otherwise paint an unclamped position. `viewport` is still kept
          // so the component re-renders when the window changes.
          const viewWidth = window.innerWidth || viewport.width || 0;
          const viewHeight = window.innerHeight || viewport.height || 0;
          if (!viewWidth || !viewHeight) return { x: nextX, y: nextY };
          const maxX = Math.max(8, viewWidth - width - 8);
          const maxY = Math.max(8, viewHeight - height - 8);
          // Never exceed the viewport; keep at least 8px of margin.
          return {
            x: Math.min(maxX, Math.max(8, nextX)),
            y: Math.min(maxY, Math.max(8, nextY)),
          };
        },
        handleProps,
      };
    }

    // --------------------------------------------------------------- capsule

    /**
     * The capsule: the compact player that floats over the app.
     *
     * `variant` decides how it is painted:
     *  - `float` is the original overlay, positioned and draggable;
     *  - `header` is the same player docked into the conversation header, so
     *    it sits in the bar instead of floating over the page.
     *
     * The header variant drops the drag handle and the corner placement: it
     * belongs to the header's layout, not to the viewport.
     */
    function Capsule({ variant = 'float' } = {}) {
      const inHeader = variant === 'header';
      const settings = useStore(statusStore, (state) => state.status && state.status.settings) || {};
      const current = useStore(playerStore, (state) => state.current);
      const playing = useStore(playerStore, (state) => state.playing);
      const loading = useStore(playerStore, (state) => state.loading);
      const position = useStore(playerStore, (state) => state.position);
      const duration = useStore(playerStore, (state) => state.duration);
      const lyrics = useStore(playerStore, (state) => state.lyrics);
      const lyricIndex = useStore(playerStore, (state) => state.lyricIndex);
      const provider = useStore(playerStore, (state) => state.providerName);
      const scriptName = useStore(playerStore, (state) => state.scriptName);
      const effectiveQuality = useStore(playerStore, (state) => state.effectiveQuality);
      const liked = useStore(playerStore, (state) => state.liked);
      const [expanded, setExpanded] = useState(false);
      const [hidden, setHidden] = useState(false);
      const capsuleRef = useRef(null);
      // Measured size of the panel; the clamp needs it because expanding widens
      // the capsule, which can push a right-edge position off screen.
      const [capsuleSize, setCapsuleSize] = useState(null);

      useEffect(() => {
        const element = capsuleRef.current;
        if (!element) return undefined;
        const measure = () => setCapsuleSize({ width: element.offsetWidth, height: element.offsetHeight });
        measure();
        if (typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
      }, [expanded, hidden]);

      useEffect(() => {
        if (!statusStore.get().status) refreshStatus();
      }, []);

      // A drag is a pointer gesture on the capsule's header: it moves the panel
      // and, on release, remembers where it landed. Clicks on buttons never
      // start a drag, and a drag that moved does not also trigger the click.
      // The header variant is placed by the header, so it is not draggable.
      const drag = useCapsuleDrag(capsuleRef, { enabled: !inHeader });

      const line = lyrics.length && lyricIndex >= 0 ? (lyrics[lyricIndex] && lyrics[lyricIndex].text) : '';
      const caption = settings.capsuleLyrics !== false
        ? (line || (current ? '♪ 暂无歌词' : ''))
        : (current && provider ? provider : '');
      const lyricRef = useRef(null);
      // How many pixels the caption is wider than the capsule. Zero means it
      // fits, and the caption is then left completely still.
      const [lyricOverflow, setLyricOverflow] = useState(0);

      useEffect(() => {
        const element = lyricRef.current;
        if (!element) return undefined;
        const measure = () => {
          const overflow = Math.max(0, element.scrollWidth - element.clientWidth);
          setLyricOverflow((current) => (current === overflow ? current : overflow));
        };
        measure();
        if (typeof ResizeObserver !== 'function') return undefined;
        // The capsule changes width when it expands, and the caption changes
        // with every lyric line; both alter the overflow.
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
      }, [caption, expanded]);

      // Wait for the status before painting: the settings live there, and
      // without it the first frame would guess (and flash) at the defaults.
      const statusReady = Boolean(statusStore.get().status);
      // In integration mode the floating capsule steps aside only while a
      // conversation is on screen — that is the only place the header player
      // exists, and two copies there would be noise. On every other page the
      // capsule stays.
      const inHeaderMode = settings.capsuleInHeader === true;
      const inConversation = useStore(conversationStore, (state) => state.visible);
      const visible = statusReady
        && !(inHeaderMode && inConversation)
        && settings.capsuleVisible !== false && !hidden;
      if (!visible) return null;

      const anchorStyle = (settings.capsulePosition === 'bottom-left')
        ? { left: 20, bottom: 96 }
        : (settings.capsulePosition === 'top-right')
          ? { right: 20, top: 76 }
          : { right: 20, bottom: 96 };
      // A dragged position wins over the corner preference until it is cleared.
      const hasDragged = Number.isFinite(settings.capsuleX) && Number.isFinite(settings.capsuleY);
      // Paint the stored intent clamped to the viewport. The stored value is left
      // untouched, so shrinking the window tucks the capsule in and growing it
      // back restores the user's original spot.
      const wanted = hasDragged
        ? { x: drag.x ?? settings.capsuleX, y: drag.y ?? settings.capsuleY }
        : null;
      const painted = wanted ? drag.clamp(wanted.x, wanted.y, capsuleSize) : null;
      const positionStyle = painted ? { left: painted.x, top: painted.y } : anchorStyle;

      // The thin progress bar along the capsule's top edge. The slider below
      // it lives in `Scrubber`, but this bar is painted from the same
      // position, so the value is needed here too.
      const progress = duration ? Math.min(1, position / duration) : 0;

      return h('div', {
        ref: capsuleRef,
        className: 'em-root em-capsule',
        'data-variant': inHeader ? 'header' : 'float',
        'data-expanded': expanded ? 'true' : 'false',
        'data-dragging': drag.dragging ? 'true' : 'false',
        onKeyDown: handleMusicKey,
        tabIndex: -1,
        style: {
          // The floating capsule owns its position; the header variant is
          // placed by the header's own layout.
          ...(inHeader ? {} : { position: 'fixed', ...positionStyle, zIndex: 1200 }),
          width: inHeader ? '100%' : (expanded ? 372 : 330),
          maxWidth: inHeader ? '100%' : 'calc(100vw - 40px)',
          borderRadius: inHeader ? 0 : 18,
          border: inHeader ? 'none' : '1px solid var(--em-line2)',
          background: inHeader ? 'transparent' : 'color-mix(in srgb, var(--dsw-alias-bg-overlay, #12151d) 86%, transparent)',
          backdropFilter: inHeader ? 'none' : 'blur(20px) saturate(1.4)',
          boxShadow: inHeader ? 'none' : (drag.dragging
            ? '0 28px 70px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.08)'
            : '0 22px 60px rgba(0,0,0,.42), inset 0 1px 0 rgba(255,255,255,.06)'),
          overflow: 'hidden',
          touchAction: inHeader ? 'auto' : 'none',
        },
      },
        h('div', {
          ...drag.handleProps,
          role: 'toolbar',
          'aria-label': '音乐胶囊，可拖动',
          title: '拖动可移动位置',
          style: {
            display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px',
            cursor: drag.dragging ? 'grabbing' : 'grab',
            // The header is the drag surface, so it must not select text mid-drag.
            userSelect: 'none',
          },
        },
          h('div', { style: { position: 'relative', flex: 'none' } },
            h(Cover, { song: current, size: 44, radius: 12 }),
            playing ? h('span', {
              style: {
                position: 'absolute', right: -3, bottom: -3, width: 14, height: 14, borderRadius: '50%',
                background: 'var(--em-accent)', border: '2px solid var(--em-bg)',
                display: 'grid', placeItems: 'center', color: '#fff',
              },
            }, h(Icon, { name: 'play', size: 7 })) : null),
          h('div', { className: 'em-col', style: { minWidth: 0, flex: 1, gap: 1 } },
            h('div', { className: 'em-ellipsis', style: { fontSize: 12.5, fontWeight: 600 } },
              current ? current.name : '未在播放'),
            h('div', { className: 'em-ellipsis', style: { fontSize: 11, color: 'var(--em-dim)' } },
              current ? (current.singer || '未知歌手') : '点开音乐页面挑一首'),
            h('div', {
              ref: lyricRef,
              className: 'em-ellipsis',
              style: {
                fontSize: 10.5, color: 'var(--em-dim)', minHeight: 14,
                // The ellipsis is computed from the untransformed layout, so it
                // would sit at the right edge while the text scrolls past it.
                textOverflow: lyricOverflow > 0 ? 'clip' : 'ellipsis',
              },
            }, h('span', {
              // Only a caption that does not fit is animated; a short line that
              // drifted would be more distracting than an ellipsis.
              className: lyricOverflow > 0 ? 'em-marquee' : undefined,
              style: lyricOverflow > 0
                ? {
                  '--em-scroll': `-${lyricOverflow}px`,
                  // Longer captions need longer cycles to stay readable.
                  '--em-dur': `${Math.max(6, Math.round(lyricOverflow / 22))}s`,
                }
                : undefined,
            }, caption)),
          ),
          // Favourite lives beside the title rather than in the transport row,
          // so it stays reachable while the capsule is collapsed.
          current ? h(IconBtn, {
            icon: liked ? 'heart' : 'heartOutline',
            size: 15,
            label: liked ? '取消收藏' : '收藏',
            onClick: () => toggleFavorite(current),
          }) : null,
          // This spot used to hold the three-bar drag grip. The header itself
          // is still the drag surface (pointer-down anywhere on it moves the
          // capsule, and buttons are excluded), so the grip is gone and the
          // download button lives here instead.
          inHeader ? null : (current ? h(IconBtn, {
            icon: 'download',
            size: 15,
            label: '下载这首',
            title: '下载这首到本地',
            onClick: (event) => { event.stopPropagation(); downloadSong(current); },
          }) : null),
          h('div', { className: 'em-row', style: { gap: 0, flex: 'none' } },
            h(IconBtn, { icon: 'prev', size: 15, label: '上一首', onClick: prevTrack }),
            h('button', {
              type: 'button',
              'aria-label': playing ? '暂停' : '播放',
              title: playing ? '暂停' : '播放',
              onClick: togglePlay,
              style: {
                width: 32, height: 32, borderRadius: '50%', border: 'none', cursor: 'pointer',
                display: 'grid', placeItems: 'center', background: 'var(--em-accent)', color: '#fff',
              },
            }, loading && !playing
              ? h(Icon, { name: 'refresh', size: 15, className: 'em-spin' })
              : h(Icon, { name: playing ? 'pause' : 'play', size: 16 })),
            h(IconBtn, { icon: 'next', size: 15, label: '下一首', onClick: nextTrack }),
          ),
        ),
        h('div', {
          style: {
            height: 3, background: 'color-mix(in srgb, var(--em-text) 12%, transparent)', position: 'relative',
          },
        },
          h('div', {
            style: {
              position: 'absolute', left: 0, top: 0, bottom: 0, width: `${progress * 100}%`,
              background: 'linear-gradient(90deg, var(--em-accent), color-mix(in srgb, var(--em-accent) 50%, #7a4dff))',
              transition: 'width .18s linear',
            },
          })),
        expanded
          ? h('div', { className: 'em-fade-in', style: { padding: '10px 12px 6px', display: 'flex', flexDirection: 'column', gap: 9 } },
            h('div', { className: 'em-row', style: { gap: 6, flexWrap: 'wrap' } },
              settings.showSourceBadge !== false
                ? h('span', {
                  style: {
                    fontSize: 10.5, padding: '2px 8px', borderRadius: 999,
                    background: 'color-mix(in srgb, var(--em-accent) 16%, transparent)',
                    border: '1px solid color-mix(in srgb, var(--em-accent) 30%, transparent)',
                  },
                }, `来源：${provider || '—'}`)
                : null,
              scriptName ? h('span', {
                style: { fontSize: 10.5, padding: '2px 8px', borderRadius: 999, border: '1px solid var(--em-line)', color: 'var(--em-dim)' },
              }, scriptName) : null,
              effectiveQuality ? h('span', {
                style: { fontSize: 10.5, padding: '2px 8px', borderRadius: 999, border: '1px solid var(--em-line)', color: 'var(--em-dim)' },
              }, effectiveQuality) : null,
            ),
            h(Scrubber, { compact: true }),
            current ? h(QualityPicker, { song: current }) : null,
            h('div', { className: 'em-row', style: { gap: 6 } },
              h(Btn, { style: { flex: 1, justifyContent: 'center' }, onClick: () => window.__DSH_EVERY_MUSIC__?.openPanel?.() },
                h(Icon, { name: 'expand', size: 14 }), '打开音乐页'),
              h(Btn, {
                style: { justifyContent: 'center' },
                onClick: () => window.__DSH_EVERY_MUSIC__?.openLibrary?.(),
              }, h(Icon, { name: 'library', size: 14 }), '音乐库'),
              // Collapse: the mirror of the "展开" control on the header. Kept
              // beside Hide so both ways back to the compact capsule are here.
              h(Btn, {
                style: { justifyContent: 'center' },
                title: '查看当前播放列表',
                onClick: () => window.__DSH_EVERY_MUSIC__?.openQueue?.(),
              }, h(Icon, { name: 'list', size: 14 }), '查看当前播放列表'),
              h(IconBtn, {
                icon: 'close',
                size: 15,
                label: '本次隐藏胶囊',
                title: '本次隐藏（设置页可重新显示）',
                onClick: () => {
                  // Hiding is for this session only. Persisting it here left the
                  // user with no way back except the settings page, and a stray
                  // click could silence the capsule permanently.
                  setHidden(true);
                },
              }),
            ),
          )
          : null,
        // One toggle row, outside the two branches: the capsule can always be
        // collapsed from expanded, and expanded from collapsed. Keeping it here
        // means both directions share one control instead of two lookalikes.
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            padding: '0 12px 8px', fontSize: 10.5, color: 'var(--em-dim)',
          },
        },
          h('button', {
            type: 'button',
            className: 'em-btn',
            'data-variant': 'ghost',
            style: { padding: '2px 6px', fontSize: 10.5 },
            'aria-expanded': expanded ? 'true' : 'false',
            title: expanded ? '收起为小胶囊' : '展开播放控制',
            onClick: () => setExpanded((value) => !value),
          }, h(Icon, { name: expanded ? 'chevronDown' : 'chevronUp', size: 13 }), expanded ? '收起' : '展开'),
          h('span', { className: 'em-ellipsis', style: { maxWidth: 200, textAlign: 'right' } }, current
            ? `${provider || '—'}${effectiveQuality ? ` · ${effectiveQuality}` : ''}`
            : '拖动 ⋮ 可移动')),
      );
    }

    class CapsuleBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      componentDidCatch(error) {
        console.error('[dsh-every-music] capsule crashed', error);
      }

      render() {
        if (this.state.error) {
          return h('div', {
            className: 'em-root',
            style: {
              position: 'fixed', right: 20, bottom: 96, zIndex: 1200, padding: '10px 14px',
              borderRadius: 12, border: '1px solid var(--dsw-alias-state-error-primary, #ff6b6b)',
              background: 'var(--dsw-alias-bg-overlay, #191c24)', fontSize: 12, maxWidth: 300,
            },
          },
            h('div', { style: { fontWeight: 600, marginBottom: 4 } }, '音乐胶囊渲染异常'),
            h('div', { style: { opacity: .8, wordBreak: 'break-all' } }, String(this.state.error.message || this.state.error).slice(0, 160)),
            h(Btn, { style: { marginTop: 8 }, onClick: () => this.setState({ error: null }) }, '重试'));
        }
        return this.props.children;
      }
    }

    function CapsuleSafe() {
      // The notice lives beside the capsule, not inside it: the capsule can be
      // hidden (or docked in the header) while a download started elsewhere
      // still has something to report.
      return h(React.Fragment, null,
        h(TaskProgress),
        h(Notice),
        h(CapsuleBoundary, null, h(Capsule)));
    }

    /**
     * The conversation header's music player.
     *
     * A compact strip in the header: the cover, the title, the transport
     * buttons and the current lyric line. It is the same player as the
     * floating capsule, painted for a bar instead of a corner.
     */
    function HeaderCapsule() {
      const settings = useStore(statusStore, (state) => state.status && state.status.settings) || {};
      const current = useStore(playerStore, (state) => state.current);
      const playing = useStore(playerStore, (state) => state.playing);
      const loading = useStore(playerStore, (state) => state.loading);
      const lyrics = useStore(playerStore, (state) => state.lyrics);
      const lyricIndex = useStore(playerStore, (state) => state.lyricIndex);
      const mode = useStore(playerStore, (state) => state.mode);
      const liked = useStore(playerStore, (state) => state.liked);

      // The header player only exists when the user asked for it. It sits in
      // the session header's title-adjacent actions slot, so it stays beside
      // the conversation title for as long as the conversation is on screen.
      if (settings.capsuleInHeader !== true) return null;
      // 常驻: with nothing playing the header still keeps the player's place,
      // showing a quiet empty state instead of disappearing.
      if (!current) {
        return h('div', {
          className: 'em-root',
          'data-variant': 'header',
          style: {
            display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
            padding: '0 8px 0 4px', fontSize: 11.5, color: 'var(--em-dim)',
            whiteSpace: 'nowrap',
          },
        }, h(Icon, { name: 'disc', size: 14, style: { opacity: .6 } }), '未在播放');
      }

      const line = lyrics.length && lyricIndex >= 0 && lyrics[lyricIndex]
        ? lyrics[lyricIndex].text
        : '';

      return h('div', {
        className: 'em-root',
        'data-variant': 'header',
        style: {
          display: 'flex', alignItems: 'center', gap: 8, minWidth: 0,
          padding: '0 8px 0 4px', maxWidth: 380,
        },
      },
        h('div', { style: { position: 'relative', flex: 'none' } },
          h(Cover, { song: current, size: 26, radius: 7 }),
          playing ? h('span', {
            style: {
              position: 'absolute', right: -2, bottom: -2, width: 9, height: 9, borderRadius: '50%',
              background: 'var(--em-accent)', border: '1.5px solid var(--em-bg)',
            },
          }) : null),
        h('div', { className: 'em-col', style: { minWidth: 0, gap: 0, flex: 1 } },
          h('div', { className: 'em-ellipsis', style: { fontSize: 11.5, fontWeight: 550 } }, current.name),
          h('div', { className: 'em-ellipsis', style: { fontSize: 10, color: 'var(--em-dim)' } },
            line || current.singer || '—')),
        h('div', { className: 'em-row', style: { gap: 0, flex: 'none' } },
          h(IconBtn, { icon: 'prev', size: 13, label: '上一首', onClick: prevTrack }),
          h('button', {
            type: 'button',
            'aria-label': playing ? '暂停' : '播放',
            title: playing ? '暂停' : '播放',
            onClick: togglePlay,
            style: {
              width: 26, height: 26, borderRadius: '50%', border: 'none', cursor: 'pointer',
              display: 'grid', placeItems: 'center', background: 'var(--em-accent)', color: '#fff',
            },
          }, loading && !playing
            ? h(Icon, { name: 'refresh', size: 12, className: 'em-spin' })
            : h(Icon, { name: playing ? 'pause' : 'play', size: 13 })),
          h(IconBtn, { icon: 'next', size: 13, label: '下一首', onClick: nextTrack }),
          // The heart works here exactly as it does on the floating capsule:
          // it toggles the current track in the favorites list.
          h(IconBtn, {
            icon: liked ? 'heart' : 'heartOutline',
            size: 13,
            label: liked ? '取消收藏' : '收藏',
            title: liked ? '取消收藏' : '收藏',
            style: liked ? { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' } : undefined,
            onClick: () => toggleFavorite(current),
          }),
          // Download sits beside the favourite so both actions are reachable
          // from the header without opening the music page.
          h(IconBtn, {
            icon: 'download',
            size: 13,
            label: '下载这首',
            title: '下载这首到本地',
            onClick: () => downloadSong(current),
          }),
          h(IconBtn, {
            icon: modeIcon(mode),
            size: 13,
            label: `播放模式：${modeLabel(mode)}`,
            title: `播放模式：${modeLabel(mode)}（点击切换）`,
            onClick: cycleMode,
          })),
      );
    }

    // ----------------------------------------------------------- panel icon

    /**
     * Left-rail and guide glyph: the plugin's record mark, drawn with strokes only.
     *
     * Never switch this to `fill: currentColor` on the outer ring — the rail's
     * active state already paints a tinted cell behind the glyph, so a filled
     * ring turns into a solid blob that reads as a malformed note. Selection is
     * expressed by a thicker stroke instead.
     */
    function PanelIcon({ size = 18, active }) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: active ? 1.9 : 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('circle', { cx: 12, cy: 12, r: 8.5 }),
        h('circle', { cx: 12, cy: 12, r: 3.1 }),
        h('circle', { cx: 12, cy: 12, r: 1.05, fill: 'currentColor', stroke: 'none' }),
      );
    }

    /** Guide-page card glyph — the same mark, so the tab and the rail agree. */
    function GuideIcon({ size = 16 }) {
      return h(PanelIcon, { size, active: false });
    }

    // ---------------------------------------------------------------- i18n

    function dictionary() {
      return {
        zh: {
          panel: '音乐',
          capsule: '音乐胶囊',
          tabTitle: '音乐库',
          tabGuide: '管理歌单、收藏与本地音乐',
          settingsTitle: '音乐',
        },
        en: {
          panel: 'Music',
          capsule: 'Music capsule',
          tabTitle: 'Music library',
          tabGuide: 'Manage playlists, favorites and local music',
          settingsTitle: 'Music',
        },
      };
    }

    // ----------------------------------------------------------------- apply

    // `sidebarRightTabs` and `sidebarRight` are read through `ctx.get`, which
    // does not need them declared here — but declaring them makes the
    // dependency explicit and lets the loader order the two correctly.
    const inject = ['slots', 'layout', 'locale', 'uiWorkspace'];

    function apply(ctx) {
      const t = (() => {
        try {
          ctx.locale.register(NS, dictionary());
          return ctx.locale.bind(NS);
        } catch (error) {
          console.error('[dsh-every-music] locale registration failed', error);
          return (key) => dictionary().zh[key] || key;
        }
      })();

      // Boot shared state once; every surface reads the same stores.
      refreshStatus();
      refreshLibrary();

      // Track whether a conversation is on screen. The header player only
      // exists there, so the floating capsule is hidden only there.
      ctx.effect(() => {
        const sync = () => {
          try {
            const sidebar = ctx.get('sidebarRight');
            if (sidebar && sidebar.mounted && typeof sidebar.mounted.getSnapshot === 'function') {
              // The right sidebar reports the on-screen Session; it is absent
              // while a main panel covers the conversation.
              conversationStore.set({ visible: sidebar.mounted.getSnapshot() !== undefined });
              return;
            }
            // No right sidebar in this build: fall back to the layout, where
            // an active main panel means the conversation is covered.
            const info = ctx.layout && ctx.layout.panelInfo && typeof ctx.layout.panelInfo.getSnapshot === 'function'
              ? ctx.layout.panelInfo.getSnapshot()
              : null;
            conversationStore.set({ visible: info ? info.activePanelId === null : true });
          } catch (error) {
            console.error('[dsh-every-music] conversation visibility failed', error);
          }
        };
        sync();
        const offs = [];
        try {
          const sidebar = ctx.get('sidebarRight');
          if (sidebar && sidebar.mounted && typeof sidebar.mounted.subscribe === 'function') {
            offs.push(sidebar.mounted.subscribe(sync));
          }
          if (ctx.layout && ctx.layout.panelInfo && typeof ctx.layout.panelInfo.subscribe === 'function') {
            offs.push(ctx.layout.panelInfo.subscribe(sync));
          }
        } catch (error) {
          console.error('[dsh-every-music] conversation visibility subscribe failed', error);
        }
        return () => {
          for (const off of offs) {
            try {
              if (typeof off === 'function') off();
            } catch {
              /* already disposed */
            }
          }
        };
      }, 'dsh-every-music: conversation visibility');

      const workspace = {
        openPanel: () => {
          try {
            ctx.layout.selectPanel(PANEL_ID);
          } catch (error) {
            console.error('[dsh-every-music] open panel failed', error);
          }
        },
        /**
         * Show one page of the music panel.
         *
         * The library is a page of the music panel now, not the right
         * sidebar, so this switches the panel's own tab instead of opening a
         * sidebar tab.
         */
        openTab: (tab) => {
          try {
            panelNav.set((state) => ({ tab, nonce: state.nonce + 1 }));
            ctx.layout.selectPanel(PANEL_ID);
          } catch (error) {
            console.error('[dsh-every-music] open tab failed', error);
          }
        },
        /** The current queue, as the capsule's queue button shows it. */
        openQueue: () => {
          try {
            panelNav.set((state) => ({ tab: 'queue', nonce: state.nonce + 1 }));
            ctx.layout.selectPanel(PANEL_ID);
          } catch (error) {
            console.error('[dsh-every-music] open queue failed', error);
          }
        },
        openLibrary: () => {
          // The capsule's music-library button opens the library in the
          // right sidebar.
          const open = () => {
            const sidebar = ctx.get('sidebarRight');
            if (sidebar && typeof sidebar.openTab === 'function') {
              sidebar.openTab(TAB_KIND);
              return true;
            }
            return false;
          };
          try {
            if (open()) return;
          } catch (error) {
            // The right sidebar belongs to the conversation seat; a main panel
            // (the music page, settings) covers that seat, so the tab cannot
            // open yet. Close the panel to reveal the seat and try again.
            try {
              ctx.layout.selectPanel(null);
              setTimeout(() => {
                try {
                  open();
                } catch (again) {
                  console.error('[dsh-every-music] open library failed', again);
                }
              }, 160);
              return;
            } catch (closeError) {
              console.error('[dsh-every-music] open library failed', closeError);
            }
          }
          // Without a right sidebar there is nothing to open there; fall back
          // to the music page's own library so the click still does something.
          try {
            panelNav.set((state) => ({ tab: 'library', nonce: state.nonce + 1 }));
            ctx.layout.selectPanel(PANEL_ID);
          } catch (error) {
            console.error('[dsh-every-music] open library failed', error);
          }
        },
        pickDirectory: async () => {
          try {
            const service = ctx.get('uiWorkspace') || ctx.uiWorkspace;
            if (service && typeof service.pickDirectory === 'function') return await service.pickDirectory();
          } catch (error) {
            console.error('[dsh-every-music] pickDirectory failed', error);
          }
          return null;
        },
      };
      window.__DSH_EVERY_MUSIC__ = workspace;

      // Styles live exactly as long as the plugin.
      ctx.effect(() => ensureStyles(), 'dsh-every-music: styles');

      // 1. main panel
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        locale: NS,
      }, PanelRoot)), 'dsh-every-music: main panel');

      // 2. left rail icon
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 20,
        label: () => t('panel'),
        locale: NS,
      }, PanelIcon)), 'dsh-every-music: sidebar icon');

      // 3. right-sidebar library tab (type + body + chip title)
      ctx.effect(() => {
        const tabs = ctx.get('sidebarRightTabs');
        if (!tabs || typeof tabs.register !== 'function') {
          // The right sidebar is optional in this build. The music page
          // carries its own library, so the plugin still works without it —
          // say so rather than leaving a silent gap.
          console.warn('[dsh-every-music] right sidebar unavailable; use the in-page library instead');
          return () => {};
        }
        let disposeType;
        try {
          disposeType = tabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => t('tabTitle'),
            guide: [{
              id: TAB_KIND,
              order: 320,
              title: () => t('tabTitle'),
              description: () => t('tabGuide'),
              icon: GuideIcon,
            }],
          });
        } catch (error) {
          console.error('[dsh-every-music] tab type registration failed', error);
          return () => {};
        }
        const disposers = [disposeType];
        try {
          disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
          }, LibraryPanel)));
        } catch (error) {
          console.error('[dsh-every-music] tab body registration failed', error);
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose();
            } catch {
              /* already gone */
            }
          }
        };
      }, 'dsh-every-music: right sidebar tab');

      // 4. settings page
      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_ID,
        order: 60,
        label: () => t('settingsTitle'),
        locale: NS,
      }, SettingsSection)), 'dsh-every-music: settings section');

      // 5. floating capsule
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: CAPSULE_ID,
        order: 1250,
        locale: NS,
      }, CapsuleSafe)), 'dsh-every-music: capsule');

      // 6. the conversation header
      //
      // The header carries a compact player when the user asked for it. The
      // floating capsule is turned off in that mode: two copies of the same
      // player on screen at once is noise, and the header one is always in
      // the same place.
      //
      // The slot may not exist in every build, and a slot injection failure
      // must never take the rest of the plugin down with it: the music page
      // and the floating capsule are registered above and must keep working.
      try {
        // `conversation.session.header.actions` is the title-adjacent slot:
        // the player sits directly to the right of the conversation title
        // (after the preset label, which occupies the leading negative band).
        ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: HEADER_ID,
          order: 10,
          locale: NS,
        }, HeaderCapsule)), 'dsh-every-music: conversation header');
      } catch (error) {
        console.error('[dsh-every-music] conversation header slot unavailable', error);
      }
    }

    // Exposed for debugging and for the render harness: lyric parsing is pure,
    // so a broken grouping is cheaper to catch here than in the browser.
    if (typeof window !== 'undefined') {
      window.__DSH_EVERY_MUSIC_LYRIC__ = { parseLrc, parseWordRuns };
    }

    return { inject, apply };
  },
});
