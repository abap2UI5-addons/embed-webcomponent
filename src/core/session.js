/*
 * The core protocol client: one abap2UI5 app session, as the UI5 frontend
 * keeps it per component (core/Server.js, controller/View1.controller.js,
 * core/actions/Slots.js), without any rendering.
 *
 *   start(app)        POST { S_FRONT: { ORIGIN, PATHNAME, SEARCH: '?app_start=<CLASS>' } }
 *   fire(slot, ...)   an eB wire: { S_FRONT: { ID, EVENT, T_EVENT_ARG }, MODEL: <delta> }
 *                     (a START_TIMER tick carries S_FRONT.TIMER: true for a
 *                     protocol-3 backend)
 *   closeSlot(slot)   the frontend-only popup/popover close (no roundtrip)
 *   restore(hash)     the app-start-shaped request of a route the URL now
 *                     names (browser Back/Forward under hash routing): no ID,
 *                     the location, CONFIG, the new HASH and the ROUTE
 *                     parsed from it
 *
 * Both wires are read, by the number the response declares (protocolOf of
 * the vendored snapshot.mjs): protocol 3 (abap2UI5 1.151.0 on) answers
 * S_FRONT.VIEWS, NAV and ACTIONS; protocol 2 (up to 1.150.0, which real
 * systems keep answering) the S_ACTION envelope - VIEW_SLOTS and ROUTER in
 * T_SYSTEM, the app's follow-up actions in T_CUSTOM.
 *
 * Each response is folded into the state by the vendored applyResponse
 * (snapshot.mjs): which slot (MAIN, NEST, NEST2, POPUP, POPOVER) holds which
 * view XML, which app owns which model. The models themselves are long-lived
 * Model objects (bindings/model.js) so a model push refreshes bindings in
 * place. The delta is the vendored buildDelta (appclient.mjs) over the
 * paths the two-way bindings edited - exactly what the UI5 frontend ships.
 *
 * Navigation between apps (nav_app_call / nav_app_leave) is the backend's:
 * the app stack lives in the draft, a call or leave answers a MAIN display
 * of another APP. The client follows S_FRONT.APP and keeps the stack of app
 * names it saw for diagnostics (`appStack`).
 *
 * The renderer subscribes with on('response', fn): fn({ state, changed,
 * custom, routerOptions, appChanged, response }) after every adopted
 * response - `changed` lists the slots whose view must be (re)built,
 * `custom` the follow-up actions to run once the DOM exists (ACTIONS;
 * T_CUSTOM under protocol 2), `routerOptions` the URL intent - NAV, or the
 * options of protocol 2's ROUTER system action; {} without one - for the
 * URL sync (core/router.js).
 *
 * A failed roundtrip (non-2xx) is a ProtocolError whose message is the
 * response body VERBATIM (httpErrorText - spec/errors.md: never stripped or
 * decoded; `HTTP <status>` when the body is empty); the UI shows it as text.
 */
import { applyResponse, emptyState, followUpActions, modelKeyOf, protocolOf, rebuiltModels, viewChanges } from '../vendor/agent/snapshot.mjs';
import { buildDelta } from '../vendor/agent/appclient.mjs';
import { Model, createDeviceModel } from '../bindings/model.js';
import { startRoute } from './router.js';

/** The newest wire this frontend reads (protocol spec/versioning.md). */
export const PROTOCOL = 3;
/** Every wire it reads: a response declaring another number is refused. */
export const PROTOCOLS = Object.freeze([2, 3]);
const MODEL_KEYS = ['MAIN', 'POPUP', 'POPOVER'];
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/* the longest error body shown (spec/errors.md: a frontend MAY shorten a long body) */
export const ERROR_TEXT_MAX = 64 * 1024;

/**
 * The text of a non-2xx answer (spec/errors.md): the body VERBATIM - never
 * stripped, decoded or otherwise read as markup; the status when the body
 * is empty. The caller shows it as text (textContent), never as HTML.
 */
