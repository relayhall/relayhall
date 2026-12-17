import { authenticatedFetch } from './auth';
import { createVisibilityAwareInterval } from './visibilityPolling';
type Listener = (payload: unknown, error?: string) => void;
// `stopTimer` ends the 15 s poll, which pauses while the tab is hidden and
// re-reads once when it is shown again (see `visibilityPolling`).
interface Feed { listeners:Set<Listener>; controller:AbortController|null; stopTimer:()=>void; busy:boolean; dirty:boolean; stopped:boolean; poll:(force?:boolean)=>Promise<void> }
const feeds = new Map<string,Feed>();
export const PLUGIN_SETTINGS_UPDATED_EVENT = 'relayhall:plugin-settings-updated';
/** Notify mounted plugin bridges immediately when plugin settings or availability change (RELAYHAL-45). */
export function notifyPluginSettingsUpdated(pluginName?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(PLUGIN_SETTINGS_UPDATED_EVENT, { detail: { pluginName } }));
}
export function trustedPluginMessage(event: MessageEvent, iframe: HTMLIFrameElement): boolean {
  return event.origin === window.location.origin && event.source === iframe.contentWindow;
}
export function attachPluginBridge(iframe: HTMLIFrameElement, name: string, apiBase: string): () => void {
  const key=apiBase+'|'+name;
  let feed=feeds.get(key);
  if(!feed){
    const created:Feed={listeners:new Set(),controller:null,stopTimer:()=>undefined,busy:false,dirty:false,stopped:false,poll:async()=>{}};
    created.poll=async(force=false)=>{
      if(created.stopped)return;
      if(created.busy){if(force)created.dirty=true;return;}
      created.busy=true;created.dirty=false;created.controller=new AbortController();
      try{
        const response=await authenticatedFetch(apiBase+'/plugin-host/'+encodeURIComponent(name)+'/bridge',{signal:created.controller.signal});
        if(!response.ok)throw new Error('unavailable');
        const payload=await response.json();
        if(!created.stopped)created.listeners.forEach(listener=>listener(payload));
      }catch{
        if(!created.stopped)created.listeners.forEach(listener=>listener(null,'unavailable'));
      }finally{
        created.busy=false;
        if(created.dirty&&!created.stopped){created.dirty=false;void created.poll(false);}
      }
    };
    created.stopTimer=createVisibilityAwareInterval(()=>void created.poll(),15000);
    feeds.set(key,created);feed=created;
  }
  const post:Listener=(payload,error)=>iframe.contentWindow?.postMessage({type:'relayhall-plugin-data',version:1,plugin:name,payload,...(error?{error}:{})},window.location.origin);
  feed.listeners.add(post);
  const current=feed;
  const ready=(event:MessageEvent)=>{
    if(!trustedPluginMessage(event,iframe))return;
    if(event.data?.type==='relayhall-plugin-ready'&&event.data.version===1){
      void current.poll();
      return;
    }
    if(event.data?.type==='relayhall-plugin-save-usage-preferences'&&event.data.version===1&&event.data.usagePreferences){
      void (async () => {
        try {
          const curRes = await authenticatedFetch(`${apiBase}/plugin-host/${encodeURIComponent(name)}/settings`);
          if (!curRes.ok) throw new Error('Could not load current settings');
          const cur = await curRes.json() as { revision?: number; values?: Record<string, unknown>; sources?: Record<string, { source?: string }> };
          const accountValues = Object.fromEntries(
            Object.entries(cur.values ?? {}).filter(([k]) => cur.sources?.[k]?.source === 'account'),
          );
          const retry = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID() : `ul-prefs-${Date.now()}`;
          const putRes = await authenticatedFetch(`${apiBase}/plugin-host/${encodeURIComponent(name)}/settings/account`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              'If-Match': String(cur.revision ?? 0),
              'Idempotency-Key': retry,
            },
            body: JSON.stringify({ values: accountValues, usagePreferences: event.data.usagePreferences }),
          });
          const body = await putRes.json().catch(() => ({}));
          if (!putRes.ok) throw new Error(body.message || 'Could not save preferences');
          notifyPluginSettingsUpdated(name);
          await current.poll(true);
          iframe.contentWindow?.postMessage({
            type: 'relayhall-plugin-usage-preferences-saved',
            version: 1,
            ok: true,
            usagePreferences: body.usagePreferences ?? event.data.usagePreferences,
          }, window.location.origin);
        } catch (err) {
          iframe.contentWindow?.postMessage({
            type: 'relayhall-plugin-usage-preferences-saved',
            version: 1,
            ok: false,
            message: (err as Error).message || 'Could not save preferences',
          }, window.location.origin);
        }
      })();
    }
  };
  const onLoad=()=>void current.poll();
  const onAppearanceUpdated=()=>void current.poll(true);
  const onPluginSettingsUpdated=(event:Event)=>{
    const target=(event as CustomEvent<{ pluginName?: string }>).detail?.pluginName;
    if(!target||target===name)void current.poll(true);
  };
  window.addEventListener('message',ready);window.addEventListener('relayhall:appearance-updated',onAppearanceUpdated);window.addEventListener(PLUGIN_SETTINGS_UPDATED_EVENT,onPluginSettingsUpdated);iframe.addEventListener('load',onLoad);
  void current.poll();
  return ()=>{
    window.removeEventListener('message',ready);window.removeEventListener('relayhall:appearance-updated',onAppearanceUpdated);window.removeEventListener(PLUGIN_SETTINGS_UPDATED_EVENT,onPluginSettingsUpdated);iframe.removeEventListener('load',onLoad);current.listeners.delete(post);
    if(!current.listeners.size){current.stopped=true;current.controller?.abort();current.stopTimer();feeds.delete(key);}
  };
}

