/* Shell navigation state. `reduce` is pure (testable in Node); `createRouter` wires it to the browser history so the
   browser Back button and the Android back gesture move through the shell's own screens.

   State: { tab, view: "landing" | "page", group, item }
     tab    one of the six tab ids
     view   the tab's landing, or a destination page in the content frame
     group  id of a second-level landing (Learning Lab) or null
     item   destination id when view is "page" */

import { TAB_BY_ID, DEST_BY_ID, findGroup } from "./routes.js?v=20261201m1";

export const initialState = () => ({ tab: "home", view: "landing", group: null, item: null });

/* After iOS reloads the page (it does that when the phone runs out of memory), the browser still holds this entry's saved state. Come back to the screen the visitor was on, not Home.
   A module page is not reopened (it is what may have used up the memory): its tab's landing shows instead. Null when the entry holds nothing of the shell (a fresh visit). */
export function restoredState(saved) {
  const s = saved && saved.ccuShell;
  if (!s || !TAB_BY_ID[s.tab]) return null;
  /* The door lobby is the one page that is reopened: it is the room the visitor was in when the phone ran out of memory (the auditorium loads behind it), and landing on the Hub's tile screen instead made the walk to the auditorium look skipped. */
  if (s.view === "page" && s.item === "hub.doors") return { tab: "hub", view: "page", group: null, item: "hub.doors" };
  return { tab: s.tab, view: "landing", group: s.group && findGroup(s.group) ? s.group : null, item: null };
}

export function reduce(state, action) {
  switch (action.type) {
    case "tab":                                                  // any tab tap (active or not) lands on that tab's landing
      return TAB_BY_ID[action.id] ? { tab: action.id, view: "landing", group: null, item: null } : state;
    case "group": {                                              // open a second-level landing
      const g = findGroup(action.id);
      return g ? { tab: g.tab, view: "landing", group: g.item.id, item: null } : state;
    }
    case "open": {                                               // open a destination page
      const d = DEST_BY_ID[action.id];
      return d ? { tab: d.tab, view: "page", group: d.group, item: d.id } : state;
    }
    case "up":                                                   // Esc: page -> its landing, second level -> first level
      if (state.view === "page") return { ...state, view: "landing", item: null };
      if (state.group) return { ...state, group: null };
      return state;
    default:
      return state;
  }
}

/* The avatar belongs to the shell's own screens. It is hidden whenever a destination page is loaded in the frame,
   so it can never cover that page's navigation, voice or fullscreen controls. */
export const showsAvatar = (state) => state.view === "landing";

export const sameState = (a, b) => a.tab === b.tab && a.view === b.view && a.group === b.group && a.item === b.item;

export function createRouter({ onChange }) {
  let state = initialState(), depth = 0, envs = ["home"], walking = false;                         // depth: how many shell screens lie behind this one in the browser history (0 = the first)
  const hist = window.history;
  /* envs: the environments visited, most recent last (a tab is added when entered, dropped when the user goes back past it) */
  const noteTab = () => {
    if (walking) return;
    const last = envs[envs.length - 1];
    if (state.tab === last) return;
    if (envs.length > 1 && envs[envs.length - 2] === state.tab) envs.pop(); else envs.push(state.tab);
    if (envs.length > 12) envs.shift();
  };
  const emit = (opts) => { noteTab(); onChange(state, opts); };

  window.addEventListener("popstate", (ev) => {
    const s = ev.state && ev.state.ccuShell;
    state = s && TAB_BY_ID[s.tab] ? s : initialState();
    depth = ev.state && ev.state.ccuDepth > 0 ? ev.state.ccuDepth : 0;
    emit({ load: true });
  });

  return {
    get state() { return state; },
    get depth() { return depth; },
    start() { const h = hist.state; depth = h && h.ccuDepth > 0 ? h.ccuDepth : 0; const back = restoredState(h); if (back) { state = back; if (back.tab !== "home") envs = ["home", back.tab]; } hist.replaceState({ ccuShell: state, ccuDepth: depth }, ""); emit({ load: true }); },
    /* Esc / a module's close / the failure card's Back: one level up (a module to where it was opened from, a second level to its first). Returns false at the top of a tab.
       It adds a history entry instead of using the browser's Back: the joint history also holds the entries a module page makes for itself, so Back could land inside the page. */
    up() {
      if (sameState(reduce(state, { type: "up" }), state)) return false;
      this.dispatch({ type: "up" }); return true;
    },
    /* the previous environment: Esc on a tab's own screen. Walks back through the environments the user came from (Quick Actions -> Learning -> Home); false when there is none.
       It does not use the browser's Back: after a module was closed that would land on the module again. */
    previous() {
      if (envs.length < 2) return false;
      const target = envs[envs.length - 2];
      walking = true; envs.pop();
      try { this.dispatch({ type: "tab", id: target }); } finally { walking = false; }
      return true;
    },
    dispatch(action) {
      const next = reduce(state, action);
      if (sameState(next, state)) return;
      state = next; depth++;
      hist.pushState({ ccuShell: state, ccuDepth: depth }, "");
      emit({ load: true });
    },
    /* The page in the frame navigated on its own: follow it without reloading the frame. */
    follow(dest) {
      if (!dest) return;
      const next = { tab: dest.tab, view: "page", group: dest.group, item: dest.id };
      if (sameState(next, state)) return;
      state = next;
      hist.replaceState({ ccuShell: state, ccuDepth: depth }, "");
      emit({ load: false });
    },
  };
}