export function httpErrorText(status, body) {
  const s = body === undefined || body === null ? '' : String(body);
  if (!s.trim()) return `HTTP ${status}`;
  return s.length > ERROR_TEXT_MAX ? `${s.slice(0, ERROR_TEXT_MAX)}\n... (${s.length - ERROR_TEXT_MAX} more characters)` : s;
}

/* A follow-up action as the vendored applyResponse reads one: an array, or
 * its JSON text; null for anything else. */
function actionOf(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The follow-up actions a response hands to the action dispatcher, in its
 * order: the `custom` applyResponse leaves (a VIEW_SLOTS destroy is folded
 * into the slots), plus every STOP_TIMER - which applyResponse folds into its
 * own timer bookkeeping (the agent snapshot's repeating timer) and leaves out
 * of `custom`. This frontend implements neither the repeat nor STOP_TIMER
 * (the UI5 profile, protocol spec/actions.md "The timer"), so STOP_TIMER
 * goes to the dispatcher, which reports it as it reports every action it
 * does not run.
 */
export function followUps(response, custom) {
  const out = [];
  let i = 0;
  for (const raw of followUpActions(response)) {
    const a = actionOf(raw);
    if (!a) continue;
    const b = a[0] === 'CONTROL_GLOBAL' ? a.slice(1) : a;
    if (b[0] === 'VIEW_SLOTS' && b[1] === 'destroy') continue;
    if (b[0] === 'STOP_TIMER') out.push(a);
    else if (i < custom.length) out.push(custom[i++]);
  }
  while (i < custom.length) out.push(custom[i++]);
  return out;
}

export class ProtocolError extends Error {
  constructor(message, { status, retry } = {}) {
    super(message);
    this.name = 'ProtocolError';
    this.status = status;
    this.retry = !!retry;
  }
}

export class Session {
  /**
   * @param {object} o
   * @param {{ roundtrip: Function, endSession?: Function }} o.transport
   * @param {(app: string) => { origin, pathname, search, hash? }} o.location
   * @param {Window} [o.window]  for the device model
   * @param {Function} [o.hash]   () => '#...' | undefined - the hash every request carries as S_FRONT.HASH
   *                                (the router's; an embedded element sends none)
   * @param {boolean} [o.sendHash] shorthand for hash = the page's location.hash
   */
  constructor({ transport, location, window: win, hash, sendHash = false } = {}) {
    this.transport = transport;
    this.location = location;
    this.hashOf = hash || (sendHash ? () => (globalThis.location && globalThis.location.hash) || undefined : () => undefined);
    this.app = null;
    this.state = emptyState();
    this.models = Object.fromEntries(MODEL_KEYS.map((k) => [k, new Model(k)]));
    this.namedModels = { device: createDeviceModel(win) };
    this.busy = false;
    this.queued = null;
    /* the first user event that met a START_TIMER tick in flight */
    this.tickKept = null;
    /* the roundtrip in flight is a START_TIMER tick */
    this.tickInFlight = false;
    this.appStack = [];
    this.listeners = { response: new Set(), busy: new Set(), error: new Set(), request: new Set() };
    this.lastRequest = null;
    this.lastCarried = null;
    this.lastFlags = null;
    this.lastResponse = null;
    this.roundtrips = 0;
    this.ended = false;
    /* the wire the last adopted response spoke (0 before the first) */
    this.protocol = 0;
  }

  on(type, fn) {
    this.listeners[type].add(fn);
    return () => this.listeners[type].delete(fn);
  }

  emit(type, payload) {
    for (const fn of [...this.listeners[type]]) {
      try {
        fn(payload);
      } catch (e) {
        console.error(`[abap2ui5-wc] ${type} listener failed`, e);
      }
    }
  }

  setBusy(busy, { silent = false } = {}) {
    this.busy = busy;
    this.emit('busy', { busy, silent });
  }

  /** The models a view in `slot` binds against: its own + the named ones. */
  modelsFor(slot) {
    return { '': this.models[modelKeyOf(slot)], ...this.namedModels };
  }

  /** Start an app (the first roundtrip). */
  async start(app) {
    this.app = app;
    this.queued = null;
    this.tickKept = null;
    const front = await this.startFront(app);
    this.state = emptyState();
    for (const m of Object.values(this.models)) {
      m.edited.clear();
      m.replace({});
    }
    return this.send({ S_FRONT: front }, null);
  }

  /**
   * An app-start-shaped request for a route the URL now names (browser
   * Back/Forward under hash routing, spec/navigation.md "Routes"): no ID,
   * the location, the full CONFIG, the new HASH and the ROUTE parsed from
   * it - the backend restores the draft the route names. The screen stays until the answer replaces
   * it; unsent edits belong to the screen being left and are dropped.
   */
  async restore(hash) {
    this.queued = null;
    this.tickKept = null;
    const front = await this.startFront(this.app, hash);
    for (const m of Object.values(this.models)) m.edited.clear();
    return this.send({ S_FRONT: front }, null);
  }

  async startFront(app, hash) {
    const where = await this.location(app);
    const front = { ORIGIN: where.origin, PATHNAME: where.pathname, SEARCH: where.search };
    const h = hash !== undefined ? hash : (where.hash !== undefined ? where.hash : this.hashOf());
    if (h) front.HASH = h;
    // what the hash asks the app start to restore, parsed (spec/request.md
    // "ROUTE"): a protocol-3 backend resolves the start from ROUTE and reads
    // no hash structure, a protocol-2 backend ignores it and reads HASH -
    // so it goes with every request without ID whose hash names a route or
    // an app-state link, and never without a HASH (an embedded element
    // whose host keeps the URL sends neither)
    const route = h ? startRoute(h) : null;
    if (route) front.ROUTE = route;
    // the session block on the app start (spec/request.md, CONFIG): the
    // device as S_DEVICE; no S_UI5 - there is no UI5 runtime here
    const device = this.deviceBlock();
    if (device) front.CONFIG = { S_DEVICE: device };
    return front;
  }

  /**
   * Fire an eB wire from a view in `slot`.
   * @param {string} slot   MAIN | NEST | NEST2 | POPUP | POPOVER
   * @param {string} event  the event name
   * @param {Array} args    the computed T_EVENT_ARG
   * @param {object} [flags] { useMainModel, queueLast, noBusy, hash, timer }
   *                          timer: a START_TIMER tick (S_FRONT.TIMER under protocol 3)
   */
  async fire(slot, event, args = [], flags = {}) {
    if (this.busy) {
      // a tick is no roundtrip the user started or can see: the first user
      // event that meets one waits for its response and goes out then,
      // with the id that response names (spec/transport.md "A user event
      // that meets a timer tick"); a second one meets the busy guard. The
      // tick check comes first: a queue-last event the tick keeps is not
      // queued as well - it would go out twice once the tick is answered
      if (this.tickInFlight && !flags.timer && !this.tickKept) {
        this.tickKept = { slot, event, args, flags };
        this.emit('busy', { busy: true, silent: false });
        return { kept: true };
      }
      if (flags.queueLast) this.queued = { slot, event, args, flags };
      return { dropped: true };
    }
    const key = flags.useMainModel ? 'MAIN' : modelKeyOf(slot);
    const model = this.models[key];
    const body = { S_FRONT: { ID: this.state.id, EVENT: event } };
    if (args && args.length) body.S_FRONT.T_EVENT_ARG = args;
    // the tick of a START_TIMER, marked as the UI5 frontend marks it
    // (spec/request.md "The timer tick") - a protocol-2 backend is sent what
    // it was always sent
    if (flags.timer && this.protocol >= 3) body.S_FRONT.TIMER = true;
    const hash = flags.hash !== undefined ? flags.hash : this.hashOf();
    if (hash) body.S_FRONT.HASH = hash;
    let sent = null;
    if (model.edited.size) {
      sent = new Map(model.edited);
      body.MODEL = buildDelta([...sent.keys()], model.data);
    }
    return this.send(body, sent ? { model, sent } : null, flags);
  }

  /** S_DEVICE from the device model, in the UI5 frontend's shape. */
  deviceBlock() {
    const d = this.namedModels.device && this.namedModels.device.data;
    if (!d || !d.system) return null;
    const system = d.system.phone ? 'phone' : d.system.tablet ? 'tablet' : d.system.combi ? 'combi' : 'desktop';
    return {
      SYSTEM: system,
      BROWSER: { NAME: d.browser.name, VERSION: d.browser.version },
      OS: { NAME: d.os.name, VERSION: d.os.version },
      SUPPORT: { TOUCH: !!d.support.touch, POINTER: true, RETINA: (globalThis.devicePixelRatio || 1) > 1 },
      ORIENTATION: d.orientation.landscape ? 'landscape' : 'portrait',
      RESIZE: { WIDTH: d.resize.width, HEIGHT: d.resize.height },
    };
  }

  /** Close a popup/popover locally: the slot goes, its unsent edits with it. */
  closeSlot(slot) {
    if (!this.state.slots[slot]) return;
    const next = { ...this.state, slots: { ...this.state.slots }, models: { ...this.state.models }, custom: [] };
    delete next.slots[slot];
    if (slot === 'POPUP' || slot === 'POPOVER') {
      delete next.models[slot];
      this.models[slot].edited.clear();
    }
    this.state = next;
    this.emit('response', { state: next, changed: [slot], custom: [], response: null, local: true });
  }

  /**
   * Send the last request once more, the SAME body (the UI5 frontend's
   * error overlay offers it for a roundtrip that never reached the backend
   * or met a 502/503): the edits the body carried are still unconfirmed,
   * the answer is adopted as any other. Nothing to re-send -> null.
   */
  async retry() {
    if (!this.lastRequest || this.busy) return null;
    return this.send(this.lastRequest, this.lastCarried, this.lastFlags || {});
  }

  async send(body, carried, flags = {}) {
    // an ended session sends nothing more (a pending hash change, a timer)
    if (this.ended) return null;
    this.setBusy(true, { silent: !!flags.noBusy });
    this.tickInFlight = !!flags.timer;
    this.lastRequest = body;
    this.lastCarried = carried;
    this.lastFlags = flags;
    this.emit('request', body);
    let res;
    try {
      try {
        res = await this.transport.roundtrip(body);
      } catch (e) {
        throw new ProtocolError(`Network error: ${(e && e.message) || e}`, { retry: true });
      }
      // the answer of a roundtrip the end overtook (the element removed, or
      // restarted with another app): nothing of it is adopted, shown or run
      if (this.ended) return null;
      if (!res.ok) throw new ProtocolError(httpErrorText(res.status, res.body), { status: res.status, retry: res.status === 502 || res.status === 503 });
      let json;
      try {
        json = JSON.parse(res.body);
      } catch (e) {
        throw new ProtocolError(`Invalid JSON response: ${e.message}`);
      }
      if (!json || !json.S_FRONT) throw new ProtocolError('Invalid response: missing S_FRONT');
      // a present and different number is refused; an absent one is a
      // backend older than the field and let through
      const declared = json.S_FRONT.PROTOCOL;
      if (declared !== undefined && declared !== null && !PROTOCOLS.includes(declared)) {
        throw new ProtocolError(`Protocol mismatch: this frontend speaks ${PROTOCOLS.join(' and ')}, the backend answered ${declared}.`);
      }
      this.roundtrips += 1;
      if (carried) carried.model.confirmSent(carried.sent);
      this.adopt(json);
      return json;
    } catch (e) {
      // the event a tick kept was fired into the screen the error replaces
      this.tickKept = null;
      if (this.ended) return null;
      this.emit('error', e);
      throw e;
    } finally {
      this.tickInFlight = false;
      if (this.ended) this.busy = false;
      else {
        this.setBusy(false);
        const kept = this.tickKept;
        this.tickKept = null;
        if (kept) this.fire(kept.slot, kept.event, kept.args, kept.flags).catch(() => {});
        if (this.queued) {
          const q = this.queued;
          this.queued = null;
          this.fire(q.slot, q.event, q.args, q.flags).catch(() => {});
        }
      }
    }
  }

  adopt(response) {
    const prev = this.state;
    const next = applyResponse(prev, response);
    this.lastResponse = response;
    this.protocol = protocolOf(response);
    // protocol 2: another APP than the one rendered last takes POPUP and
    // POPOVER down - unless this very response displays them. Under
    // protocol 3 the backend states that teardown in VIEWS, and a slot the
    // response does not name stays as it is (spec/response.md "View slots")
    if (this.protocol < 3 && prev.app && next.app && next.app !== prev.app) {
      const shown = new Set(viewChanges(response).filter((c) => !c.destroy).map((c) => c.slot));
      for (const slot of ['POPUP', 'POPOVER']) {
        if (next.slots[slot] && !shown.has(slot)) {
          delete next.slots[slot];
          delete next.models[slot];
        }
      }
    }
    if (next.app && next.app !== prev.app) {
      const i = this.appStack.lastIndexOf(next.app);
      if (i >= 0) this.appStack = this.appStack.slice(0, i + 1);
      else this.appStack.push(next.app);
    }
    const changed = Object.keys({ ...prev.slots, ...next.slots }).filter((s) => prev.slots[s] !== next.slots[s]);
    // the event a tick kept goes with its view: another app, or its slot
    // closed (a view rebuilt in the same slot is the same screen)
    if (this.tickKept && ((next.app && prev.app && next.app !== prev.app) || !next.slots[this.tickKept.slot])) this.tickKept = null;
    // a view the response displays anew has a new model: the edits made in
    // the old one are gone with it - written over the new data they would
    // go out with the new view's next event, as attributes nobody edited
    // there (spec/request.md: MODEL names only the attributes edited).
    // Deliberately also for the SAME view re-displayed in the same slot by
    // the answer of a noBusy roundtrip or a timer tick: an edit typed while
    // it was in flight is dropped, as the UI5 frontend drops it when it
    // re-creates the view (core/actions/Slots.js createViewModel) - only a
    // model push without a view keeps the edits it did not carry
    const rebuilt = rebuiltModels(response);
    for (const key of MODEL_KEYS) {
      if (rebuilt.has(key)) this.models[key].edited.clear();
      const m = next.models[key];
      if (!m) {
        if (prev.models[key]) {
          this.models[key].edited.clear();
          this.models[key].replace({});
        }
        continue;
      }
      if (m !== prev.models[key]) this.models[key].replace(clone(m.data) || {});
    }
    this.state = next;
    const custom = followUps(response, next.custom || []);
    // the URL intent (one per response, spec/navigation.md): NAV under
    // protocol 3, the ROUTER system action's options under 2, as the same
    // ['ROUTER', 'sync', options] entry; {} without one - the URL follows
    // the new draft id either way
    const front = response.S_FRONT;
    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const router = this.protocol >= 3
      ? (isObject(front.NAV) ? [['ROUTER', 'sync', front.NAV]] : [])
      : (front.S_ACTION && front.S_ACTION.T_SYSTEM || []).filter((a) => Array.isArray(a) && a[0] === 'ROUTER');
    const routerOptions = Object.assign({}, ...router.map((a) => (a[2] && typeof a[2] === 'object' ? a[2] : {})));
    this.emit('response', { state: next, changed, custom, router, routerOptions, appChanged: !!(next.app && next.app !== prev.app && prev.app), response });
  }

  /**
   * The end of the session (the element removed or restarted): the backend
   * session is ended, and nothing of it reaches the page any more - an
   * answer still under way is dropped, nothing is sent from here on.
   */
  end() {
    this.ended = true;
    this.queued = null;
    this.tickKept = null;
    this.namedModels.device.dispose();
    if (this.transport.endSession) this.transport.endSession();
  }
}
