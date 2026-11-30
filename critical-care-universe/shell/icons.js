/* Line icons for the shell. The path data is copied unchanged from the IC table in ../home/home.js so the tabs match Home; home and bolt are new. */
export const ICONS = {
  hub: '<circle cx="12" cy="12" r="2.6"/><circle cx="5" cy="6" r="1.8"/><circle cx="19" cy="6" r="1.8"/><circle cx="5" cy="18" r="1.8"/><circle cx="19" cy="18" r="1.8"/><path d="M6.4 7.2l3.6 3.4M17.6 7.2L14 10.6M6.4 16.8l3.6-3.4M17.6 16.8L14 13.4"/>',
  cmd: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M7 20h10M12 16v4M6 10.5h3l1.5-3 2 6 1.5-3H18"/>',
  team: '<circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.4"/><path d="M3 20c0-3.6 2.7-6 6-6s6 2.4 6 6M15.5 14.3c3 .2 5.5 2 5.5 5.2"/>',
  edu: '<path d="M2 9l10-5 10 5-10 5z"/><path d="M6 11.5V16c0 1.5 3 3 6 3s6-1.5 6-3v-4.5M22 9v6"/>',
  icu: '<path d="M3 18V7M3 14h18v4M3 14v-3h8a3 3 0 0 1 3 3"/><circle cx="7" cy="9.5" r="1.6"/>',
  micro: '<circle cx="12" cy="13" r="3.8"/><path d="M12 9.2V4M9 5h6M12 16.8V20M8 20h8M8.2 13H4M20 13h-4.2"/>',
  patho: '<path d="M12 3v8M12 11c-2 0-5 1-6 6-.6 3 1 4 3 4 2 0 3-1 3-4M12 11c2 0 5 1 6 6 .6 3-1 4-3 4-2 0-3-1-3-4"/>',
  radio: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 7v10M8 9h8M8 12h8M8 15h8"/>',
  vid: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M10 9.5v5l4.5-2.5z"/>',
  mem: '<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 6 1V5a2 2 0 0 0-3-1zM15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-6 1"/>',
  abg: '<path d="M12 3c3.5 4.4 6 7.4 6 10.6A6 6 0 0 1 6 13.6C6 10.4 8.5 7.4 12 3z"/><path d="M9.3 14a2.7 2.7 0 0 0 2.7 2.7"/>',
  mcq: '<path d="M10 6h10M10 12h10M10 18h10"/><path d="M3.8 6l1.2 1.2L7 5M3.8 12l1.2 1.2L7 11M3.8 18l1.2 1.2L7 17"/>',
  drug: '<rect x="2.5" y="8.5" width="19" height="7" rx="3.5" transform="rotate(-35 12 12)"/><path d="M9.2 7.2l5.6 9.6"/>',
  sig: '<path d="M18 5H6l6 7-6 7h12"/>',
  home: '<path d="M3 11.5L12 4l9 7.5"/><path d="M5.5 10v9.5h13V10M10 19.5v-5h4v5"/>',
  bolt: '<path d="M13 3L5 14h6l-1 7 8-11h-6z"/>',
};

export const svg = (key) => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICONS[key] || ""}</svg>`;
