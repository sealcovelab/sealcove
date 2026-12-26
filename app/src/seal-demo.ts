/** Wires the landing page's sealing demo (`#seal-demo` in site/index.html). Loaded on demand; makes no requests. */
import { openAsStranger, openTampered, sealDemo, throwawayKeys } from "./seal-demo-model.ts";

const root = document.getElementById("seal-demo");
if (root) wire(root);

function wire(root: HTMLElement): void {
  const form = root.querySelector("form")!;
  const summary = form.elements.namedItem("summary") as HTMLInputElement;
  const details = form.elements.namedItem("brief") as HTMLTextAreaElement;
  const out = (name: string) => root.querySelector<HTMLElement>(`[data-out="${name}"]`)!;
  const status = root.querySelector<HTMLElement>(".seal-status")!;
  const attacks = root.querySelectorAll<HTMLButtonElement>("[data-attack]");

  const agent = throwawayKeys();
  const stranger = throwawayKeys();
  let box = "";
  let timer = 0;

  function seal(): void {
    const started = performance.now();
    const r = sealDemo(summary.value, details.value, agent);
    box = r.box;
    out("summary").textContent = summary.value || "(empty)";
    out("commitment").textContent = r.commitment;
    out("box").textContent = `${r.box.slice(0, 260)}…`;
    out("size").textContent = `${(r.box.length / 1024).toFixed(1)} KB of ciphertext. The server has no key that opens it.`;
    out("termshash").textContent = r.termsHash;
    out("opened").textContent = r.opened || "(empty)";
    out("attack").textContent = "";
    status.textContent = `Sealed and opened again in your browser in ${Math.max(1, Math.round(performance.now() - started))} ms.`;
  }

  form.addEventListener("submit", (e) => e.preventDefault());
  form.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(seal, 250);
  });
  for (const button of attacks) {
    button.disabled = false;
    button.addEventListener("click", () => {
      const why = button.dataset.attack === "stranger" ? openAsStranger(box, stranger) : openTampered(box, agent);
      out("attack").textContent = why === null ? "It opened. That should not happen: please report it." : `Refused: ${why}.`;
    });
  }
  seal();
}
