// @ts-check
// Taller than the viewport, with links that the router must leave alone, for
// the scroll and link cases in shell-routing.spec.js.
/** @type {Record<string, string>} */
const LINKS = {
  "To the end": "./tall#end",
  "Page 2": "./tall?page=2",
  "A file": "./preview.html",
};

export default {
  id: "tall",
  /** @param {HTMLElement} container */
  mount(container) {
    const p = document.createElement("p");
    p.dataset.slot = "msg";
    p.textContent = "Tall OK";
    const links = Object.entries(LINKS).map(([text, href]) => {
      const a = document.createElement("a");
      a.textContent = text;
      a.href = href;
      return a;
    });
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    const end = document.createElement("a");
    end.id = "end";
    end.href = "./home";
    end.textContent = "Home from the end";
    container.append(p, ...links, spacer, end);
  },
  unmount() {},
};
