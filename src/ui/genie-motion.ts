const strips = 12;
const mix = (from: number, to: number, progress: number) => from + (to - from) * progress;
const smooth = (progress: number) => progress * progress * (3 - 2 * progress);

export function animateGenie(dialog: HTMLDialogElement, launcher: HTMLButtonElement, opening: boolean) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof dialog.animate !== "function") return;
  const panel = dialog.getBoundingClientRect();
  const button = launcher.getBoundingClientRect();
  if (!panel.width || !panel.height || !button.width || !button.height) return;

  const frames: Keyframe[] = Array.from({length: 25}, (_, index) => {
    const offset = index / 24;
    const progress = smooth(opening ? 1 - offset : offset);
    const top = mix(panel.top, button.top, progress ** 1.45);
    const bottom = mix(panel.bottom, button.bottom, progress);
    const height = Math.max(1, bottom - top);
    const left: string[] = [], right: string[] = [];
    for (let row = 0; row <= strips; row++) {
      const y = row / strips;
      // The lower edge follows the launcher first and draws the upper edge after it.
      const pinch = smooth(Math.min(1, progress * (0.7 + y * 0.9) + progress ** 3 * 0.3));
      left.push(`${mix(0, button.left - panel.left, pinch)}px ${y * 100}%`);
      right.push(`${mix(panel.width, button.right - panel.left, pinch)}px ${y * 100}%`);
    }
    return {
      offset,
      clipPath: `polygon(${[...left, ...right.reverse()].join(",")})`,
      transformOrigin: "top left",
      transform: `translateY(${top - panel.top}px) scaleY(${height / panel.height})`,
      opacity: 1 - smooth(Math.max(0, (progress - 0.62) / 0.38))
    };
  });
  return dialog.animate(frames, {duration: opening ? 480 : 420, fill: "both"});
}
