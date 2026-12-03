/* Progressive enhancements for the marketing site. Everything here is optional:
   the page still reads and downloads without JavaScript. */
(function () {
  "use strict";

  const i18n = window.GrokSiteI18n;
  const GITHUB_REPO = "BoringLink/grok-app";
  const RELEASE_PREFIX = `https://github.com/${GITHUB_REPO}/releases/`;

  // Stable aliases from docs/llm-wiki/website-downloads.md. Used when the
  // build-time downloads.json is unavailable.
  const FALLBACK_DOWNLOADS = {
    "mac-aarch64": `${RELEASE_PREFIX}latest/download/Grok_mac_aarch64.dmg`,
    "mac-x64": `${RELEASE_PREFIX}latest/download/Grok_mac_x64.dmg`,
    "windows-x64": `${RELEASE_PREFIX}latest/download/Grok_windows_x64-setup.exe`,
    "windows-x64-portable": `${RELEASE_PREFIX}latest/download/Grok_windows_x64-portable.zip`,
    "linux-x64-appimage": `${RELEASE_PREFIX}latest/download/Grok_linux_x64.AppImage`,
    "linux-x64-deb": `${RELEASE_PREFIX}latest/download/Grok_linux_x64.deb`,
    "linux-x64-rpm": `${RELEASE_PREFIX}latest/download/Grok_linux_x64.rpm`
  };

  document.documentElement.classList.add("js");

  /* ── Reveal on scroll ─────────────────────────────────────────────────── */

  const revealItems = Array.from(document.querySelectorAll(".reveal"));
  revealItems.forEach((el) => {
    const siblings = Array.from(el.parentElement.children).filter((child) =>
      child.classList.contains("reveal")
    );
    const index = siblings.indexOf(el);
    el.style.setProperty("--reveal-delay", `${Math.min(index, 6) * 55}ms`);
  });

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (!("IntersectionObserver" in window) || reduceMotion) {
    revealItems.forEach((el) => el.classList.add("is-visible"));
  } else {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        });
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.12 }
    );
    revealItems.forEach((el) => observer.observe(el));
  }

  /* ── Mobile navigation ────────────────────────────────────────────────── */

  const nav = document.getElementById("nav");
  const navToggle = document.getElementById("nav-toggle");

  function setMenu(open) {
    if (!nav || !navToggle) return;
    nav.classList.toggle("is-open", open);
    navToggle.setAttribute("aria-expanded", String(open));
    navToggle.setAttribute("aria-label", i18n.t(open ? "menu.close" : "menu.open"));
  }

  if (navToggle) {
    navToggle.addEventListener("click", () => setMenu(!nav.classList.contains("is-open")));
  }

  document.querySelectorAll("#nav-links a").forEach((link) => {
    link.addEventListener("click", () => setMenu(false));
  });

  document.addEventListener("click", (event) => {
    if (!nav || !nav.classList.contains("is-open")) return;
    if (!nav.contains(event.target)) setMenu(false);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && nav && nav.classList.contains("is-open")) {
      setMenu(false);
      navToggle.focus();
    }
  });

  window.addEventListener("resize", () => {
    if (window.innerWidth > 900) setMenu(false);
  });

  /* ── Language ─────────────────────────────────────────────────────────── */

  const langToggle = document.getElementById("lang-toggle");
  if (langToggle) {
    langToggle.addEventListener("click", () => {
      i18n.apply(i18n.lang === "en" ? "zh" : "en");
      setMenu(false);
    });
  }

  /* ── Platform-aware primary CTA ───────────────────────────────────────── */

  function detectPlatform() {
    const ua = navigator.userAgent || "";
    const reported = navigator.userAgentData && navigator.userAgentData.platform;

    if (/mac/i.test(reported || "") || /Mac OS X|Macintosh/i.test(ua)) {
      // Browsers do not expose the CPU architecture on macOS. Send the visitor
      // to the download section so both Apple Silicon and Intel stay one click away.
      return { id: "mac", key: "hero.cta.mac", direct: false };
    }
    if (/win/i.test(reported || "") || /Windows/i.test(ua)) {
      return { id: "windows-x64", key: "hero.cta.win" };
    }
    if (/linux/i.test(reported || "") || /Linux|X11/i.test(ua)) {
      return { id: "linux-x64-appimage", key: "hero.cta.linux" };
    }
    return null;
  }

  const platform = detectPlatform();
  const primaryCta = document.getElementById("platform-cta");

  function applyPrimaryCta() {
    if (!primaryCta) return;
    const label = primaryCta.querySelector("span") || primaryCta;
    label.textContent = platform ? i18n.t(platform.key) : i18n.t("hero.cta.any");
    const directUrl = platform && platform.direct !== false && FALLBACK_DOWNLOADS[platform.id];
    primaryCta.href = directUrl || "#download";
    if (directUrl) {
      primaryCta.dataset.download = platform.id;
    } else {
      delete primaryCta.dataset.download;
    }
  }

  applyPrimaryCta();

  document.addEventListener("site:langchange", () => {
    applyPrimaryCta();
    setMenu(nav ? nav.classList.contains("is-open") : false);
  });

  /* ── Release manifest ─────────────────────────────────────────────────── */

  function isGitHubReleaseUrl(value) {
    if (typeof value !== "string") return false;
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.hostname === "github.com" &&
        url.pathname.startsWith(`/${GITHUB_REPO}/releases/`)
      );
    } catch {
      return false;
    }
  }

  const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

  fetch("./downloads.json", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (!data || data.schemaVersion !== 1 || !data.installers) return;

      document.querySelectorAll("[data-download]").forEach((link) => {
        const installer = data.installers[link.dataset.download];
        if (installer && isGitHubReleaseUrl(installer.url)) {
          link.href = installer.url;
        }
      });

      if (typeof data.version === "string" && VERSION_RE.test(data.version)) {
        document.querySelectorAll("[data-version]").forEach((el) => {
          el.textContent = `v${data.version}`;
        });
      }
    })
    .catch((error) => {
      console.warn("[site] downloads.json unavailable; keeping stable release URLs.", error);
    });

  /* ── Footer year ──────────────────────────────────────────────────────── */

  const year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());
})();
