/*
 * Stops number inputs from changing value by accident: mouse-wheel over a focused field and the
 * ArrowUp/ArrowDown keys both step <input type="number"> by its decimal place (1000 -> 999.999),
 * which silently corrupted entered quantities. Typing, paste and the on-screen spin buttons
 * (already hidden in index.css) are unaffected.
 */
export function enableNumberInputGuard() {
  if (typeof document === "undefined" || window.__paceNumberInputGuard) return;
  window.__paceNumberInputGuard = true;

  const isNumberInput = (el) => el instanceof HTMLInputElement && el.type === "number";

  // Capture: blur first so the browser does not step the value, page scrolling continues normally.
  document.addEventListener(
    "wheel",
    (event) => {
      if (isNumberInput(event.target) && document.activeElement === event.target) {
        event.target.blur();
      }
    },
    { capture: true, passive: true },
  );

  // Bubble (after React/grid handlers ran): cancel only the default stepping.
  document.addEventListener("keydown", (event) => {
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && isNumberInput(event.target)) {
      event.preventDefault();
    }
  });
}
