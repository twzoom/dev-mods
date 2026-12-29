/** What a session without an issue can run on, for the page and the server. No I/O. */
import type { HostModels, ModelOption, SessionChoice } from './types.ts';

/** The efforts that fit a model. The CLI's own default model is not known, so without one only what every model takes. */
export function levels(options: ModelOption[], model?: string): string[] {
  if (model) return options.find(({ id }) => id === model)?.efforts ?? [];
  const [first, ...rest] = options;
  return first?.efforts.filter(effort => rest.every(({ efforts }) => efforts.includes(effort))) ?? [];
}

/** The choice without a model that is not offered, and then without an effort that does not fit. */
export function fit(models: HostModels | undefined, { model, effort }: SessionChoice): SessionChoice {
  const options = models?.options ?? [];
  const offered = options.some(({ id }) => id === model) ? model : undefined;
  return { ...offered && { model: offered }, ...effort && levels(options, offered).includes(effort) && { effort } };
}
