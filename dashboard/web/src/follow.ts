type Click = {
  button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void;
};

/** Follow a screen link in place; modified clicks stay with the browser (new tab or window). */
export function follow(event: Click, address: string, go: (address: string) => void) {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  go(address);
}
