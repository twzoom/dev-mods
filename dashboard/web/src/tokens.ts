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
  'code-keyword': '#c9a7ff',
  'code-string': '#9ed8b4',
  'code-number': '#f0c38a',
  'code-name': '#9cc7ff',
  'code-comment': '#9a9ba3',
  added: '#14283a',
  'added-gutter': '#193349',
  removed: '#381d1c',
  'removed-gutter': '#472422',
  'solar-page': '#05060d',
  'solar-scene': '#070915',
  'solar-border': '#1c2036',
  'solar-orbit': '#1f2540',
  'solar-star-dim': '#3a4266',
  'solar-star': '#6c76a8',
  'solar-star-bright': '#c9d2ff',
  'solar-pass': '#8fd3ff',
  'solar-run': '#ffd36e',
  'solar-fail': '#ff7a6a',
  'solar-asking': '#ff8ad8',
  'solar-crack': '#ff5a3c',
};

export const sizes = {
  'font-body': '13px',
  'font-secondary': '12px',
  'font-title': '22px',
  'row-min': '32px',
  'row-max': '36px',
  'row-padding': '10px',
  grid: '4px',
  'phone-body': '15px',
  'phone-secondary': '13px',
  'phone-input': '16px',
  'phone-touch': '44px',
  'phone-bar': '58px',
};

export const fonts = { 'font-family': "'Inter Variable', Inter, system-ui, sans-serif",
  'pixel-font': "'Pixelify Sans', monospace",
  'code-font': "'Cascadia Mono', Consolas, ui-monospace, monospace" };

export function applyTokens(root: { style: { setProperty(name: string, value: string): void } }) {
  for (const [name, value] of Object.entries({ ...colors, ...sizes, ...fonts })) {
    root.style.setProperty(`--${name}`, value);
  }
}
