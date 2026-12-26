const paths = {
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  repos: 'M4 6h16M4 12h16M4 18h16',
  usage: 'M5 20V11M12 20V4M19 20v-6',
  tools: 'M5 7h9M18 7h1M5 17h1M10 17h9M14 7a2 2 0 1 0 4 0a2 2 0 1 0-4 0M6 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0',
  search: 'M5 11a6 6 0 1 0 12 0a6 6 0 1 0-12 0M16 16l4 4',
  filter: 'M4 6h16M7 12h10M10 18h4',
};

/** A line icon. Its button or link has the name. */
export const Icon = ({ name }: { name: keyof typeof paths }) =>
  <svg className="icon-line" viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>;
