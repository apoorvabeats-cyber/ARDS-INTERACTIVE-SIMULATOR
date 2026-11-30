/* Listens for the messages existing pages already send to their parent when they are shown in a frame
   ("universe-home", "universe-team", "universe-hub") and turns them into shell tab selections.
   Only messages from the shell's own content frame and from the same origin are accepted. Everything else is ignored,
   including "ccu-shown" and "ccu-aud-ready".
   Every one of these checks, in order: strict origin and the sender's frame. Any failure ends silently and changes nothing. */

const TARGETS = { "universe-home": "home", "universe-team": "teams", "universe-hub": "hub" };
/* The building's hub gate opens the door lobby itself (when the shell can open destinations); only the tab bar's Hub shows the tile screen. */
const OPENS = { "universe-hub": "hub.doors" };
/* Phase 8: the close buttons of two modules (Pathodynamics, Memory Lab) already tell their parent to close them; in the shell that now returns to where the module was opened from. */
const CLOSES = new Set(["ccpatho-close", "ccmem-close"]);

export function createBridge({ getFrameWindow, onTab, onOpen = null, onClose = () => {} }) {
  window.addEventListener("message", (ev) => {
    const d = ev.data;
    if (ev.origin !== window.location.origin) return;
    const fw = getFrameWindow();
    if (!fw || ev.source !== fw) return;
    const key = typeof d === "string" ? d : d && typeof d.type === "string" ? d.type : "";
    const tab = TARGETS[key];
    if (OPENS[key] && onOpen) onOpen(OPENS[key]);
    else if (tab) onTab(tab);
    else if (CLOSES.has(key)) onClose();
  });
}
