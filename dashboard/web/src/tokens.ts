/** The design tokens of `dashboard/docs/design.md`. Styles read them as CSS custom properties. */
export const colors = {
  page: '#0f1011',
  panel: '#141518',
  selected: '#1c1d21',
  border: '#232428',
  'border-strong': '#2a2b30',
  text: '#e7e7ea',
  'text-secondary': '#b9bac0',
  'text-muted': '#9a9ba3',
  link: '#a5abff',
  accent: '#5e6ad2',
  'on-accent': '#ffffff',
  'status-passing': '#7cc4f2',
  'status-running': '#f0d36e',
  'status-failing': '#f07a6a',
  'status-asking': '#ff8ad8',
  'status-update': '#c9a7ff',
  'tool-claude': '#f0905a',
  'tool-codex': '#6fd1b0',
  'tool-antigravity': '#7fb2ff',
};

export const sizes = {
  'font-body': '13px',
  'font-secondary': '12px',
  'font-title': '22px',
  'row-min': '32px',
  'row-max': '36px',
  'row-padding': '10px',
  grid: '4px',
};

export const fonts = { 'font-family': "'Inter Variable', Inter, system-ui, sans-serif" };

export function applyTokens(root: { style: { setProperty(name: string, value: string): void } }) {
  for (const [name, value] of Object.entries({ ...colors, ...sizes, ...fonts })) {
    root.style.setProperty(`--${name}`, value);
  }
}
