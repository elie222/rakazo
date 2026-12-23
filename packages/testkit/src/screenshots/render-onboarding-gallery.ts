interface OnboardingGalleryShot {
  name: string;
  src: string;
}

export interface OnboardingGallerySection {
  id: string;
  title: string;
  subtitle?: string;
  video?: string;
  shots: OnboardingGalleryShot[];
  error?: string;
}

export function renderOnboardingGallery(sections: OnboardingGallerySection[]): string {
  const nav = sections
    .map(
      (section) =>
        `<a href="#${escapeHtml(section.id)}">${escapeHtml(section.title)} <span>${section.shots.length}</span></a>`,
    )
    .join("");

  const body = sections
    .map((section) => {
      const videoBlock = section.video
        ? `<div class="video-wrap">
        <video controls playsinline preload="metadata" src="${escapeHtml(section.video)}"></video>
      </div>`
        : "";
      const errorBlock = section.error ? `<p class="error">${escapeHtml(section.error)}</p>` : "";
      const shotsBlock =
        section.shots.length === 0
          ? `<p class="missing">No screenshots captured.</p>`
          : section.shots
              .map(
                (shot) => `<figure>
        <button type="button" data-src="${escapeHtml(shot.src)}" data-alt="${escapeHtml(shot.name)}">
          <img src="${escapeHtml(shot.src)}" alt="${escapeHtml(shot.name)}" />
        </button>
        <figcaption>${escapeHtml(shot.name)}</figcaption>
      </figure>`,
              )
              .join("");

      return `<section id="${escapeHtml(section.id)}">
      <div class="section-head">
        <h2>${escapeHtml(section.title)}</h2>
        ${section.subtitle ? `<p class="subtitle">${escapeHtml(section.subtitle)}</p>` : ""}
      </div>
      ${errorBlock}
      ${videoBlock}
      <div class="grid ${section.id.startsWith("ios") ? "mobile-grid" : "web-grid"}">${shotsBlock}</div>
    </section>`;
    })
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rakazo onboarding gallery</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; font: 15px/1.45 system-ui, -apple-system, sans-serif; }
    .layout { display: flex; align-items: flex-start; min-height: 100vh; }
    aside { position: sticky; top: 0; width: 240px; height: 100vh; overflow: auto; padding: 20px 16px; border-right: 1px solid rgba(127, 127, 127, 0.25); }
    aside strong { display: block; margin-bottom: 12px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.7; }
    aside a { display: flex; justify-content: space-between; gap: 8px; padding: 7px 0; color: inherit; text-decoration: none; font-size: 14px; }
    aside a span { opacity: 0.6; }
    main { flex: 1; padding: 28px 32px; max-width: 1440px; }
    section { margin-bottom: 48px; }
    .section-head { margin-bottom: 16px; }
    h2 { margin: 0 0 4px; font-size: 22px; }
    .subtitle { margin: 0; opacity: 0.7; font-size: 14px; }
    .error { padding: 10px 12px; border-radius: 8px; background: rgba(220, 38, 38, 0.12); color: #ef4444; font-family: ui-monospace, monospace; font-size: 13px; white-space: pre-wrap; }
    .video-wrap { margin-bottom: 20px; }
    video { max-width: 100%; max-height: 540px; border-radius: 12px; background: #000; border: 1px solid rgba(127, 127, 127, 0.25); }
    .grid { display: grid; gap: 18px; }
    .mobile-grid { grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); }
    .web-grid { grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); }
    figure { margin: 0; }
    figure button { display: block; width: 100%; padding: 0; border: 0; background: transparent; cursor: zoom-in; }
    img { width: 100%; height: auto; border-radius: 10px; border: 1px solid rgba(127, 127, 127, 0.2); background: rgba(127, 127, 127, 0.08); }
    figcaption { margin-top: 6px; font-size: 13px; opacity: 0.85; word-break: break-word; }
    dialog { max-width: 92vw; max-height: 92vh; border: 0; padding: 12px; background: transparent; }
    dialog img { max-width: 88vw; max-height: 86vh; width: auto; height: auto; border-radius: 12px; }
    dialog::backdrop { background: rgba(0, 0, 0, 0.78); }
  </style>
</head>
<body>
  <div class="layout">
    <aside>
      <strong>Onboarding flows</strong>
      <nav>${nav}</nav>
    </aside>
    <main>${body}</main>
  </div>
  <dialog id="lightbox"><img id="lightbox-img" alt="" /></dialog>
  <script>
    const dialog = document.querySelector("#lightbox");
    const lightbox = document.querySelector("#lightbox-img");
    for (const button of document.querySelectorAll("figure button")) {
      button.addEventListener("click", () => {
        lightbox.src = button.dataset.src;
        lightbox.alt = button.dataset.alt || "";
        dialog.showModal();
      });
    }
    dialog.addEventListener("click", () => dialog.close());
  </script>
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
