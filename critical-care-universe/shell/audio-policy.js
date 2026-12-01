/* What the shell's soundtrack does on each screen. Pure: no DOM, no audio, so Node can test it.

   home     the cinematic Home owns the music (its own activation brings it up); the shell does nothing here
   ambient  another tab's scene or list: the track carries on quietly, if it has been started
   stop     every module page, the building (the auditorium) and the hub's door lobby included: the track fades out and pauses, because those pages bring their own sound

   The building and the door lobby used to be "ambient" (the walk). They are not any more: entering the auditorium stops the Home music. */

export function audioModeFor(state) {
  if (!state) return "home";
  if (state.view !== "landing") return "stop";
  return state.tab === "home" && !state.group ? "home" : "ambient";
}

/* Apply a mode to the shell's audio controller (leave() and ambient() are idempotent). */
export function applyAudioMode(mode, audio) {
  if (!audio || mode === "home") return;
  if (mode === "ambient") audio.ambient(); else audio.leave();
}
