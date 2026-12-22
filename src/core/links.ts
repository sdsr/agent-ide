// Links in answers that mean a file of the project rather than a web address.

/** A path on this computer, or a file with a line number: neither is a protocol, though a reader of URLs takes it for one. */
export function isFileLink(href: string): boolean {
  return /^(file:\/*)?[a-z]:[\\/]/i.test(href) || /^[^/\\?#:]+\.\w+(:\d+){1,2}$/.test(href);
}

/**
 * The project file a link means: agents write a path, whole or from the project's folder, often with a line number.
 * Undefined for a web address, null for what isn't in the project.
 */
export function linkedFile(href: string, projectDir: string): string | null | undefined {
  let p = href.replace(/[?#].*$/, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    /* a file name with a % in it */
  }
  p = p
    .replace(/^file:\/*/i, '')
    .replace(/\\/g, '/')
    .replace(/^\/(?=[a-z]:\/)/i, '');
  if (/^([a-z][a-z0-9+.-]+:\D|\/\/)/i.test(p)) return undefined;
  p = p.replace(/(:\d+){1,2}$/, '');
  if (/^[a-z]:\//i.test(p)) {
    const root = projectDir.replace(/\\/g, '/').replace(/\/*$/, '/');
    if (!p.toLowerCase().startsWith(root.toLowerCase())) return null;
    p = p.slice(root.length);
  }
  p = p.replace(/^(\.?\/)+/, '');
  return p && !p.split('/').includes('..') ? p : null;
}
