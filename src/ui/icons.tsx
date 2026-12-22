// One set of line icons for the whole app (16 x 16, 1.5 stroke), drawn for it by GPT, the AIs' by Claude. Only the inner markup is kept
// here; the .ic class sets the stroke, so an icon takes the colour of the text next to it.

const MARKUP = {
  folder: '<path d="M3 5 Q3 4 4 4 H6.25 L7.5 5.25 H12 Q13 5.25 13 6.25 V11.25 Q13 12.25 12 12.25 H4 Q3 12.25 3 11.25 Z"/>',
  folderPlus: '<path d="M3 5 Q3 4 4 4 H6.25 L7.5 5.25 H12 Q13 5.25 13 6.25 V11.25 Q13 12.25 12 12.25 H4 Q3 12.25 3 11.25 Z M6.75 8.75 H9.75 M8.25 7.25 V10.25"/>',
  file: '<path d="M5 2.75 H9 L12 5.75 V12.25 Q12 13.25 11 13.25 H5 Q4 13.25 4 12.25 V3.75 Q4 2.75 5 2.75 Z M9 2.75 V5.75 H12"/>',
  filePlus: '<path d="M5 2.75 H9 L12 5.75 V12.25 Q12 13.25 11 13.25 H5 Q4 13.25 4 12.25 V3.75 Q4 2.75 5 2.75 Z M9 2.75 V5.75 H12 M6.5 9.5 H9.5 M8 8 V11"/>',
  search: '<circle cx="7" cy="7" r="3.5"/><line x1="9.5" y1="9.5" x2="12.75" y2="12.75"/>',
  plus: '<path d="M4 8 H12 M8 4 V12"/>',
  more: '<circle cx="4" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12" cy="8" r="1" fill="currentColor" stroke="none"/>',
  chevronDown: '<polyline points="5 6.75 8 9.75 11 6.75"/>',
  chevronRight: '<polyline points="6.75 5 9.75 8 6.75 11"/>',
  close: '<path d="M4.75 4.75 L11.25 11.25 M11.25 4.75 L4.75 11.25"/>',
  check: '<polyline points="3.5 8.25 6.5 11.25 12.5 5.25"/>',
  branch: '<circle cx="4.5" cy="4.25" r="1.25"/><circle cx="4.5" cy="11.75" r="1.25"/><circle cx="11.5" cy="4.25" r="1.25"/><path d="M4.5 5.5 V10.5 M11.5 5.5 V6.25 C11.5 10.25 4.5 7.25 4.5 10.5"/>',
  push: '<path d="M3 9.5 V11.75 Q3 12.75 4 12.75 H12 Q13 12.75 13 11.75 V9.5 M8 9.5 V3 M5.25 5.75 L8 3 L10.75 5.75"/>',
  pr: '<circle cx="4.5" cy="4.25" r="1.25"/><circle cx="4.5" cy="11.75" r="1.25"/><circle cx="11.5" cy="11.75" r="1.25"/><path d="M4.5 5.5 V10.5 M11.5 10.5 V6.25 Q11.5 4.25 9.5 4.25 H8.25 M9.75 2.75 L8.25 4.25 L9.75 5.75"/>',
  clip: '<path d="M6.75 9.75 L10.5 6 Q11.75 4.75 10.5 3.5 T8 3.5 L4 7.5 Q2 9.5 4 11.5 T8 11.5 L12.75 6.75"/>',
  send: '<path d="M8 12.75 V3.25 M4.25 7 L8 3.25 L11.75 7"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/>',
  panelRight: '<rect x="2.75" y="3.5" width="10.5" height="9" rx="1.25"/><line x1="9.5" y1="3.5" x2="9.5" y2="12.5"/>',
  pencil: '<path d="M3 13 L3.75 9.5 L9.75 3.5 Q10.5 2.75 11.25 3.5 L12.5 4.75 Q13.25 5.5 12.5 6.25 L6.5 12.25 Z M8.75 4.5 L11.5 7.25"/>',
  trash: '<path d="M3 5 H13 M6 5 V3 H10 V5 M4.25 5 L4.75 12.25 Q4.75 13 5.5 13 H10.5 Q11.25 13 11.25 12.25 L11.75 5 M8 7.5 V10.75"/>',
  download: '<path d="M3 9.5 V11.75 Q3 12.75 4 12.75 H12 Q13 12.75 13 11.75 V9.5 M8 3 V9.5 M5.25 6.75 L8 9.5 L10.75 6.75"/>',
  refresh: '<path d="M12.75 6.5 A4.75 4.75 0 1 0 12.25 10.75 M13.25 3.75 L12.75 6.5 H10"/>',
  undo: '<path d="M3 6.75 H9.25 A3 3 0 0 1 9.25 12.75 H7.75 M6 3.75 L3 6.75 L6 9.75"/>',
  redo: '<path d="M13 6.75 H6.75 A3 3 0 0 0 6.75 12.75 H8.25 M10 3.75 L13 6.75 L10 9.75"/>',
  bell: '<path d="M3 11 H13 C11.75 9.75 11.5 8.75 11.5 6.75 A3.5 3.5 0 0 0 4.5 6.75 C4.5 8.75 4.25 9.75 3 11 Z M6.75 13 Q8 13.5 9.25 13"/>',
  bellOff: '<path d="M3 3 L13 13 M6.75 3.5 A3.5 3.5 0 0 1 11.5 6.75 Q11.5 7.75 11.75 8.75 M4.5 7.25 C4.5 9 4 10 3 11 H8.25 M6.75 13 Q8 13.5 9.25 13"/>',
  flag: '<path d="M4 13.5 V3 C6 2 8 4.25 12.5 3 V9 C8 10.25 6 8 4 9"/>',
  pulse: '<polyline points="2.75 8.25 5.25 8.25 6.75 4 9 12 10.5 8.25 13.25 8.25"/>',
  help: '<circle cx="8" cy="8" r="5.25"/><path d="M6.5 6.5 C6.5 4.75 9.75 4.75 9.75 6.5 C9.75 7.5 8 7.75 8 8.75"/><circle cx="8" cy="10.75" r="0.75" fill="currentColor" stroke="none"/>',
  book: '<path d="M8 5 C6.75 4 5 3.75 2.75 4 V11.5 C5 11.25 6.75 11.5 8 12.5 C9.25 11.5 11 11.25 13.25 11.5 V4 C11 3.75 9.25 4 8 5 Z M8 5 V12.5"/>',
  puzzle: '<path d="M3 4.75 H6.5 V4.25 A1.5 1.5 0 0 1 9.5 4.25 V4.75 H11.25 V7.25 H11.75 A1.5 1.5 0 0 1 11.75 10.25 H11.25 V13 H8.5 V12.5 A1.5 1.5 0 0 0 5.5 12.5 V13 H3 Z"/>',
  layers: '<path d="M2.75 5.75 L8 3 L13.25 5.75 L8 8.5 Z M3 8.25 L8 11 L13 8.25 M3 10.5 L8 13.25 L13 10.5"/>',
  keyboard: '<rect x="2.75" y="4.25" width="10.5" height="7.5" rx="1.25"/><path d="M5.25 6.75 H5.75 M7.75 6.75 H8.25 M10.25 6.75 H10.75 M6 9.25 H10"/>',
  terminal: '<rect x="2.75" y="3.5" width="10.5" height="9" rx="1.25"/><path d="M5.25 6 L7.25 8 L5.25 10 M9 9.75 H10.75"/>',
  shield: '<path d="M8 2.75 C9.5 3.75 11 4.25 12.5 4.5 V7.5 C12.5 10.25 11 12 8 13.25 C5 12 3.5 10.25 3.5 7.5 V4.5 C5 4.25 6.5 3.75 8 2.75 Z M5.75 7.75 L7.25 9.25 L10.25 6.75"/>',
  shieldAlert: '<path d="M8 2.75 C9.5 3.75 11 4.25 12.5 4.5 V7.5 C12.5 10.25 11 12 8 13.25 C5 12 3.5 10.25 3.5 7.5 V4.5 C5 4.25 6.5 3.75 8 2.75 Z M8 5.75 V8"/><circle cx="8" cy="10.25" r="0.75" fill="currentColor" stroke="none"/>',
  lock: '<rect x="3.75" y="7" width="8.5" height="6.25" rx="1.25"/><path d="M5.25 7 V5.5 A2.75 2.75 0 0 1 10.75 5.5 V7 M8 9.5 V10.75"/>',
  external: '<path d="M7.5 3.25 H4.25 Q3.25 3.25 3.25 4.25 V11.75 Q3.25 12.75 4.25 12.75 H11.75 Q12.75 12.75 12.75 11.75 V8.5 M9.5 3.25 H12.75 V6.5 M12.75 3.25 L7.5 8.5"/>',
  clock: '<circle cx="8" cy="8" r="5.25"/><polyline points="8 5.25 8 8 10 9.25"/>',
  alert: '<path d="M8 2.75 L13.25 12.5 H2.75 Z M8 6.75 V8.5"/><circle cx="8" cy="10.5" r="0.75" fill="currentColor" stroke="none"/>',
  update: '<circle cx="8" cy="8" r="5.25"/><path d="M8 11 V5.25 M5.75 7.5 L8 5.25 L10.25 7.5"/>',
  list: '<circle cx="3.75" cy="4.5" r="0.75" fill="currentColor" stroke="none"/><circle cx="3.75" cy="8" r="0.75" fill="currentColor" stroke="none"/><circle cx="3.75" cy="11.5" r="0.75" fill="currentColor" stroke="none"/><path d="M6.5 4.5 H12.75 M6.5 8 H12.75 M6.5 11.5 H11.25"/>',
  chat: '<path d="M5.25 3.5 H10.75 Q13.25 3.5 13.25 6 V8.5 Q13.25 11 10.75 11 H7 L4 13 V10.75 Q2.75 10.25 2.75 8.5 V6 Q2.75 3.5 5.25 3.5 Z"/>',
  users: '<circle cx="6.25" cy="5.25" r="2"/><path d="M10.5 3.5 A1.75 1.75 0 0 1 10.5 7 M2.75 12.75 V11.75 Q2.75 9.5 5.75 9.5 H6.75 Q9.75 9.5 9.75 11.75 V12.75 M10.75 9.5 Q13.25 9.75 13.25 11.75 V12.75"/>',
  split: '<path d="M2.75 8 H13.25 M5.25 8 C7.75 8 7.75 4 10.25 4 H13.25 M5.25 8 C7.75 8 7.75 12 10.25 12 H13.25"/>',
  eye: '<path d="M2.75 8 Q5 4.5 8 4.5 T13.25 8 Q11 11.5 8 11.5 T2.75 8 Z"/><circle cx="8" cy="8" r="1.5"/>',
  sliders: '<path d="M2.75 4 H5 M7.5 4 H13.25 M2.75 8 H8.75 M11.25 8 H13.25 M2.75 12 H6.25 M8.75 12 H13.25"/><circle cx="6.25" cy="4" r="1.25"/><circle cx="10" cy="8" r="1.25"/><circle cx="7.5" cy="12" r="1.25"/>',
  home: '<path d="M2.75 8.25 L8 3 L13.25 8.25 M4.5 6.5 V11.75 Q4.5 12.75 5.5 12.75 H10.5 Q11.5 12.75 11.5 11.75 V6.5 M6.75 12.75 V9.25 H9.25 V12.75"/>',
  monitor: '<rect x="2.75" y="3.25" width="10.5" height="7.25" rx="1.25"/><path d="M8 10.5 V13 M5.5 13 H10.5"/>',
  drive: '<path d="M5 3.75 H11 L13.25 8.25 V11.25 Q13.25 12.25 12.25 12.25 H3.75 Q2.75 12.25 2.75 11.25 V8.25 Z M2.75 8.25 H13.25"/><circle cx="9" cy="10.25" r="0.75" fill="currentColor" stroke="none"/><circle cx="11.25" cy="10.25" r="0.75" fill="currentColor" stroke="none"/>',
  smile: '<circle cx="8" cy="8" r="5.25"/><path d="M5.75 9.25 Q8 11.75 10.25 9.25"/><circle cx="6.25" cy="6.5" r="0.75" fill="currentColor" stroke="none"/><circle cx="9.75" cy="6.5" r="0.75" fill="currentColor" stroke="none"/>',
  reply: '<path d="M12.75 12.25 V10.25 Q12.75 7.25 9.75 7.25 H3.25 M6.5 4 L3.25 7.25 L6.5 10.5"/>',
  comment: '<path d="M4 3.5 H12 Q13.25 3.5 13.25 4.75 V9.75 Q13.25 11 12 11 H11.75 V13 L8.75 11 H4 Q2.75 11 2.75 9.75 V4.75 Q2.75 3.5 4 3.5 Z M5.25 6.25 H10.75 M5.25 8.5 H9"/>',
  diff: '<path d="M3.75 2.75 H9.75 L13.25 6.25 V12.25 Q13.25 13.25 12.25 13.25 H3.75 Q2.75 13.25 2.75 12.25 V3.75 Q2.75 2.75 3.75 2.75 Z M9.75 2.75 V6.25 H13.25 M4.75 9.5 H6.75 M5.75 8.5 V10.5 M9.25 9.5 H11.25"/>',
  // For the AIs (aiIcon in util.tsx), with chat, search and monitor from above. Our own pictures, on purpose nothing like
  // the companies' logos: most of them allow their logo only with permission.
  quill: '<path d="M4.75 11.25 C3.75 6 7.5 2.75 13.25 2.75 C13.25 8.5 10 12.25 4.75 11.25 Z M2.75 13.25 L9 7 M11.25 8.75 H7.25"/>',
  twins: '<path d="M3.75 3.25 Q8 5.5 12.25 3.25 M3.75 12.75 Q8 10.5 12.25 12.75 M6 4.25 V11.75 M10 4.25 V11.75"/>',
  bolt: '<path d="M9.25 2.75 L3.75 9.25 H7.5 L6.75 13.25 L12.25 6.75 H8.5 Z"/>',
  rocket: '<path d="M8 2.5 C10.5 4.25 11 6.75 10.25 10.25 H5.75 C5 6.75 5.5 4.25 8 2.5 Z M5.5 7.5 L3.5 9.5 V12 L5.75 10.25 M10.5 7.5 L12.5 9.5 V12 L10.25 10.25 M8 12 V13.5"/><circle cx="8" cy="6.5" r="0.75" fill="currentColor" stroke="none"/>',
  wind: '<path d="M2.75 6 H8.5 A1.75 1.75 0 1 0 6.75 4.25 M2.75 8.5 H11.25 A2 2 0 1 1 9.25 10.5 M2.75 11 H6.5"/>',
  question: '<path d="M5.25 5.75 C5.25 2.25 10.75 2.25 10.75 5.75 C10.75 7.75 8 7.75 8 10"/><circle cx="8" cy="12.5" r="0.9" fill="currentColor" stroke="none"/>',
  signpost: '<path d="M8 2.5 V13.5 M8 3.5 H11.5 L13 5 L11.5 6.5 H8 M8 7.5 H4.5 L3 9 L4.5 10.5 H8"/>',
} as const;

export type IconName = keyof typeof MARKUP;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  return <svg className={`ic${className ? ' ' + className : ''}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" dangerouslySetInnerHTML={{ __html: MARKUP[name] }} />;
}

/** The fold mark in front of a line that opens: points down when open. */
export function Chevron({ open, size = 12 }: { open: boolean; size?: number }) {
  return <Icon name="chevronRight" size={size} className={`chev${open ? ' open' : ''}`} />;
}