/**
 * `relayhall-plugin-open` v1 (card 6f981219, design C2, Verifier condition K-A): the ONE host message a
 * widget may send to move the dashboard, for example the activity widget's click through to its agent
 * sessions. The widget names a TARGET; the host resolves it from this closed map and routes in-app. No URL,
 * path or query is ever taken from the frame, so the worst a widget can do with this message is open one of
 * these two pages. The sandbox is not widened (no top-navigation token).
 *
 * What this message does NOT prove (docs/contracts/plugin-host-v1.md):
 *  - the frame is served from the board's own origin with `allow-same-origin allow-scripts`, so its script
 *    can already reach the dashboard's document: the sandbox is no wall against an installed plugin, and
 *    this message neither improves nor worsens that;
 *  - `navigator.userActivation.isActive` in the host is true for a few seconds after ANY click in the
 *    dashboard, so it does not prove the click happened inside the frame;
 *  - every `rh.plugin/1` widget may send it, not only the activity widget.
 */
export const PLUGIN_OPEN_TARGETS: Readonly<Record<'sessions' | 'stats', string>> = Object.freeze({
  sessions: '/action-center?tab=sessions',
  stats: '/stats',
});
const PLUGIN_OPEN_KEYS = ['target', 'type', 'version'];
/** The host path for a well-formed open message, or null. The exact shape: these three keys and no other. */
export function pluginOpenTarget(data: unknown): string | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  if (Object.getPrototypeOf(data) !== Object.prototype) return null;
  const keys = Object.keys(data).sort();
  if (keys.length !== PLUGIN_OPEN_KEYS.length || keys.some((key, index) => key !== PLUGIN_OPEN_KEYS[index])) return null;
  const message = data as { type: unknown; version: unknown; target: unknown };
  if (message.type !== 'relayhall-plugin-open' || message.version !== 1 || typeof message.target !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(PLUGIN_OPEN_TARGETS, message.target)
    ? PLUGIN_OPEN_TARGETS[message.target as keyof typeof PLUGIN_OPEN_TARGETS]
    : null;
}
/** Transient user activation in the host document; a browser that does not expose it refuses (fail closed). */
function hostActivationActive(): boolean {
  const activation = (navigator as Navigator & { userActivation?: { isActive?: unknown } }).userActivation;
  return typeof activation === 'object' && activation !== null && activation.isActive === true;
}
/** How often a spent activation is checked for having lapsed. */
const ACTIVATION_LAPSE_POLL_MS = 250;
/**
 * Listen for `relayhall-plugin-open` from THIS frame only. At most one navigation per activation or trusted
 * user interaction inside the frame: once a message has navigated, every further burst or unprompted message
 * is refused until either the host's transient activation lapses OR a fresh trusted user gesture
 * (`pointerdown`, `keydown`, or fallback `click`) is observed inside the frame. Returns the detach function.
 */
export function attachPluginOpen(iframe: HTMLIFrameElement, navigate: (to: string) => void): () => void {
  let spent = false;
  let sawPointerDown = false;
  let sawKeyActivation = false;
  let lapseTimer: ReturnType<typeof setInterval> | null = null;
  let detachDoc: (() => void) | null = null;
  const stopWatching = () => { if (lapseTimer !== null) { clearInterval(lapseTimer); lapseTimer = null; } };
  const disarmSpent = () => { spent = false; stopWatching(); };
  const bindFrameDoc = () => {
    detachDoc?.();
    detachDoc = null;
    sawPointerDown = false;
    sawKeyActivation = false;
    let doc: Document | null = null;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc || typeof doc.addEventListener !== 'function') return;
    const onPointerDown = (event: Event) => {
      if (!event.isTrusted) return;
      sawPointerDown = true;
      sawKeyActivation = false;
      disarmSpent();
    };
    const onPointerCancel = () => { sawPointerDown = false; };
    const onKeyDown = (event: Event) => {
      const ke = event as KeyboardEvent;
      if (!event.isTrusted || ke.repeat) return;
      sawPointerDown = false;
      sawKeyActivation = ke.key === 'Enter' || ke.key === ' ';
      disarmSpent();
    };
    const onKeyUp = () => { sawKeyActivation = false; };
    const onClick = (event: Event) => {
      if (!event.isTrusted) return;
      if (sawPointerDown) { sawPointerDown = false; return; }
      if (sawKeyActivation) { sawKeyActivation = false; return; }
      disarmSpent();
    };
    const onBlur = () => { sawPointerDown = false; sawKeyActivation = false; };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointercancel', onPointerCancel, true);
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('keyup', onKeyUp, true);
    doc.addEventListener('click', onClick, true);
    doc.addEventListener('blur', onBlur, true);
    detachDoc = () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('pointercancel', onPointerCancel, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('keyup', onKeyUp, true);
      doc.removeEventListener('click', onClick, true);
      doc.removeEventListener('blur', onBlur, true);
    };
  };
  const onMessage = (event: MessageEvent) => {
    if (!trustedPluginMessage(event, iframe)) return;
    const to = pluginOpenTarget(event.data);
    if (to === null || !hostActivationActive() || spent) return;
    spent = true;
    stopWatching();
    lapseTimer = setInterval(() => {
      if (!hostActivationActive()) disarmSpent();
    }, ACTIVATION_LAPSE_POLL_MS);
    navigate(to);
  };
  bindFrameDoc();
  iframe.addEventListener('load', bindFrameDoc);
  window.addEventListener('message', onMessage);
  return () => {
    window.removeEventListener('message', onMessage);
    iframe.removeEventListener('load', bindFrameDoc);
    detachDoc?.();
    detachDoc = null;
    stopWatching();
  };
}
